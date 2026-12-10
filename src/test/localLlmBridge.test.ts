import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import {
	heuristicClassifyBlocker,
	heuristicSummarizeErrorLog,
	heuristicSummarizeGitDiff,
	LocalLlmBridge,
} from '../core/localLlmBridge';

describe('localLlmBridge: heuristic fallback compression and classification', () => {
	it('compresses large repetitive error logs and estimates token savings', async () => {
		const filler = Array.from({ length: 120 }, (_, i) => `DEBUG step ${i}: scanning node_modules/pkg/index.js`).join('\n');
		const log = `${filler}\nTypeError: Cannot read properties of undefined (reading 'accessToken')\n    at ClaudeProvider.fetch (src/providers/claude.ts:124:19)\n    at ProviderRegistry.refresh (src/registry.ts:104:5)`;

		const bridge = new LocalLlmBridge(() => '', () => '');
		const res = await bridge.summarizeErrorLog(log, 8);
		assert.strictEqual(res.usedLocalLlm, false);
		assert.ok(res.compressedChars < res.originalChars);
		assert.ok(res.estimatedTokensSaved > 0);
		assert.ok(res.summary.includes('TypeError'));
		assert.ok(res.summary.includes('src/providers/claude.ts:124:19'));
	});

	it('summarizes git diffs accurately', () => {
		const diff = `diff --git a/src/core/lockEngine.ts b/src/core/lockEngine.ts
index 111..222 100644
--- a/src/core/lockEngine.ts
+++ b/src/core/lockEngine.ts
+export class SessionLockEngine {}
+const ttl = 15000;
-const oldVar = 1;`;
		const summary = heuristicSummarizeGitDiff(diff);
		assert.ok(summary.includes('1 file(s) changed (+2 / -1 lines)'));
		assert.ok(summary.includes('src/core/lockEngine.ts: +2/-1'));
	});

	it('classifies blocker severity for mobile notifications', () => {
		const critical = heuristicClassifyBlocker('Quota exhausted and lock conflict detected');
		assert.strictEqual(critical.severity, 'critical');
		assert.strictEqual(critical.notifyMobile, true);

		const high = heuristicClassifyBlocker('Agent waiting for user approval');
		assert.strictEqual(high.severity, 'high');
		assert.strictEqual(high.notifyMobile, true);

		const low = heuristicClassifyBlocker('Indexing workspace files');
		assert.strictEqual(low.severity, 'low');
		assert.strictEqual(low.notifyMobile, false);
	});

	it('handles direct heuristicSummarizeErrorLog calls cleanly', () => {
		const short = 'Error: line 1\nError: line 2';
		assert.strictEqual(heuristicSummarizeErrorLog(short, 10), short);
	});
});
