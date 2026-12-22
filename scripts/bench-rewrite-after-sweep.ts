/*
 * What the rewrite after a retention sweep costs, and what waits for it (#758).
 *
 *   npx tsx scripts/bench-rewrite-after-sweep.ts                    # 5k, 20k and 50k traces
 *   npx tsx scripts/bench-rewrite-after-sweep.ts --sizes 10000      # one size
 *   npx tsx scripts/bench-rewrite-after-sweep.ts --spans            # each trace also an OTLP agent loop
 *   IRIS_SQLITE_DRIVER=node npx tsx scripts/bench-rewrite-after-sweep.ts
 *
 * Builds a file-backed store per size with traces shaped like agent
 * traffic (a question, a longer answer, two tool calls, metadata), the
 * oldest 3% past a 30-day window. Sweeps them as the timer does, then
 * rewrites the file (SqliteAdapter.rewriteFile) RUNS times and reports, for
 * each size: the file's size, how long a rewrite took, the longest the
 * event loop was held meanwhile, and how long each kind of write that
 * arrived 20 ms into a rewrite waited for its answer:
 *
 *   - log_trace (insertTrace) and an ingest batch of 100 traces on the
 *     store's own connection, which wait for the rewrite off the event loop;
 *   - a write on another connection, as another process (an
 *     `iris-eval ingest`) makes, which waits in SQLite's busy handler, at
 *     most the busy timeout (BUSY_TIMEOUT_MS, 5 s), and fails after it;
 *   - the judge's spend ledger on the store's own connection, which answers
 *     synchronously and so waits in the busy handler too, on the event loop.
 *
 * Prints the machine it ran on, because a number without its machine is
 * not a measurement.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { SqliteAdapter, BUSY_TIMEOUT_MS } from '../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../src/types/tenant.js';
import type { Trace } from '../src/types/trace.js';

const args = process.argv.slice(2);
const sizeArg = args.indexOf('--sizes');
const SIZES = sizeArg >= 0 ? args[sizeArg + 1].split(',').map(Number) : [5_000, 20_000, 50_000];
const SPANS = args.includes('--spans');
const RUNS = 3;
/** When the writes start, after the rewrite does. */
const WRITE_AFTER_MS = 20;

let seed = 0x9e3779b9;
const rand = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
};
const VOCAB = Array.from({ length: 20_000 }, (_, i) => `w${i.toString(36)}`);
const filler = (n: number) => Array.from({ length: n }, () => VOCAB[Math.floor(Math.pow(rand(), 3) * VOCAB.length)]).join(' ');
const DAY = 86_400_000;
const NOW = Date.now();

function agentLoop(i: number): NonNullable<Trace['spans']> {
  const history = [{ role: 'user', parts: [{ type: 'text', content: `order ${filler(20)}?` }] }];
  const spans: NonNullable<Trace['spans']> = [];
  for (let call = 0; call < 3; call += 1) {
    const answer = { role: 'assistant', parts: [{ type: 'text', content: filler(40) }] };
    spans.push({
      span_id: `bench-${i}-llm-${call}`,
      trace_id: `bench-${i}`,
      name: 'chat gpt-5',
      kind: 'LLM',
      status_code: 'OK',
      start_time: new Date(NOW - i * 1000).toISOString(),
      attributes: { 'gen_ai.input.messages': JSON.stringify(history), 'gen_ai.output.messages': JSON.stringify([answer]) },
    });
    history.push(answer);
    if (call === 2) break;
    const result = filler(60);
    spans.push({
      span_id: `bench-${i}-tool-${call}`,
      trace_id: `bench-${i}`,
      name: 'execute_tool lookup_order',
      kind: 'TOOL',
      status_code: 'OK',
      start_time: new Date(NOW - i * 1000 + 500).toISOString(),
      attributes: { 'gen_ai.tool.name': 'lookup_order', 'gen_ai.tool.call.result': JSON.stringify({ status: 'ok', body: result }) },
    });
    history.push({ role: 'tool', parts: [{ type: 'text', content: result }] });
  }
  return spans;
}

/** Trace `i` of `size`: the oldest 3% are 40 days old, the rest from the last day. */
function trace(i: number, size: number): Trace {
  const old = i < size * 0.03;
  return {
    trace_id: `bench-${i}`,
    agent_name: `agent-${i % 7}`,
    input: `order ${filler(20)}?`,
    output: `${filler(45)} refund ${filler(45)}.`,
    tool_calls: [
      { tool_name: 'lookup_order', input: { order_id: `A-${i}` }, output: { status: i % 3 ? 'shipped' : 'escalated', note: filler(8) } },
      { tool_name: 'send_email', input: { to: `user${i}@example.com`, body: filler(15) } },
    ],
    metadata: { region: ['eu-west', 'us-east', 'ap-south'][i % 3] },
    timestamp: new Date(old ? NOW - 40 * DAY - i * 1000 : NOW - ((i * 997) % DAY)).toISOString(),
    ...(SPANS ? { spans: agentLoop(i) } : {}),
  };
}

/** A connection of its own on a thread of its own, as another process has: each message makes one write and answers how long it waited. */
function otherConnection(path: string): { write: () => Promise<{ ms: number; error?: string }>; close: () => Promise<number> } {
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const Database = require('better-sqlite3');
     const db = new Database(workerData.path, { timeout: workerData.busyMs });
     parentPort.on('message', (m) => {
       if (m === 'close') { db.close(); parentPort.close(); return; }
       const t = performance.now();
       try {
         db.prepare("INSERT OR IGNORE INTO relevance_judge_spend (tenant_id, day) VALUES ('bench-other', ?)").run(String(m));
         parentPort.postMessage({ ms: performance.now() - t });
       } catch (err) {
         parentPort.postMessage({ ms: performance.now() - t, error: String(err && err.message) });
       }
     });`,
    { eval: true, workerData: { path, busyMs: BUSY_TIMEOUT_MS } },
  );
  let n = 0;
  return {
    write: () =>
      new Promise((resolve) => {
        worker.once('message', resolve);
        worker.postMessage(n++);
      }),
    close: () => {
      worker.postMessage('close');
      return new Promise((resolve) => worker.once('exit', resolve));
    },
  };
}

const mb = (b: number) => (b / 2 ** 20).toFixed(1);
const ms = (x: number) => x.toFixed(0);

console.log(`# rewrite after a sweep: ${platform()} ${release()}, ${cpus()[0]?.model ?? 'unknown cpu'} x${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(0)} GB, Node ${process.version}, driver ${process.env.IRIS_SQLITE_DRIVER ?? 'native'}${SPANS ? ', agent-loop spans' : ''}`);
console.log('| traces | iris.db before / after | rewrite, alone (VACUUM part) | event loop held during it, longest | rewrite with writes arriving | log_trace waited | ingest of 100 waited | other connection waited | judge ledger waited (event loop) |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const size of SIZES) {
  const dir = mkdtempSync(join(tmpdir(), 'iris-bench-rewrite-'));
  const path = join(dir, 'iris.db');
  const store = new SqliteAdapter(path, { log: () => undefined });
  await store.initialize();
  seed = 0x9e3779b9;
  for (let i = 0; i < size; i += 1000) await store.insertTraces(LOCAL_TENANT, Array.from({ length: Math.min(1000, size - i) }, (_, k) => trace(i + k, size)));
  await store.whenSearchIndexReady();
  await store.whenIdle();
  await store.checkpoint();
  const swept = await store.deleteTracesOlderThan(LOCAL_TENANT, 30);
  await store.checkpoint();
  const other = otherConnection(path);
  // How long VACUUM itself runs on the worker, of each rewrite.
  const worker = (store as unknown as { checkpointer: { vacuum: () => Promise<void> } }).checkpointer;
  const vacuum = worker.vacuum.bind(worker);
  const vacuumMs: number[] = [];
  worker.vacuum = async () => {
    const t = performance.now();
    await vacuum();
    vacuumMs.push(performance.now() - t);
  };
  // Alone: the rewrite's own time, and the event loop while nothing else runs.
  const alone: number[] = [];
  let before = 0;
  let after = 0;
  let held = 0;
  for (let r = 0; r < RUNS; r += 1) {
    const loop = monitorEventLoopDelay({ resolution: 5 });
    loop.enable();
    const done = await store.rewriteFile(Number.POSITIVE_INFINITY);
    loop.disable();
    held = Math.max(held, loop.max / 1e6);
    if (!done.rewritten) throw new Error(`not rewritten: ${done.reason}`);
    alone.push(done.ms);
    before = r === 0 ? done.bytesBefore : before;
    after = done.bytesAfter;
  }
  const aloneVacuum = vacuumMs.splice(0);
  const runs: number[] = [];
  const waits = { log: [] as number[], ingest: [] as number[], other: [] as string[], ledger: [] as number[] };
  for (let r = 0; r < RUNS; r += 1) {
    const rewrite = store.rewriteFile(Number.POSITIVE_INFINITY);
    await new Promise((resolve) => setTimeout(resolve, WRITE_AFTER_MS));
    const t = performance.now();
    const writes = [
      store.insertTrace(LOCAL_TENANT, { ...trace(size + r * 1000, size), timestamp: new Date().toISOString() }).then(() => waits.log.push(performance.now() - t)),
      store.insertTraces(LOCAL_TENANT, Array.from({ length: 100 }, (_, k) => ({ ...trace(size + r * 1000 + 1 + k, size), timestamp: new Date().toISOString() }))).then(() => waits.ingest.push(performance.now() - t)),
      other.write().then((w) => waits.other.push(w.error ? `${ms(w.ms)} (${w.error})` : ms(w.ms))),
    ];
    const done = await rewrite;
    await Promise.all(writes);
    if (!done.rewritten) throw new Error(`not rewritten: ${done.reason}`);
    runs.push(done.ms);
  }
  // The ledger answers synchronously, so it is measured in a run of its own: it holds the event loop while it waits.
  const rewrite = store.rewriteFile(Number.POSITIVE_INFINITY);
  await new Promise((resolve) => setTimeout(resolve, WRITE_AFTER_MS));
  const t = performance.now();
  store.judgeSpendLedger().reserve(LOCAL_TENANT, '2026-01-01', 1, 1_000_000);
  waits.ledger.push(performance.now() - t);
  await rewrite;
  await other.close();
  await store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  console.log(
    `| ${size.toLocaleString('en-US')} (${swept.toLocaleString('en-US')} swept) | ${mb(before)} / ${mb(after)} MB | ${alone.map(ms).join(', ')} ms (${aloneVacuum.map(ms).join(', ')}) | ${ms(held)} ms | ${runs.map(ms).join(', ')} ms | ${waits.log.map(ms).join(', ')} ms | ${waits.ingest.map(ms).join(', ')} ms | ${waits.other.join(', ')} ms | ${waits.ledger.map(ms).join(', ')} ms |`,
  );
}
