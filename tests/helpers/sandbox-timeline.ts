/** DIAGNOSTIC, removed by the next commit: the sandbox's timeline as one line, in ms from the worker's spawn. */
import { cpus, loadavg } from 'node:os';
import { __sandboxTimelineForTests, cpuClockStep } from '../../src/eval/rules/regex-sandbox.js';

const AT = ['workerTop', 'warmEnd', 'spinStart', 'spinEnd', 'readyStored', 'messageIn', 'startStored', 'holdEnd', 'matchEnd', 'resultStored'] as const;
const CALLER = { 16: 'spawn', 17: 'readyWake', 18: 'post', 19: 'startWake', 20: 'deadlineEnd', 22: 'lateWake' } as const;

export function timelineLine(label: string, result: unknown, tookMs: number): string {
  const t = __sandboxTimelineForTests() ?? [];
  const from = t[16] || t[18];
  const rel = (v: number | undefined): number | null => (v ? Math.round((v - from) * 10) / 10 : null);
  const at: Record<string, number | null> = {};
  AT.forEach((name, i) => (at[name] = rel(t[i])));
  for (const [i, name] of Object.entries(CALLER)) at[name] = rel(t[Number(i)]);
  const step = cpuClockStep();
  return `TIMELINE ${JSON.stringify({
    label,
    kind: (result as { kind?: string }).kind,
    tookMs: Math.round(tookMs),
    timedOut: t[21] === 1,
    lateTimedOut: t[23] === 1,
    at,
    matchCpuMs: t[11] && t[10] !== undefined ? Math.round((t[11] - t[10]) * 100) / 100 : null,
    step: step ? { stepMs: step.stepMs, tookMs: step.tookMs, moves: step.movesMs.length } : null,
    platform: process.platform,
    node: process.version,
    cpus: cpus().length,
    loadavg: loadavg().map((l) => Math.round(l * 100) / 100),
  })}\n`;
}
