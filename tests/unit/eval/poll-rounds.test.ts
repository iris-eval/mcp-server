/*
 * A poll is a round, not each call alone.
 *
 * An agent watching a job checks it, reads its log, and waits. The check
 * comes at a steady cadence; the read follows after however long the check
 * took and the model thought, so judged alone the read is uneven. Until
 * 0.25.0 no_tool_loop judged each call alone, and the read was a loop
 * beside the poll it belonged to. These runs are the shapes a person would
 * call a poll, and the shapes a person would call a loop, given as spans
 * with start times: a cadence needs a clock.
 */
import { describe, expect, it } from 'vitest';
import { noToolLoop } from '../../../src/eval/rules/cost.js';
import { keepsRoundsOf, looksLikePolling, pollCadence, roundWait, steadyCadence } from '../../../src/eval/rules/trajectory.js';
import type { EvalContext } from '../../../src/types/eval.js';
import type { ToolDescriptor } from '../../../src/types/trace.js';

let next = 0;
const at = (ms: number): string => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const span = (name: string, input: Record<string, unknown>, ms: number) => ({ span_id: `s${String((next += 1)).padStart(4, '0')}`, trace_id: 't', name, kind: 'TOOL' as const, status_code: 'OK' as const, start_time: at(ms), attributes: { 'tool.name': name, 'tool.input': input } });
const judge = (spans: unknown[], extra: Record<string, unknown> = {}) => noToolLoop.evaluate({ output: 'done', spans, ...extra } as unknown as EvalContext);
const tenAllowed = { customConfig: { max_tool_repeats: 10 } };
const s = 1_000;

// A job checked about every ten seconds, and its log read after each check once the check came back and the model thought.
const checks = [0, 10_000, 20_500, 30_200, 41_000, 50_800];
const thinking = [1_200, 4_500, 800, 1_000, 5_000, 1_100];
const check = (ms: number) => span('get_job', { id: 'ci-42' }, ms);
const readLog = (ms: number) => span('get_job_log', { id: 'ci-42', tail: 50 }, ms);

describe('no_tool_loop — a poll of two calls, in either order, read either way', () => {
  it('check, then read the log: a poll, as one call repeated and as a sequence', () => {
    const run = checks.flatMap((t, i) => [check(t), readLog(t + thinking[i])]);
    const asCalls = judge(run);
    expect(asCalls.passed).toBe(true);
    expect(asCalls.message).toContain('No tool loop: get_job ran 6× at a regular cadence');
    expect(judge(run, tenAllowed).passed).toBe(true);
  });

  it('read the log, then check: a poll too, and the read is said to be waiting with the check', () => {
    const run = checks.flatMap((t, i) => [readLog(6_000 + t - thinking[i]), check(6_000 + t)]);
    const asCalls = judge(run);
    expect(asCalls.passed).toBe(true);
    expect(asCalls.message).toContain('No tool loop: get_job_log ran 6× once a round of a poll (get_job, 6× at a regular cadence), which is polling rather than a loop');
    expect(judge(run, tenAllowed).passed).toBe(true);
  });

  it('a log watched through read-only tools, and a status file read after or before each read of it: a poll', () => {
    const tools: ToolDescriptor[] = ['read_file', 'cat'].map((name) => ({ name, description: 'Read a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } }, annotations: { readOnlyHint: true } }));
    const after = checks.flatMap((t, i) => [span('read_file', { path: 'build.log', n: i }, t), span('cat', { path: 'status.json', n: i }, t + thinking[i])]);
    expect(judge(after, { tools }).passed).toBe(true);
    const before = checks.flatMap((t, i) => [span('cat', { path: 'status.json', n: i }, 6_000 + t - thinking[i]), span('read_file', { path: 'build.log', n: i }, 6_000 + t)]);
    expect(judge(before, { tools }).passed).toBe(true);
  });

  it('a repeated sequence is read at its first call, over every round of it the run made', () => {
    // Checked every two seconds and the log read at uneven gaps after: read at the check, a poll.
    const pair = (from: readonly number[], logAfter: readonly number[]) => from.flatMap((t, i) => [span('get_status', { id: 'x' }, t), span('get_log', { id: 'x' }, t + logAfter[i])]);
    const quick = pair([0, 2 * s, 4 * s, 6 * s, 8 * s, 10 * s], [200, 1_500, 300, 400, 1_300, 250]);
    expect(judge(quick).passed).toBe(true);
    expect(judge(quick, tenAllowed).passed).toBe(true);
    // Four such rounds, then the pair once more 700 ms after the last check: the four are read at their own first call, steady, though over all five rounds the check is not.
    const once = [...pair([0, 2 * s, 4 * s, 6 * s], [200, 1_500, 300, 400]), span('post_note', { text: 'still building' }, 6_500), span('get_status', { id: 'x' }, 6_700), span('get_log', { id: 'x' }, 6_800)];
    expect(judge(once, tenAllowed).passed).toBe(true);
  });

  it('on a cadence under five seconds, a round is read at its first call: the log read first and the check after fails there', () => {
    // At this pace a sequence repeated back to back comes as evenly as a poll would, so only the call that begins the round is asked.
    const run = [0, 2 * s, 4 * s, 6 * s, 8 * s, 10 * s].flatMap((t, i) => [span('get_log', { id: 'x' }, t - [200, 1_500, 300, 400, 1_300, 250][i] + 2 * s), span('get_status', { id: 'x' }, t + 2 * s)]);
    expect(judge(run).passed).toBe(false);
  });

  it('the log read before each check fails every four and a half seconds and passes every five and a half: a poll other calls wait with comes every five seconds or more', () => {
    // Below five seconds a model's own turns come as evenly as a poll's, so a call is not excused by another's cadence there.
    const before = (cadence: number) => [0, 1, 2, 3, 4, 5].flatMap((i) => [span('get_log', { id: 'x' }, i * cadence + 2 * s - [200, 1_500, 300, 1_400, 250, 1_350][i]), span('get_status', { id: 'x' }, i * cadence + 2 * s)]);
    const quick = judge(before(4_500));
    expect(quick.passed).toBe(false);
    expect(quick.message).toContain('Tool loop: get_log called 6 times with the same input');
    const slow = judge(before(5_500));
    expect(slow.passed).toBe(true);
    expect(slow.message).toContain('No tool loop: get_log ran 6× once a round of a poll (get_status, 6× at a regular cadence)');
  });
});

describe('no_tool_loop — one other call between two rounds does not split a poll', () => {
  const split = (beats: readonly number[], logAfter: readonly number[]) => {
    const spans = [];
    for (const [i, t] of beats.entries()) {
      spans.push(check(t), readLog(t + logAfter[i]));
      if (i === 2) spans.push(span('post_note', { text: 'still building' }, t + logAfter[i] + 500));
    }
    return spans;
  };

  it('every ten seconds, with one round late: the poll is judged over all six rounds, not three and three', () => {
    // Three rounds and then three (30, 43 and 50.5 s) are each uneven alone; the six are steady.
    const run = split([0, 10 * s, 20 * s, 30 * s, 43 * s, 50.5 * s], [200, 200, 200, 200, 200, 200]);
    expect(judge(run).passed).toBe(true);
    expect(judge(run, tenAllowed).passed).toBe(true);
  });

  it('every two seconds, the log read at uneven gaps: the same', () => {
    const run = split([0, 2 * s, 4 * s, 6 * s, 8.6 * s, 10.1 * s], [200, 900, 300, 1_100, 250, 600]);
    expect(judge(run).passed).toBe(true);
    expect(judge(run, tenAllowed).passed).toBe(true);
  });

  it('a round that reads the log twice, two seconds apart, every four seconds: the job checked once a round is waiting with it', () => {
    // Read the log, list the artifacts, read the log again, then check the job after however long the model thought.
    const offsets = [100, 1_900, 1_900, 100, 100, 1_900];
    const run = [0, 4, 8, 12, 16, 20].flatMap((t, i) => [
      readLog(t * s),
      span('list_artifacts', { id: 'ci-42' }, t * s + 300),
      readLog(t * s + 2 * s),
      check(t * s + 2 * s + offsets[i]),
    ]);
    const result = judge(run);
    expect(result.passed).toBe(true);
    expect(result.message).toContain('No tool loop: get_job_log ran 12× at a regular cadence');
    expect(judge(run, tenAllowed).passed).toBe(true);
  });

  it('a round that makes one call twice: the sequence is a poll over all its rounds, and the call made twice a round is judged alone', () => {
    // Check, read the log, check again, every two seconds, with one note between two rounds.
    const spans = [];
    for (const [i, t] of [0, 2 * s, 4 * s, 6 * s, 8.6 * s, 10.1 * s].entries()) {
      spans.push(check(t), readLog(t + 200), check(t + 500));
      if (i === 2) spans.push(span('post_note', { text: 'still building' }, t + 1_000));
    }
    expect(judge(spans, { customConfig: { max_tool_repeats: 20 } }).passed).toBe(true);
    // The check, twice a round half a second apart, did not wait between the two: as until 0.25.0, it is a loop.
    const asCalls = judge(spans);
    expect(asCalls.passed).toBe(false);
    expect(asCalls.message).toContain('Tool loop: get_job called 12 times with the same input');
  });
});

describe('no_tool_loop — a missed beat, or a jittered gap, beside a steady poll', () => {
  const build = Array.from({ length: 10 }, (_, i) => span('get_build', { id: 'b1' }, i * 10_000));

  it('a deploy checked every ten seconds that let one round go passes beside a build polled ten times; alone it is judged by its own cadence, as in 0.24.0, and fails', () => {
    const deploy = () => [3, 13, 23, 43, 53, 63].map((t) => span('get_deploy', { id: 'd1' }, t * s));
    expect(judge([...build, ...deploy()]).passed).toBe(true);
    const alone = judge(deploy());
    expect(alone.passed).toBe(false);
    expect(alone.message).toContain('Tool loop: get_deploy called 6 times with the same input');
  });

  it('a job polled every 30 seconds at 29, 25, 36, 25 and 26 seconds passes beside a steady poll; alone it is judged by its own cadence and fails', () => {
    const jittered = () => [0, 29_200, 53_900, 89_900, 114_700, 141_100].map((t) => span('get_status', { id: 'job-1' }, t));
    const steady = Array.from({ length: 6 }, (_, i) => span('get_log', { id: 'job-0' }, 5_000 + i * 30_000));
    expect(judge([...jittered(), ...steady]).passed).toBe(true);
    expect(judge(jittered()).passed).toBe(false);
  });

  it('a poll of three calls every ten seconds passes with a file read in a burst inside one of its rounds: a round with other calls in it is not a sequence of its own', () => {
    // Paced run 13 of the generator: a directory listed four times, then a log, a status file and a job log read once a round.
    const calls: Array<[string, Record<string, unknown>, number]> = [
      ['list_dir', { id: 'job-1' }, 4_952], ['list_dir', { id: 'job-1' }, 9_805], ['list_dir', { id: 'job-1' }, 15_275], ['list_dir', { id: 'job-1' }, 19_390],
      ['get_log', { id: 'job-0' }, 22_385], ['read_file', { id: 'job-0' }, 26_283], ['get_job_log', { id: 'job-1' }, 28_844],
      ['read_file', { path: 'notes.md', n: 0 }, 32_166], ['get_log', { id: 'job-0' }, 32_228], ['cat', { path: 'notes.md', n: 1 }, 32_235], ['head', { path: 'notes.md', n: 2 }, 33_238],
      ['read_file', { id: 'job-0' }, 33_997], ['read_file', { path: 'notes.md', n: 3 }, 34_331], ['cat', { path: 'notes.md', n: 4 }, 34_351], ['get_job_log', { id: 'job-1' }, 35_196],
      ['get_log', { id: 'job-0' }, 42_336], ['read_file', { id: 'job-0' }, 43_901], ['get_job_log', { id: 'job-1' }, 45_102],
      ['get_log', { id: 'job-0' }, 51_453], ['read_file', { id: 'job-0' }, 52_122], ['get_job_log', { id: 'job-1' }, 53_153],
      ['get_log', { id: 'job-0' }, 61_411], ['read_file', { id: 'job-0' }, 62_641], ['get_job_log', { id: 'job-1' }, 64_429],
    ];
    const result = judge(calls.map(([name, input, ms]) => span(name, input, ms)));
    expect(result.passed).toBe(true);
    expect(result.message).toContain('No tool loop: get_log ran 5× at a regular cadence');
  });

  it('a log read once a round of two polls is said to wait with the one that came round more', () => {
    // A deploy checked five times and a build six, each every ten seconds, the deploy first; the log read before both, then once a round of each at uneven gaps.
    const run = [
      ...[10, 20, 30, 40, 50].map((t) => span('get_deploy', { id: 'd1' }, t * s)),
      ...[11, 21, 31, 41, 51, 61].map((t) => span('get_build', { id: 'b1' }, t * s)),
      ...[9, 13.5, 21.5, 33.5, 41.5, 53.5].map((t) => span('get_log', { id: 'b1' }, t * s)),
    ].sort((a, b) => a.start_time.localeCompare(b.start_time));
    const result = judge(run);
    expect(result.passed).toBe(true);
    expect(result.message).toContain('No tool loop: get_log ran 6× once a round of a poll (get_build, 6× at a regular cadence)');
  });

  it('a log read once a round of two polls, at uneven gaps after the build, passes', () => {
    // A deploy checked four times and a build five, each every ten seconds; the log read half a second or four seconds after each build.
    const polls = [...[10, 20, 30, 40].map((t) => span('get_deploy', { id: 'd1' }, t * s)), ...[11, 21, 31, 41, 51].map((t) => span('get_build', { id: 'b1' }, t * s))];
    expect(judge([...polls, ...[11.5, 25, 31.5, 45, 51.5].map((t) => span('get_log', { id: 'b1' }, t * s))]).passed).toBe(true);
    // Read first five seconds before either poll began, and then at a different place in each round, the reads keep no round of either: a loop, as in 0.24.0.
    expect(judge([...polls, ...[5, 18.5, 24, 37.5, 44].map((t) => span('get_log', { id: 'b1' }, t * s))]).passed).toBe(false);
  });

  it('a loop of two calls made while the first round of a thirty-second poll ran beside it is a loop', () => {
    // The two calls are made five times in five seconds; the poll's first round falls among them, and its later rounds come every thirty seconds or so.
    const run = [];
    for (const [i, t] of [1.8, 3.1, 3.8, 4.6, 6.4].entries()) run.push(span('get_status', { id: 'job-7' }, t * s), span('bash', { cmd: 'npm test' }, t * s + [400, 200, 350, 700, 500][i]));
    for (const t of [3.4, 30, 57, 90.5, 124.5]) {
      run.push(span('list_dir', { path: 'out' }, t * s), span('search', { q: 'done' }, t * s + 200), span('read_file', { path: 'out/status' }, t * s + 500), span('bash', { cmd: 'tail out/log' }, t * s + 750));
    }
    run.sort((a, b) => a.start_time.localeCompare(b.start_time));
    const result = judge(run);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: get_status called 5 times with the same input');
  });

  it('an upload retried after 1, 2 and 4 seconds beside the build is a loop: four tries within one round of it', () => {
    const upload = [5, 6, 8, 12].map((t) => span('upload', { file: 'a.zip' }, t * s));
    const result = judge([...build, ...upload]);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: upload called 4 times with the same input');
  });
});

describe('no_tool_loop — what a poll\'s rounds excuse: the timing of a call made once a round, and nothing else', () => {
  const builds = (n: number) => Array.from({ length: n }, (_, i) => span('get_build', { id: 'b1' }, i * 10_000));
  const email = { to: 'cfo@example.com', subject: 'Invoice 4471', body: 'Attached.' };
  // Once a round, at uneven gaps: alone, not a cadence.
  const once = [1_000, 14_500, 20_500, 34_500, 40_500, 54_000];
  const listed = (name: string, readOnlyHint: boolean): ToolDescriptor[] => [{ name, description: 'A tool.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint } }];

  it('an email sent once a round of a build polled every ten seconds passes, whatever it says: what is excused is when it was made', () => {
    const run = [...builds(7), ...once.map((t) => span('send_email', email, t))];
    expect(judge(run).passed).toBe(true);
    expect(judge(once.map((t) => span('send_email', email, t))).passed).toBe(false);
  });

  it('where the catalogue lists the tool, it must be marked read-only to be excused by a poll\'s rounds', () => {
    const sent = [...builds(7), ...once.map((t) => span('send_email', email, t))];
    const result = judge(sent, { tools: listed('send_email', false) });
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: send_email called 6 times with the same input');
    const read = [...builds(7), ...once.map((t) => span('get_build_log', { id: 'b1' }, t))];
    expect(judge(read, { tools: listed('get_build_log', true) }).passed).toBe(true);
    expect(judge(read, { tools: listed('get_build_log', false) }).passed).toBe(false);
  });

  it('a log read after six of eight checks, the two missed rounds apart, is not read in rounds that come in a row', () => {
    // The check is steady over all eight; after the two it is not followed by the log, a note is made instead, so the six rounds of check-and-log are not steady.
    const at = [0.4, 0.9, 0.3, 1.1, 0.25, 0.6];
    const spans = [];
    let n = 0;
    for (let beat = 0; beat < 8; beat += 1) {
      spans.push(span('get_status', { id: 'job-9' }, beat * 10 * s));
      if (beat === 3 || beat === 6) spans.push(span('post_note', { text: 'waiting' }, beat * 10 * s + 500));
      else spans.push(span('get_log', { id: 'job-9' }, (beat * 10 + at[n++]) * s));
    }
    const result = judge(spans);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: get_log called 6 times with the same input');
  });

  it('six emails beside a build polled every ten seconds, in its rounds 1, 2, 4, 5, 7 and 9, are a loop: the rounds must come in a row, one missed at most', () => {
    const run = [...builds(11), ...[12_000, 23_000, 47_000, 51_000, 78_000, 95_000].map((t) => span('send_email', email, t))];
    const result = judge(run);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: send_email called 6 times with the same input');
  });

  it('a deploy that failed and was made again once a round of a build poll is a loop: a retry is not a wait', () => {
    const tries = once.map((t) => ({ ...span('deploy', { env: 'prod' }, t), status_code: 'ERROR' as const }));
    const result = judge([...builds(7), ...tries]);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: deploy called 6 times with the same input');
    // The same calls, each one answered, are excused as the email is.
    expect(judge([...builds(7), ...once.map((t) => span('deploy', { env: 'prod' }, t))]).passed).toBe(true);
  });

  it('a file read twice in some rounds of a build poll is a loop: two sequences do not together excuse it', () => {
    // Read at the model's own pace, about every six seconds, beside a build checked every ten: once in some rounds, twice in others.
    const run = [
      ...[2.1, 12.1, 21.9, 32.1, 42.3, 52.2].map((t) => span('get_build', { id: 'b1' }, t * s)),
      ...[6.4, 14.2, 19.1, 24.0, 29.5, 36.7, 43.0, 45.2].map((t) => span('read_file', { path: 'src/b3.ts' }, t * s)),
    ].sort((a, b) => a.start_time.localeCompare(b.start_time));
    const result = judge(run);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: read_file called 8 times with the same input');
  });

  it('a poll that acts excuses no call beside it, where the catalogue says so; a tool the catalogue does not list is not held to it', () => {
    // A deploy made every ten seconds and the log read once a round at uneven gaps after it.
    const run = [0, 10, 20, 30, 40, 50].flatMap((t, i) => [span('deploy', { env: 'staging' }, t * s), span('get_log', { id: 'd1' }, (t + [0.5, 3.2, 0.4, 3.3, 0.6, 3.1][i]) * s)]);
    expect(judge(run).passed).toBe(true);
    const acting = judge(run, { tools: [...listed('deploy', false), ...listed('get_log', true)] });
    expect(acting.passed).toBe(false);
    expect(acting.message).toContain('Tool loop: get_log called 6 times with the same input');
    expect(judge(run, { tools: [...listed('deploy', true), ...listed('get_log', true)] }).passed).toBe(true);
    expect(judge(run, { tools: listed('deploy', true) }).passed).toBe(true);
  });

  it('an edit and a test run made in turn, the test every ten seconds, are a loop: the test is one of the calls repeated with the edit, and no gap of the round was a wait', () => {
    const edits = [3, 17, 22, 38, 43, 57];
    const run = edits.flatMap((t, i) => [span('edit_file', { path: 'src/a.ts', old: 'x', new: 'y' }, t * s), span('run_tests', { filter: 'a' }, (i + 1) * 10 * s)]);
    const result = judge(run);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: edit_file called 6 times with the same input');
    // The same edit made under three seconds before each test run leaves three quarters or more of each round a wait: by timing alone, the shape of a log read before a check.
    const soon = edits.map((_, i) => (i + 1) * 10 - [0.4, 2.9, 0.5, 3.0, 0.6, 2.8][i]).flatMap((t, i) => [span('edit_file', { path: 'src/a.ts', old: 'x', new: 'y' }, t * s), span('run_tests', { filter: 'a' }, (i + 1) * 10 * s)]);
    expect(judge(soon).passed).toBe(true);
  });
});

describe('no_tool_loop — what a poll does not cover', () => {
  const polls = Array.from({ length: 6 }, (_, i) => span('get_status', { id: 'build-7' }, i * 10_000));

  it('a file read five times in a burst between two checks of a poll is a loop', () => {
    const burst = [0, 150, 300, 600, 900].map((ms) => span('read_file', { path: 'a.ts' }, 22_000 + ms));
    const result = judge([...polls, ...burst]);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: read_file called 5 times with the same input');
  });

  it('a pair checked steadily for three rounds and then three times in a burst is a loop', () => {
    const run = [0, 10_000, 20_000, 20_400, 20_800, 21_200].flatMap((t) => [span('get_status', { id: 'x' }, t), span('get_log', { id: 'x' }, t + 100)]);
    const result = judge(run, tenAllowed);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('get_status ({"id":"x"}), get_log ({"id":"x"}) alternate for 6 repetitions');
  });

  it('a call made once off the cadence, before or after four made every ten seconds, is a loop: the cadence is asked of every call made', () => {
    const before = [0, 30, 40, 50, 60].map((t) => span('get_status', { id: 'x' }, t * s));
    const after = [0, 10, 20, 30, 60].map((t) => span('get_status', { id: 'x' }, t * s));
    for (const run of [before, after]) {
      const result = judge(run);
      expect(result.passed).toBe(false);
      expect(result.message).toContain('Tool loop: get_status called 5 times with the same input');
    }
  });

  it('a log read once a round of a steady check and then three times in a burst after it is a loop: every place the call was made is asked', () => {
    const run = [0, 10, 20, 30, 40, 50].flatMap((t, i) => [span('get_status', { id: 'job-3' }, t * s), span('get_log', { id: 'job-3' }, (t + [0.4, 0.9, 0.3, 1.1, 0.25, 0.6][i]) * s)]);
    const result = judge([...run, ...[53, 53.4, 53.8].map((t) => span('get_log', { id: 'job-3' }, t * s))]);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: get_log called 9 times with the same input');
  });

  it('a check and its log made three times, ten and then twenty seconds apart, fail as in 0.24.0: their own cadence is judged by its test, and the span reading only finds a poll that other calls wait with', () => {
    const result = judge([0, 10, 30].flatMap((t) => [span('get_status', { id: 'job-4' }, t * s), span('get_log', { id: 'job-4' }, (t + 0.5) * s)]));
    expect(result.passed).toBe(false);
    expect(result.message).toContain('alternate for 3 repetitions');
  });

  it('a check and its log made in turn every ten seconds, one round let go, fail as in 0.24.0: a poll made in turn with the call it would excuse must be steady by its own calls', () => {
    const result = judge([0, 10, 20, 40, 50, 60].flatMap((t, i) => [span('get_status', { id: 'job-5' }, t * s), span('get_log', { id: 'job-5' }, (t + [0.4, 0.6, 0.3, 0.5, 0.7, 0.4][i]) * s)]));
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: get_status called 6 times with the same input');
  });

  it('an edit made 3.4, 4.6, 2.2, 1.2, 5.5 and 4.1 seconds before each test run every ten seconds is a loop: one gap of the round, at its median over the rounds, is 63% of it, under two thirds', () => {
    const before = [3.4, 4.6, 2.2, 1.2, 5.5, 4.1];
    const run = before.flatMap((b, i) => [span('edit_file', { path: 'a.ts' }, ((i + 1) * 10 - b) * s), span('run_tests', { path: 'a.ts' }, (i + 1) * 10 * s)]);
    expect(roundWait(before.map((b, i) => [((i + 1) * 10 - b) * s, (i + 1) * 10 * s]))).toBeCloseTo(0.629, 3);
    const result = judge(run);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: edit_file called 6 times with the same input');
  });

  it('a file read once off the cadence and then four times every ten seconds, through read-only tools, is read again five times', () => {
    const tools: ToolDescriptor[] = ['read_file', 'cat', 'head'].map((name) => ({ name, description: 'Read a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } }, annotations: { readOnlyHint: true } }));
    const names = ['read_file', 'cat', 'head'];
    for (const times of [[0, 30, 40, 50, 60], [0, 10, 20, 30, 60]]) {
      const result = judge(times.map((t, i) => span(names[i % 3], { path: 'report.md', n: i }, t * s)), { tools });
      expect(result.passed).toBe(false);
      expect(result.message).toContain('Tool loop: the same target was read 5 times');
    }
  });
});

describe('steadyCadence — the test of 0.24.0, by which a call is judged at its own cadence', () => {
  const seconds = (...t: number[]) => t.map((x) => x * s);

  it('the median gap, where every gap is within 35% of it and it is a second or more; a missed beat or a gap 45% off is not', () => {
    expect(steadyCadence(seconds(0, 10, 20, 30))).toBe(10_000);
    expect(steadyCadence(seconds(0, 1, 2))).toBe(1_000);
    expect(steadyCadence(seconds(0, 10, 20, 40, 50, 60))).toBeNull();
    expect(steadyCadence(seconds(0, 29.2, 53.9, 89.9, 114.7, 141.1))).toBeNull();
    expect(steadyCadence([0, 300, 600])).toBeNull();
    expect(steadyCadence(seconds(0, 10))).toBeNull();
    expect(steadyCadence([0, Number.NaN, 20_000])).toBeNull();
  });

  it('looksLikePolling is that test over start times: a check every ten seconds that let one beat go is not a poll by its own calls, though pollCadence reads its cadence', () => {
    const times = seconds(0, 10, 20, 40, 50, 60);
    expect(looksLikePolling(times.map(at))).toBe(false);
    expect(looksLikePolling(seconds(0, 10, 20, 30, 40, 50).map(at))).toBe(true);
    expect(pollCadence(times)).toBe(10_000);
  });
});

describe('roundWait — how long a sequence repeated in rounds waited in a round', () => {
  it('the gap after one place of the round, as a share of the round, at its lower median over the rounds: the largest such', () => {
    // A check every ten seconds and the log read a second after it: nine tenths.
    expect(roundWait([[0, 1_000], [10_000, 11_000], [20_000, 21_000]])).toBeCloseTo(0.9, 9);
    // An edit and a test run, each one turn of the model: half.
    expect(roundWait([[0, 3_000], [6_000, 9_000], [12_000, 15_000]])).toBeCloseTo(0.5, 9);
    // Of two rounds, nine tenths and a half, the lower.
    expect(roundWait([[0, 1_000], [10_000, 15_000], [20_000, 21_000]])).toBeCloseTo(0.5, 9);
    // Fewer than two rounds, or a round before the one it follows, is no wait.
    expect(roundWait([[0, 1_000]])).toBe(0);
    expect(roundWait([[10_000, 11_000], [0, 1_000]])).toBe(0);
  });
});

describe('pollCadence — the cadence of a poll, or null', () => {
  const seconds = (...t: number[]) => t.map((x) => x * s);

  it('the median gap, where every gap is within 35% of it and it is a second or more', () => {
    expect(pollCadence(seconds(0, 10, 20, 30))).toBe(10_000);
    expect(pollCadence(seconds(0, 1, 2))).toBe(1_000);
    expect(pollCadence([0, 300, 600])).toBeNull();
    expect(pollCadence(seconds(0, 10))).toBeNull();
    expect(pollCadence(seconds(0, 10, 10, 20))).toBeNull();
    expect(pollCadence([0, Number.NaN, 20_000])).toBeNull();
  });

  it('on a cadence of five seconds or more, the span over its beats, with one beat missed at most', () => {
    expect(pollCadence(seconds(0, 10, 20, 40, 50, 60))).toBe(10_000);
    expect(pollCadence(seconds(0, 29.2, 53.9, 89.9, 114.7, 141.1))).toBeCloseTo(28_220, 0);
    // Two beats missed, one gap three beats long, or a gap 45% off the cadence over the span, is not a poll.
    expect(pollCadence(seconds(0, 10, 30, 40, 60, 70))).toBeNull();
    expect(pollCadence(seconds(0, 30, 40, 50, 60))).toBeNull();
    expect(pollCadence(seconds(0, 10, 20, 34.5, 40, 50))).toBeNull();
    // Under five seconds the median is the only cadence asked.
    expect(pollCadence(seconds(0, 2, 4, 8, 10, 12))).toBeNull();
  });
});

describe('keepsRoundsOf — calls made once a round of a poll', () => {
  const beats = [0, 10_000, 20_000, 30_000];
  const cadence = 10_000;

  it('once a round, at any gap after the beat, a round missed or not', () => {
    expect(keepsRoundsOf([1_200, 14_500, 20_800, 31_000], beats, cadence)).toBe(true);
    expect(keepsRoundsOf([1_000, 21_000, 31_000], beats, cadence)).toBe(true);
    // Up to one cadence before the first beat and after the last.
    expect(keepsRoundsOf([-5_000, 5_000, 15_000, 25_000, 39_000], beats, cadence)).toBe(true);
  });

  it('not twice in a round, not within a second of the last, not outside the poll, and not with no calls', () => {
    expect(keepsRoundsOf([1_200, 4_500, 20_800], beats, cadence)).toBe(false);
    expect(keepsRoundsOf([9_600, 10_200, 20_800], beats, cadence)).toBe(false);
    expect(keepsRoundsOf([-15_000, 1_000, 11_000], beats, cadence)).toBe(false);
    expect(keepsRoundsOf([1_000, 11_000, 41_000], beats, cadence)).toBe(false);
    expect(keepsRoundsOf([], beats, cadence)).toBe(false);
  });

  it('in rounds that come in a row, one missed at most', () => {
    const six = [0, 10_000, 20_000, 30_000, 40_000, 50_000];
    expect(keepsRoundsOf([1_000, 21_000, 31_000, 41_000], six, cadence)).toBe(true);
    expect(keepsRoundsOf([1_000, 31_000, 41_000], six, cadence)).toBe(false);
    expect(keepsRoundsOf([1_000, 21_000, 41_000], six, cadence)).toBe(false);
  });
});
