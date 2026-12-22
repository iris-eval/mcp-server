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
      "- **`no_tool_loop` reads past a poll, and judges a poll by its rounds (rule version 3).** It reads a run three ways: one call repeated past the allowance, a sequence of calls repeated in turn, and one target read again through several tools. In each, a repetition at a steady cadence is an agent waiting, and it is passed over. Each reading asked one repetition (the most repeated call, the longest sequence of a length, the most-read target), so where that one was a poll, a loop of the same kind behind it was not looked at: a run that polled a build six times and read one file five times in a burst passed. Each reading now passes over a poll and asks the next repetition.\n  - Each repetition is asked whether it came at a steady cadence by the test of 0.24.0: every gap within 35% of the median gap, and that a second or more. One that did not can still be waiting in the rounds of a poll, where 0.24.0 judged each call alone: a job checked every ten seconds, with its log read after each check or before it, passes in each reading, where the log read, at the uneven gaps the check and the model's thinking left, was a loop.\n  - What a poll's rounds excuse is when a call was made, whatever the call does. A call made once a round of a poll of another call every five seconds or slower, in rounds that come in a row with one missed at most, is waiting with it, as is a call made once in each round of a sequence of calls whose opening call came at a steady cadence over every round of it in the run; one other call between two rounds does not split such a poll. So an email sent once a round of a build poll passes. Where the catalogue lists a tool, the call and the poll must be marked read-only (`readOnlyHint`) to be excused, and a call that failed and was made again is a retry, not a wait.\n  - Where the poll is one of the calls repeated in turn with the call it would excuse, the poll must be steady by its own calls, and one gap of each round, at its median over the rounds, must be at least twice as long as the rest of the round. An edit made 7, 3, 8, 2, 7 and 3 seconds before each of six test runs ten seconds apart fails; the same edit made under three seconds before each passes, as by timing alone it is a log read before a check.\n  - A poll other calls wait with is read over its whole span, and one beat may be missed: a deploy checked every ten seconds that let one round go passes beside a build polled every ten seconds. A call's own calls are judged by the test of 0.24.0, so the same deploy checks with no build beside them fail, as they did.\n  - **Behaviour change:** a run sent as spans with start times can pass where it failed, fail where it passed, or fail on other calls. Of 6,000 generated runs, with each call tagged by the part of the generator that made it (a loop, a poll, a retry, or other calls), 341 answer otherwise.\n  - 178 that passed now fail. The calls named were made by a loop, a retry or other calls in 118 runs, by a poll in 58 and by both in 2. Each of the 58 names calls that the test of 0.24.0 fails when they are the whole run, given the run's catalogue and settings, and that passed because the reading stopped at a steady poll before them: 56 were made by polls whose beats the generator moved by up to 45%, and 2 by polls every second whose gaps fell under a second or spread past 35%.\n  - 8 that failed now pass: 7 name a poll, and 1 a loop of two calls every 1.3 seconds whose opening call the test of 0.24.0 calls steady over all six of its rounds, where 0.24.0 read the five in a row.\n  - 155 that failed now fail on other calls: the calls now named were made by a loop, a retry or other calls in 126 runs, by a poll in 28 and by both in 1; in 24 of the 28, the calls named before were made by a poll as well.\n  - A second set of 3,000 generated runs adds parts paced by the model's own turns, each turn 2 to 12 seconds: one call repeated, two or three calls repeated in turn, one call so paced beside a build polled every ten seconds, and polls of one to three read-only calls a round, a turn apart. 70% of these runs send a catalogue that marks each tool read-only or not. 577 answer otherwise: 336 that passed fail (the calls named made by a loop, a retry or other calls in 304, by a poll in 31, each failed by the test of 0.24.0 alone, and by both in 1), 10 that failed pass (6 a poll, 3 a loop and 1 both), and 231 fail on other calls.\n  - Without start times, or sent as tool calls, nothing is a poll and no answer differs. 3 of the 2,273 cases in `proof/corpus/` carry start times, and none of those moves. A comparison of a run judged before the change with one judged after answers `comparable: false`, because the rule's version changed.\n  - The search for a repeated sequence reads the run once for each length, where it began again at each place in the run. Held to one performance core, 500 distinct calls took 11.4 ms and take 0.58 ms, and one call polled 500 times took 23.2 ms and takes 0.99 ms. Of 33 runs timed, from 1 to 10,000 calls long (the rule reads 500 calls of a run at most), 32 take at most 1.04 times as long as they did, and 500 calls drawn from 20 with start times take 1.22 times as long (1.02 ms where they took 0.83), as each call repeated past the allowance is asked whether it kept the rounds of a poll elsewhere in the run.",
    );
  });
});
