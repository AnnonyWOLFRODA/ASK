import { createHash, randomBytes, randomUUID } from 'crypto';
import type { ApiTokenScope, StateStore, StoredApiToken } from './stateStore';

export type { ApiTokenScope, StoredApiToken };

export interface PublicApiTokenView {
	id: string;
	label: string;
	prefix: string;
	scopes: ApiTokenScope[];
	allowedActions?: string[];
	createdBy: string;
	createdAt: number;
	expiresAt?: number | null;
	lastUsedAt?: number | null;
	revokedAt?: number | null;
	active: boolean;
}

export interface CreateApiTokenInput {
	label: string;
	scopes: ApiTokenScope[];
	allowedActions?: string[];
	expiresInMs?: number | null;
	createdBy?: string;
}

export interface ApiTokenVerificationResult {
	valid: boolean;
	token?: StoredApiToken;
	reason?: string;
}

export interface PairingBundle {
	/** `ask://pair?...` deep link scanned by the Android app or pasted in remote clients. */
	pairingUri: string;
	/** Structured JSON payload encoded inside QR codes. */
	payload: {
		v: 1;
		url: string;
		token: string;
		scopes: ApiTokenScope[];
		allowedActions?: string[];
		label: string;
		expiresAt: number | null;
		fingerprint: string;
	};
	token: PublicApiTokenView;
	securityNotes: string[];
}

const VALID_SCOPES: ReadonlySet<ApiTokenScope> = new Set(['read', 'supervise', 'approve', 'admin']);

export function hashApiToken(rawToken: string): string {
	return createHash('sha256').update(rawToken, 'utf-8').digest('hex');
}

export function sanitizeTokenView(t: StoredApiToken, now = Date.now()): PublicApiTokenView {
	const expired = Boolean(t.expiresAt && now > t.expiresAt);
	return {
		id: t.id,
		label: t.label,
		prefix: t.tokenPrefix,
		scopes: [...t.scopes],
		allowedActions: t.allowedActions ? [...t.allowedActions] : undefined,
		createdBy: t.createdBy,
		createdAt: t.createdAt,
		expiresAt: t.expiresAt ?? null,
		lastUsedAt: t.lastUsedAt ?? null,
		revokedAt: t.revokedAt ?? null,
		active: !t.revokedAt && !expired,
	};
}

export function tokenHasScope(scopes: ReadonlyArray<ApiTokenScope>, required: ApiTokenScope): boolean {
	if (scopes.includes('admin')) {
		return true;
	}
	if (required === 'admin') {
		return false;
	}
	if (required === 'approve') {
		return scopes.includes('approve');
	}
	if (required === 'supervise') {
		return scopes.includes('supervise') || scopes.includes('approve');
	}
	// required === 'read'
	return scopes.includes('read') || scopes.includes('supervise') || scopes.includes('approve');
}

export class ApiTokenManager {
	constructor(private readonly store: StateStore) {}

	createToken(input: CreateApiTokenInput): { token: PublicApiTokenView; plaintextToken: string } {
		const cleanLabel = (input.label || '').trim();
		if (!cleanLabel) {
			throw new Error('Token label is required');
		}
		const cleanScopes = Array.from(
			new Set((input.scopes ?? []).filter((s): s is ApiTokenScope => VALID_SCOPES.has(s))),
		);
		if (cleanScopes.length === 0) {
			throw new Error('At least one valid scope (read, supervise, approve, admin) is required');
		}
		const now = Date.now();
		const id = `tok-${randomUUID().slice(0, 8)}`;
		const shortTag = randomBytes(4).toString('hex');
		const secretPart = randomBytes(24).toString('hex');
		const plaintextToken = `ask_${shortTag}_${secretPart}`;
		const prefix = `ask_${shortTag}`;
		const tokenHash = hashApiToken(plaintextToken);

		const stored: StoredApiToken = {
			id,
			label: cleanLabel,
			tokenHash,
			tokenPrefix: prefix,
			scopes: cleanScopes,
			allowedActions:
				input.allowedActions && input.allowedActions.length > 0
					? Array.from(new Set(input.allowedActions.map((a) => a.trim()).filter(Boolean)))
					: undefined,
			createdBy: input.createdBy || 'human',
			createdAt: now,
			expiresAt:
				typeof input.expiresInMs === 'number' && input.expiresInMs > 0
					? now + input.expiresInMs
					: null,
			lastUsedAt: undefined,
			revokedAt: undefined,
		};
		this.store.saveApiToken(stored);
		return {
			token: sanitizeTokenView(stored, now),
			plaintextToken,
		};
	}

	verifyToken(rawToken: string, now = Date.now()): ApiTokenVerificationResult {
		const trimmed = (rawToken || '').trim();
		if (!trimmed || !trimmed.startsWith('ask_')) {
			return { valid: false, reason: 'Invalid scoped token format' };
		}
		const tokenHash = hashApiToken(trimmed);
		const stored = this.store.findApiTokenByHash(tokenHash);
		if (!stored) {
			return { valid: false, reason: 'Token not found' };
		}
		if (stored.revokedAt) {
			return { valid: false, reason: 'Token has been revoked' };
		}
		if (stored.expiresAt && now > stored.expiresAt) {
			return { valid: false, reason: 'Token has expired' };
		}
		this.store.touchApiToken(stored.id, now);
		return { valid: true, token: stored };
	}

	canApproveAction(token: StoredApiToken, actionKind: string): boolean {
		if (token.scopes.includes('admin')) {
			return true;
		}
		if (!token.scopes.includes('approve')) {
			return false;
		}
		if (!token.allowedActions || token.allowedActions.length === 0) {
			return true;
		}
		return token.allowedActions.includes('*') || token.allowedActions.includes(actionKind);
	}

	listTokens(includeRevoked = false): PublicApiTokenView[] {
		const now = Date.now();
		return this.store
			.listApiTokens()
			.filter((t) => includeRevoked || !t.revokedAt)
			.map((t) => sanitizeTokenView(t, now));
	}

	revokeToken(id: string): boolean {
		return this.store.revokeApiToken(id, Date.now());
	}

	/**
	 * Generates a QR-ready scoped pairing bundle for mobile/remote clients (e.g. Android over WireGuard).
	 * Defaults to `['read', 'supervise']` — Android NEVER needs an `admin` token to consult missions.
	 */
	generatePairingBundle(params: {
		baseUrl: string;
		label?: string;
		scopes?: ApiTokenScope[];
		allowedActions?: string[];
		expiresInMs?: number | null;
		createdBy?: string;
	}): PairingBundle {
		const scopes: ApiTokenScope[] =
			params.scopes && params.scopes.length > 0 ? params.scopes : ['read', 'supervise'];
		const created = this.createToken({
			label: params.label || `Mobile Pair (${new Date().toISOString().slice(0, 10)})`,
			scopes,
			allowedActions: params.allowedActions,
			expiresInMs: params.expiresInMs ?? 30 * 24 * 60 * 60 * 1000,
			createdBy: params.createdBy || 'human',
		});

		const cleanUrl = params.baseUrl.replace(/\/+$/, '');
		const fingerprint = createHash('sha256')
			.update(`${cleanUrl}|${created.token.prefix}|${scopes.join(',')}`)
			.digest('hex')
			.slice(0, 12);

		const qs = new URLSearchParams({
			url: cleanUrl,
			token: created.plaintextToken,
			scopes: scopes.join(','),
			label: created.token.label,
			fp: fingerprint,
		});
		if (created.token.expiresAt) {
			qs.set('exp', String(created.token.expiresAt));
		}
		if (created.token.allowedActions && created.token.allowedActions.length > 0) {
			qs.set('actions', created.token.allowedActions.join(','));
		}

		const securityNotes = [
			'Token plaintext is displayed once and stored only as a SHA-256 hash in SQLite.',
			'Revoke immediately via `ask token revoke ' + created.token.id + '` if the device or QR screenshot is compromised.',
			'Use over WireGuard/Tailscale/private VPN or TLS reverse proxy — never expose plain HTTP on the public Internet.',
		];
		if (scopes.includes('admin')) {
			securityNotes.push('WARNING: This pairing token includes `admin` scope. Prefer `read,supervise` or `read,supervise,approve` for mobile clients.');
		}

		return {
			pairingUri: `ask://pair?${qs.toString()}`,
			payload: {
				v: 1,
				url: cleanUrl,
				token: created.plaintextToken,
				scopes,
				allowedActions: created.token.allowedActions,
				label: created.token.label,
				expiresAt: created.token.expiresAt ?? null,
				fingerprint,
			},
			token: created.token,
			securityNotes,
		};
	}
}
