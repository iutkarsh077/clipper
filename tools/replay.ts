/**
 * Replay a recorded stream's signals through the trigger engine.
 *
 *   npm run replay -- "C:\Users\you\Videos\Clipper\<session>\signals.jsonl" [--threshold 0.5,0.6,0.7] [--sweeps]
 *
 * Mark moments while streaming with Ctrl+Shift+M (or clip them with the hotkey);
 * this shows how many of them each threshold would have caught. No API calls.
 */
import { readFileSync } from 'node:fs';
import { formatReplay, parseJsonl, replaySignals } from '../src/main/signals/replay';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('Usage: npm run replay -- <signals.jsonl> [--threshold 0.5,0.6,0.7] [--sweeps]');
  process.exit(1);
}
const ti = args.indexOf('--threshold');
const thresholds = ti >= 0 ? args[ti + 1].split(',').map(Number) : [0.5, 0.6, 0.7];
const lines = parseJsonl(readFileSync(file, 'utf8'));
console.log(`${file}: ${lines.length} signal lines`);
for (const t of thresholds) console.log(formatReplay(replaySignals(lines, { threshold: t, sweeps: args.includes('--sweeps') })));
