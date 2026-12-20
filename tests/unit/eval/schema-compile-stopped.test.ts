/*
 * What follows when a schema's compile is stopped, or the run has no time
 * left to begin one. The clock is this file's, so neither waits on how fast
 * a machine compiles; that the deadline stops the work is held in
 * schema-time.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `stop` says which pieces of work, by their place, the clock stops; each
 * stopped one takes the whole of its time, on a clock of its own (`now`)
 * where a test sets one going. `inCheck` stops a compile in the middle of the
 * shared instance's check, and `making` is what that instance takes to make.
 */
const clock = vi.hoisted(() => ({ stop: (_nth: number): boolean => false, noTime: false, asked: [] as number[], instances: 0, now: undefined as number | undefined, inCheck: false, making: 0 }));
const realNow = performance.now.bind(performance);
vi.spyOn(performance, 'now').mockImplementation(() => clock.now ?? realNow());

vi.mock('../../../src/eval/deadline.js', async (original) => {
  const real = await original<typeof import('../../../src/eval/deadline.js')>();
  return {
    finishesWithin: (ms: number, work: () => void): boolean => {
      clock.asked.push(ms);
      if (clock.stop(clock.asked.length)) {
        if (clock.now !== undefined) clock.now += ms;
        return false;
      }
      try {
        return real.finishesWithin(ms, work);
      } catch (error) {
        if (error === 'stopped here') return false;
        throw error;
      }
    },
    TimeAllowance: class extends real.TimeAllowance {
      override get leftMs(): number {
        return clock.noTime ? 0 : super.leftMs;
      }
    },
  };
});

vi.mock('ajv', async (original) => {
  const real = await original<typeof import('ajv')>();
  class Counted extends real.Ajv {
    constructor(...options: ConstructorParameters<typeof real.Ajv>) {
      super(...options);
      clock.instances += 1;
    }

    override validateSchema(...asked: Parameters<InstanceType<typeof real.Ajv>['validateSchema']>): ReturnType<InstanceType<typeof real.Ajv>['validateSchema']> {
      if (Object.keys(asked[0] as object).length === 0 && clock.now !== undefined) clock.now += clock.making;
      if (Object.keys(asked[0] as object).length > 0 && clock.inCheck) throw 'stopped here';
      return super.validateSchema(...asked);
    }
  }
  return { ...real, default: Counted, Ajv: Counted };
});

const { TimeAllowance } = await import('../../../src/eval/deadline.js');
const { CALLS_BUDGET_MS, CATALOGUE_COMPILE_BUDGET_MS, compileToolSchema, compileToolSchemas, resetSchemaCache, RUN_CHECKING_BUDGET_MS, SCHEMA_COMPILE_BUDGET_MS } = await import('../../../src/eval/schema-validator.js');
const { validToolArguments } = await import('../../../src/eval/rules/completeness.js');
const { createCustomRule } = await import('../../../src/eval/rules/custom.js');

const schemaOf = (name: string): Record<string, unknown> => ({ type: 'object', required: [name], properties: { [name]: { type: 'string' } } });

beforeEach(() => {
  resetSchemaCache();
  Object.assign(clock, { stop: () => false, noTime: false, asked: [], instances: 0, now: undefined, inCheck: false, making: 0 });
});

const refused = { ok: false, reason: `the inputSchema did not compile within ${SCHEMA_COMPILE_BUDGET_MS}ms` };
const noAnswer = { ok: false, outOfTime: true };
/** The turn a compile was given, less what reading the schema took of it. */
const about = (ms: number): { asymmetricMatch: (asked: number) => boolean } => ({ asymmetricMatch: (asked) => asked <= ms && asked > ms * 0.85 });

describe('a compile that is stopped', () => {
  it('at the schema’s own ceiling, is an answer about the schema: kept, and not asked again', () => {
    clock.stop = () => true;
    expect(compileToolSchema(schemaOf('a'))).toEqual(refused);
    expect(clock.asked).toEqual([about(SCHEMA_COMPILE_BUDGET_MS)]);
    expect(compileToolSchema(schemaOf('a'))).toEqual(refused);
    expect(clock.asked).toHaveLength(1);
  });

  it('earlier, because the run had less time left, says nothing of the schema: the next run gives it twice as long', () => {
    clock.stop = () => true;
    // The clock stops it and no time goes by, so it has every turn half the ceiling has in it.
    expect(compileToolSchema(schemaOf('b'), new TimeAllowance(SCHEMA_COMPILE_BUDGET_MS / 10))).toMatchObject(noAnswer);
    clock.asked = [];
    const [long, longer] = [schemaOf('b'), schemaOf('a_longer_name')];
    clock.stop = () => false;
    expect(compileToolSchemas([longer, long], new TimeAllowance(SCHEMA_COMPILE_BUDGET_MS / 4)).map((answer) => answer.ok)).toEqual([true, true]);
    // Of 250 ms between two, half each; twice the 100 it had is more.
    expect(clock.asked[0]).toEqual(about(SCHEMA_COMPILE_BUDGET_MS / 5));
  });

  it('the shortest schemas are compiled first, whatever the order they came in, and the longest has the time they leave', () => {
    const named = ['a_name_of_some_length', 'ab', 'abcd'];
    clock.stop = (nth) => nth >= 3;
    const answers = compileToolSchemas(named.map(schemaOf), new TimeAllowance(SCHEMA_COMPILE_BUDGET_MS));
    expect(answers.map((answer) => answer.ok)).toEqual([false, true, true]);
    expect(clock.asked.slice(0, 3)).toEqual([about(SCHEMA_COMPILE_BUDGET_MS / 3), about(SCHEMA_COMPILE_BUDGET_MS / 2), about(SCHEMA_COMPILE_BUDGET_MS)]);
  });

  it('a turn is long enough for an ordinary schema, however many there are: one compiled is worth more than all of them begun', () => {
    clock.now = 0;
    clock.stop = () => true;
    const many = Array.from({ length: 40 }, (_, n) => schemaOf(`name_${n}`));
    compileToolSchemas(many, new TimeAllowance(1_000));
    // An equal share would be 25 ms each, and where every schema needs 30, none would be compiled.
    expect(clock.asked.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 100));
    expect(clock.asked).toHaveLength(10);
  });

  it('a schema is made into the shared instance’s own check only once, and the instance goes only if it was stopped itself', () => {
    expect(compileToolSchema(schemaOf('c')).ok).toBe(true);
    const before = clock.instances;
    // Stopped before it began, the shared instance was in no check.
    clock.stop = () => true;
    compileToolSchema(schemaOf('d'));
    clock.stop = () => false;
    expect(compileToolSchema(schemaOf('e')).ok).toBe(true);
    expect(clock.instances - before).toBe(1);
  });

  it('stopped in the middle of the shared instance’s check, that instance is not used again', () => {
    expect(compileToolSchema(schemaOf('g')).ok).toBe(true);
    clock.inCheck = true;
    expect(compileToolSchema(schemaOf('h'))).toMatchObject({ ok: false });
    clock.inCheck = false;
    const before = clock.instances;
    expect(compileToolSchema(schemaOf('i')).ok).toBe(true);
    // The one the schema is compiled on, and a new one to check it on.
    expect(clock.instances - before).toBe(2);
  });

  it('making the shared instance is the run’s time, and no part of the turn of the schema that happens to come first', () => {
    clock.now = 0;
    clock.making = 60;
    const time = new TimeAllowance(200);
    expect(compileToolSchema(schemaOf('j'), time).ok).toBe(true);
    expect(clock.asked).toEqual([200]);
    expect(time.leftMs).toBe(140);
  });
});

describe('what the calls may take of the evaluation’s time', () => {
  const run = (tools: unknown[], calls: string[], schemaTime: InstanceType<typeof TimeAllowance>) =>
    validToolArguments.evaluate({ output: 'done', tools, toolCalls: calls.map((tool_name) => ({ tool_name, input: { q: 'x' }, output: 'ok' })), schemaTime } as never);
  const tools = ['q', 'qq', 'qqq'].map((name) => ({ name, inputSchema: schemaOf(name) }));

  it('compiling what they need has a part of it, and what is left is there for the checks', () => {
    clock.now = 0;
    clock.stop = () => true;
    const whole = new TimeAllowance(RUN_CHECKING_BUDGET_MS);
    run(tools, ['q', 'qq', 'qqq'], whole);
    expect(whole.leftMs).toBe(RUN_CHECKING_BUDGET_MS - CATALOGUE_COMPILE_BUDGET_MS);
  });

  it('with the checks they have a larger part, and the rest is there for the deployment’s own rules', () => {
    compileToolSchemas(tools.map((tool) => tool.inputSchema), new TimeAllowance(RUN_CHECKING_BUDGET_MS));
    clock.now = 0;
    clock.stop = () => true;
    const whole = new TimeAllowance(RUN_CHECKING_BUDGET_MS);
    run(tools, Array.from({ length: 40 }, () => 'q'), whole);
    expect(whole.leftMs).toBeGreaterThanOrEqual(RUN_CHECKING_BUDGET_MS - CALLS_BUDGET_MS);
    expect(whole.leftMs).toBeLessThan(RUN_CHECKING_BUDGET_MS - CALLS_BUDGET_MS + 2);
  });

  it('a json_schema rule with no time left compiles nothing', () => {
    const rule = createCustomRule({ name: 'shape', type: 'json_schema', config: { schema: schemaOf('z') } });
    expect(rule.evaluate({ output: '{}', schemaTime: new TimeAllowance(0) } as never)).toMatchObject({ skipped: true, skipClass: 'defeated' });
    expect(clock.asked).toEqual([]);
  });
});

it('a run whose time is spent before its schemas are compiled could not be checked, and no definition is at fault', () => {
  clock.noTime = true;
  const result = validToolArguments.evaluate({
    output: 'done',
    tools: [{ name: 'find', inputSchema: schemaOf('q') }],
    toolCalls: [{ tool_name: 'find', input: { q: 'x' }, output: 'ok' }],
  } as never);
  expect(result).toMatchObject({ skipped: true, skipClass: 'defeated', configInvalid: false });
  expect(result.skipReason).toBe(`no call could be checked: find (the time one evaluation may spend on schemas was spent)`);
});
