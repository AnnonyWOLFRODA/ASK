import { ClaudeProvider } from '../providers/claude';
import { CodexProvider } from '../providers/codex';
import { RoutaticProvider } from '../providers/routatic';
import { selectWindow } from '../providers/types';

async function main() {
	const providers = [
		new ClaudeProvider(),
		new CodexProvider(() => undefined, '3.0.0'),
		new RoutaticProvider(() => undefined, () => ({ fiveHour: 12, weekly: 30, monthly: 60 })),
	];
	for (const p of providers) {
		const det = await p.detect();
		console.log(`\n--- ${p.id} detected=${det.detected}${det.reason ? ' reason=' + det.reason : ''}`);
		if (!det.detected) {continue;}
		try {
			const t0 = Date.now();
			const snap = await p.fetch();
			console.log(`fetched in ${Date.now() - t0}ms plan=${snap.plan ?? '-'} tokens=${snap.tokens ?? '-'}`);
			for (const w of snap.windows) {
				console.log(`  [${w.scope}] ${w.label}: ${w.percent.toFixed(1)}%  ${w.detail ?? ''}  resets=${w.resetsAt?.toISOString() ?? 'n/a'}${w.secondary ? ' (extra)' : ''}`);
			}
			for (const s of snap.stats) {console.log(`  stat ${s.label} = ${s.value}`);}
			for (const sec of snap.sections ?? []) {console.log(`  section ${sec.title}: ${sec.rows.length} rows`);}
			console.log(`  selectWindow short=${selectWindow(snap.windows,'short')?.label} long=${selectWindow(snap.windows,'long')?.label} max=${selectWindow(snap.windows,'max')?.percent.toFixed(1)}%`);
		} catch (e) {
			console.log('  FETCH ERROR:', e instanceof Error ? e.message : e);
		}
	}
}
main();
