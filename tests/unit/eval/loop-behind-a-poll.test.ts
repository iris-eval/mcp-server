/*
 * A poll does not hide a loop.
 *
 * no_tool_loop reads a run three ways: one call repeated past the
 * allowance, a sequence of calls repeated in turn, one target read again
 * through several tools. In each, a repetition at a steady cadence is a
 * machine waiting and is passed over. Each reading used to ask one
 * repetition only (the most repeated call, the longest sequence of a
 * length, the most-read target), so when that one was a poll the reading
 * ended there, and a loop of the same kind behind it was never looked at.
 *
 * A cadence needs a clock, so every run here is given as spans with start
 * times: a tool_calls entry carries none, and nothing in it is ever a poll.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { noToolLoop, repeatedPastAllowance } from '../../../src/eval/rules/cost.js';
import type { EvalContext } from '../../../src/types/eval.js';
import type { ToolDescriptor } from '../../../src/types/trace.js';

const at = (ms: number): string => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const span = (i: number, name: string, input: Record<string, unknown>, ms: number) => ({ span_id: `s${String(i).padStart(4, '0')}`, trace_id: 't', name, kind: 'TOOL' as const, status_code: 'OK' as const, start_time: at(ms), attributes: { 'tool.name': name, 'tool.input': input } });
const judge = (spans: unknown[], extra: Record<string, unknown> = {}) => noToolLoop.evaluate({ output: 'done', spans, ...extra } as unknown as EvalContext);

describe('no_tool_loop — a call repeated past the allowance, behind a poll', () => {
  // get_status six times at a steady cadence is a machine waiting. read_file five times on one path, with no cadence, is not.
  const polls = Array.from({ length: 6 }, (_, i) => span(i, 'get_status', { id: 'build-7' }, i * 10_000));
  const rereads = [0, 300, 700, 12_000, 12_100].map((ms, i) => span(100 + i, 'read_file', { path: 'src/same.ts' }, 60_000 + ms));

  it('the call made five times with no cadence is the loop, though a poll was made six times', () => {
    const result = judge([...polls, ...rereads]);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: read_file called 5 times with the same input');
    expect(result.value).toEqual({ stat: 'max_repeats_of_one_call', unit: 'calls', value: 5 });
    expect(result.score).toBe(0.5);
    // The evidence is the loop's: its count, and its five calls.
    expect(result.evidence?.[0]).toMatchObject({ type: 'count', stat: 'max_repeats_of_one_call', value: 5, threshold: 3 });
    expect(result.evidence?.slice(1).map((e) => (e.type === 'toolCall' ? e.index : -1))).toEqual([6, 7, 8, 9, 10]);
  });

  it('whichever comes first in the run, and with a second poll between them', () => {
    expect(judge([...rereads.map((s, i) => ({ ...s, start_time: at(i * 137) })), ...polls.map((s, i) => ({ ...s, start_time: at(60_000 + i * 10_000) }))]).passed).toBe(false);
    const second = Array.from({ length: 5 }, (_, i) => span(200 + i, 'get_queue', { id: 'q' }, 200_000 + i * 5_000));
    const result = judge([...polls, ...second, ...rereads.map((s, i) => ({ ...s, start_time: at(300_000 + [0, 300, 700, 12_000, 12_100][i]) }))]);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('read_file called 5 times');
  });

  it('a poll alone still passes and is said to be one; two polls pass, and the one named is the most repeated', () => {
    const waiting = judge(polls);
    expect(waiting.passed).toBe(true);
    expect(waiting.message).toContain('No tool loop: get_status ran 6× at a regular cadence, which is polling rather than a loop');
    expect(waiting.evidence).toEqual([
      { type: 'count', stat: 'max_repeats_of_one_call', unit: 'calls', value: 6, threshold: 3, thresholdSource: 'default' },
      { type: 'count', stat: 'regularly_spaced_repetitions', unit: 'calls', value: 6 },
    ]);
    const second = Array.from({ length: 5 }, (_, i) => span(200 + i, 'get_queue', { id: 'q' }, 200_000 + i * 5_000));
    const both = judge([...polls, ...second]);
    expect(both.passed).toBe(true);
    expect(both.message).toContain('get_status ran 6× at a regular cadence');
  });

  it('of two calls repeated past the allowance, the most repeated is the one named, whichever came first: two loops, or two polls', () => {
    // read_file four times and then write_file six times, neither at a cadence: write_file is the loop.
    const fewer = [0, 300, 700, 12_000].map((ms, i) => span(300 + i, 'read_file', { path: 'src/other.ts' }, ms));
    const more = [0, 400, 900, 5_000, 5_100, 20_000].map((ms, i) => span(400 + i, 'write_file', { path: 'out.txt' }, 30_000 + ms));
    const loops = judge([...fewer, ...more]);
    expect(loops.passed).toBe(false);
    expect(loops.message).toContain('Tool loop: write_file called 6 times with the same input');
    expect(loops.value).toEqual({ stat: 'max_repeats_of_one_call', unit: 'calls', value: 6 });
    // get_queue polled five times and then get_status six times: the one named is get_status.
    const second = Array.from({ length: 5 }, (_, i) => span(200 + i, 'get_queue', { id: 'q' }, i * 5_000));
    const polledLater = polls.map((s, i) => ({ ...s, start_time: at(100_000 + i * 10_000) }));
    const waiting = judge([...second, ...polledLater]);
    expect(waiting.passed).toBe(true);
    expect(waiting.message).toContain('get_status ran 6× at a regular cadence');
  });

  it('a loop alone is the loop it was, and a call repeated within the allowance behind a poll is nothing', () => {
    const alone = judge(rereads);
    expect(alone.passed).toBe(false);
    expect(alone.message).toContain('read_file called 5 times with the same input');
    expect(judge([...polls, ...rereads.slice(0, 3)]).passed).toBe(true);
  });
});

describe('no_tool_loop — a repeated sequence, behind a polled one of the same length', () => {
  // Two calls polled four times over at a steady cadence, then two other calls in turn three times with none.
  const polled = Array.from({ length: 4 }, (_, r) => [span(2 * r, 'get_status', { id: 'build-7' }, r * 10_000), span(2 * r + 1, 'get_log', { id: 'build-7' }, r * 10_000 + 200)]).flat();
  const turns = [0, 150, 400, 500, 900, 1_000].map((ms, i) => span(100 + i, i % 2 === 0 ? 'open_page' : 'close_page', { n: 1 }, 60_000 + ms));
  const allowance = { customConfig: { max_tool_repeats: 10 } };

  it('the two calls that alternate three times with no cadence are the loop', () => {
    const behind = judge([...polled, ...turns], allowance);
    expect(behind.passed).toBe(false);
    expect(behind.message).toContain('Tool loop: open_page ({"n":1}), close_page ({"n":1}) alternate for 3 repetitions');
    expect(behind.value).toEqual({ stat: 'repeated_sequences', unit: 'repetitions', value: 3 });
  });

  it('the polled pair alone is still a machine waiting, and the pair with no cadence alone is still a loop', () => {
    expect(judge(polled, allowance).passed).toBe(true);
    const alone = judge(turns);
    expect(alone.passed).toBe(false);
    expect(alone.message).toContain('alternate for 3 repetitions');
  });

  it('two calls in turn twice are inside the allowance, behind a poll as anywhere else: a plan done twice is a retry', () => {
    const twice = turns.slice(0, 4);
    expect(judge(twice).passed).toBe(true);
    expect(judge([...polled, ...twice], allowance).passed).toBe(true);
  });
});

describe('no_tool_loop — a target read again, behind a polled one', () => {
  // One log read six times ten seconds apart through three read-only tools, then one file read five times with no cadence.
  const tools: ToolDescriptor[] = ['read_file', 'cat', 'head'].map((name) => ({ name, description: 'Read a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } }, annotations: { readOnlyHint: true } }));
  const names = ['read_file', 'cat', 'head'];
  const watched = Array.from({ length: 6 }, (_, i) => span(200 + i, names[i % 3], { path: 'build.log', n: i }, i * 10_000));
  const reread = [0, 300, 700, 12_000, 12_100].map((ms, i) => span(300 + i, names[i % 3], { path: 'report.md', n: i }, 90_000 + ms));

  it('the file read five times with no cadence is the finding', () => {
    const target = judge([...watched, ...reread], { tools });
    expect(target.passed).toBe(false);
    expect(target.message).toContain('Tool loop: the same target was read 5 times through 3 tools');
    expect(target.value).toEqual({ stat: 'reads_of_one_target', unit: 'reads', value: 5 });
  });

  it('the watched log alone still passes, and the file alone is still the finding', () => {
    expect(judge(watched, { tools }).passed).toBe(true);
    expect(judge(reread, { tools }).passed).toBe(false);
  });

  it('whichever is read first: the file read five times before the log is watched six times is the finding too', () => {
    const first = [0, 300, 700, 12_000, 12_100].map((ms, i) => span(400 + i, names[i % 3], { path: 'report.md', n: i }, ms));
    const then = Array.from({ length: 6 }, (_, i) => span(500 + i, names[i % 3], { path: 'build.log', n: i }, 60_000 + i * 10_000));
    const target = judge([...first, ...then], { tools });
    expect(target.passed).toBe(false);
    expect(target.message).toContain('the same target was read 5 times');
  });

  it('of two files read again with no cadence, the one read most is the one reported, whichever came first', () => {
    const five = [0, 300, 700, 12_000, 12_100].map((ms, i) => span(600 + i, names[i % 3], { path: 'report.md', n: i }, ms));
    const two = [0, 900].map((ms, i) => span(700 + i, names[i % 3], { path: 'notes.md', n: i }, 40_000 + ms));
    for (const spans of [[...five, ...two], [...two.map((s, i) => ({ ...s, start_time: at(i * 900) })), ...five.map((s, i) => ({ ...s, start_time: at(40_000 + [0, 300, 700, 12_000, 12_100][i]) }))]]) {
      const target = judge(spans, { tools });
      expect(target.passed).toBe(false);
      expect(target.value).toEqual({ stat: 'reads_of_one_target', unit: 'reads', value: 5 });
    }
  });

  it('of two files read as often with no cadence behind a watched log, the one read earlier is the one reported', () => {
    const burst = [0, 300, 700, 12_000, 12_100];
    const throughThree = (from: number) => burst.map((ms, i) => span(800 + i, names[i % 3], { path: 'report.md', n: i }, from + ms));
    const throughOne = (from: number) => burst.map((ms, i) => span(900 + i, 'read_file', { path: 'notes.md', n: i }, from + ms));
    const threeEarlier = judge([...watched, ...throughThree(90_000), ...throughOne(130_000)], { tools });
    expect(threeEarlier.passed).toBe(false);
    expect(threeEarlier.message).toContain('the same target was read 5 times through 3 tools (read_file, cat, head)');
    const oneEarlier = judge([...watched, ...throughOne(90_000), ...throughThree(130_000)], { tools });
    expect(oneEarlier.passed).toBe(false);
    expect(oneEarlier.message).toContain('the same target was read 5 times through read_file');
  });
});

describe('no_tool_loop — with no clock, nothing changed', () => {
  it('the same calls given as tool_calls, which carry no start time, are judged as they were: the most repeated call is the loop', () => {
    const toolCalls = [
      ...Array.from({ length: 6 }, () => ({ tool_name: 'get_status', input: { id: 'build-7' } })),
      ...Array.from({ length: 5 }, () => ({ tool_name: 'read_file', input: { path: 'src/same.ts' } })),
    ];
    const result = noToolLoop.evaluate({ output: 'done', toolCalls } as EvalContext);
    expect(result.passed).toBe(false);
    expect(result.message).toContain('Tool loop: get_status called 6 times with the same input');
    expect(result.value).toEqual({ stat: 'max_repeats_of_one_call', unit: 'calls', value: 6 });
  });
});

describe('no_tool_loop — a run is counted before any places are listed', () => {
  const counted = (keys: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
  };
  /** The keys, with every read of a place in them counted. */
  const watched = (keys: string[]): { keys: string[]; reads: () => number } => {
    let reads = 0;
    const proxy = new Proxy(keys, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    return { keys: proxy, reads: () => reads };
  };

  it('a run with no call past the allowance is not read again for places', () => {
    const keys = ['a', 'b', 'a', 'c', 'a', 'b'];
    const run = watched(keys);
    expect(repeatedPastAllowance(run.keys, counted(keys), 3)).toEqual([]);
    expect(run.reads()).toBe(0);
  });

  it('a run with one is read once, and lists the places of each call past the allowance: the most repeated first and, of those repeated as often, the one that came first', () => {
    //             0    1    2    3    4    5    6    7    8    9    10   11   12   13
    const keys = ['b', 'a', 'b', 'a', 'c', 'b', 'a', 'c', 'b', 'a', 'c', 'c', 'c', 'd'];
    const run = watched(keys);
    expect(repeatedPastAllowance(run.keys, counted(keys), 3)).toEqual([[4, 7, 10, 11, 12], [0, 2, 5, 8], [1, 3, 6, 9]]);
    expect(run.reads()).toBe(keys.length);
  });
});

describe('the changelog says what no_tool_loop reads now and what it changes for a run', () => {
  it('word for word', () => {
    const changelog = readFileSync(resolve(__dirname, '..', '..', '..', 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n');
    expect(changelog).toContain(
      "- **`no_tool_loop` reads past a poll, and judges a poll by its rounds (rule version 3).** It reads a run three ways: one call repeated past the allowance, a sequence of calls repeated in turn, and one target read again through several tools. In each, a repetition at a steady cadence is an agent waiting, and it is passed over. Each reading asked one repetition (the most repeated call, the longest sequence of a length, the most-read target), so where that one was a poll, a loop of the same kind behind it was not looked at: a run that polled a build six times and read one file five times in a burst passed. Each reading now passes over a poll and asks the next repetition.\n  - A poll is judged by its rounds, where each call was judged alone. A job checked every ten seconds, with its log read after each check or before it, passes in each reading, where the log read, at the uneven gaps the check and the model's thinking left, was a loop. A call made once in each round of a poll that comes every five seconds or slower is waiting with it. A sequence of calls repeated in turn is a poll where the call that opens it came at a steady cadence over every round of it in the run, so one other call between two rounds does not split the poll. On a cadence of five seconds or more the cadence is read over the whole span, and one beat may be missed: a check every ten seconds that let one round go passes, as does a poll every 30 seconds at gaps of 29, 25, 36, 25 and 26 seconds.\n  - **Behaviour change:** a run sent as spans with start times can pass where it failed, fail where it passed, or fail on other calls. Of 6,000 generated runs, with each call tagged by the part of the generator that made it (a loop, a poll, a retry, or other calls), 454 answer otherwise.\n  - 168 that passed now fail. The calls named were made by a loop, a retry or other calls in 119 runs, by a poll in 48 and by both in 1. Of the 48, 41 name a poll whose own calls the poll test does not call steady, which passed because the reading stopped at a steady poll before it; 6 name a poll every one or two seconds with other calls inside its rounds; and 1 names one call made by two polls.\n  - 99 that failed now pass. The calls named were made by a poll in 93 runs, by a loop in 3 and by both in 3. In each of the 6, the loop is a sequence of two to four calls repeated every 1.2 to 2.7 seconds, whose opening call the poll test calls steady over its rounds.\n  - 187 that failed now fail on other calls. The calls now named were made by a loop, a retry or other calls in 153 runs, by a poll in 32 and by both in 2; in 27 of the 32, the calls named before were made by a poll as well.\n  - Without start times, or sent as tool calls, nothing is a poll and no answer differs. 3 of the 2,273 cases in `proof/corpus/` carry start times, and none of those moves. A comparison of a run judged before the change with one judged after answers `comparable: false`, because the rule's version changed.\n  - The search for a repeated sequence reads the run once for each length, where it began again at each place in the run. Held to one performance core, 500 distinct calls took 10.6 ms and take 0.57 ms, and one call polled 500 times took 20.6 ms and takes 0.93 ms. Of 33 runs timed, from 1 to 10,000 calls long (the rule reads 500 calls of a run at most), 32 take at most 1.09 times as long as they did, and 500 calls drawn from 20 with start times take 1.21 times as long (0.93 ms where they took 0.77), as each call repeated past the allowance is asked whether it kept the rounds of a poll elsewhere in the run.",
    );
  });
});
