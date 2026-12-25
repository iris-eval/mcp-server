/**
 * Iris HTTP Transport: TypeScript Client Example
 *
 * Runs the full workflow over MCP's Streamable HTTP transport with the MCP TypeScript SDK:
 *   1. Start Iris in HTTP mode (or use one you started)
 *   2. Open an MCP session: the SDK sends initialize, then repeats the session id on every request
 *   3. Log a trace, evaluate it and query traces with MCP tool calls
 *   4. Query traces and the summary through the Dashboard REST API
 *   5. End the session, and stop the Iris this script started with every process it launched
 *
 * Prerequisites, in a folder of its own with this file saved in it as client.ts:
 *   npm install @iris-eval/mcp-server @modelcontextprotocol/sdk@1 tsx
 *
 * Option A: this script starts Iris, and stops it when it ends (Ctrl+C included):
 *   npx tsx client.ts
 * The Iris it starts keeps its data in ./iris-walkthrough, in the directory you run it from,
 * so the walkthrough's traces stay out of your own Iris dashboard and your own database is
 * left untouched. Delete that folder when you are done. If something already answers on
 * either port, an Iris of your own perhaps, the script stops before it starts anything:
 * the walkthrough's requests would reach that server instead.
 *
 * Option B: start Iris yourself, then run the client. Make the key once,
 * in a file, and start Iris with it in one terminal:
 *   openssl rand -hex 32 > iris-example.key
 *   IRIS_HOME=./iris-walkthrough IRIS_DB_PATH=./iris-walkthrough/iris.db IRIS_API_KEY_FILE=iris-example.key npx @iris-eval/mcp-server --transport http --port 3000 --dashboard
 * Then, from a second terminal in the same directory (the client reads the
 * key from iris-example.key, or from the file IRIS_API_KEY_FILE names):
 *   IRIS_ALREADY_RUNNING=1 npx tsx client.ts
 *
 * IRIS_PORT and IRIS_DASHBOARD_PORT choose the two ports (3000 and 6920 when unset).
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function port(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    console.error(`${name} must be a port number from 1 to 65535, not ${process.env[name]}.`);
    process.exit(1);
  }
  return value;
}

const MCP_PORT = port('IRIS_PORT', 3000);
const DASHBOARD_PORT = port('IRIS_DASHBOARD_PORT', 6920);
const KEY_FILE = process.env.IRIS_API_KEY_FILE ?? 'iris-example.key';
/** The home of the Iris this script starts: a folder of its own, beside where the script runs, never yours. */
const WALKTHROUGH_HOME = resolve('iris-walkthrough');

/** The key Iris was started with, from its key file; or, when this script starts Iris, a random one. */
function apiKey(): string {
  if (!process.env.IRIS_ALREADY_RUNNING) return randomBytes(32).toString('hex');
  try {
    return readFileSync(KEY_FILE, 'utf8').trim();
  } catch {
    console.error(`Cannot read ${KEY_FILE}. Start Iris with IRIS_API_KEY_FILE=${KEY_FILE} (see the top of this file) and run this client in the same directory.`);
    process.exit(1);
  }
}

const API_KEY = apiKey();

const MCP_URL = `http://127.0.0.1:${MCP_PORT}`;
const DASHBOARD_URL = `http://127.0.0.1:${DASHBOARD_PORT}`;
const AUTH_HEADER = { Authorization: `Bearer ${API_KEY}` };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Call one Iris tool in the open session and return its result. The SDK sends the
 * session id and reads the event-stream answer; Iris puts the result in structuredContent.
 */
async function callTool<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    const content = result.content as Array<{ type: string; text?: string }>;
    throw new Error(`${name} failed: ${content.find((c) => c.type === 'text')?.text ?? JSON.stringify(content)}`);
  }
  return result.structuredContent as T;
}

/** Make a GET request to the Dashboard REST API. */
async function dashboardGet(
  path: string,
  params?: Record<string, string>,
): Promise<unknown> {
  const url = new URL(`/api/v1${path}`, DASHBOARD_URL);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
  }

  const res = await fetch(url.toString(), { headers: AUTH_HEADER });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Dashboard request failed (${res.status}): ${text}`);
  }

  return res.json();
}

/** Wait for a URL to answer 200; stop at once if the Iris this script started has exited. */
async function waitForServer(url: string, iris?: ChildProcess, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) {
    if (iris && iris.exitCode !== null) throw new Error(`Iris exited (code ${iris.exitCode}) before ${url} answered`);
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Server not ready yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Server at ${url} did not become ready`);
}

/** Whether something already accepts connections on 127.0.0.1 at this port. */
function answers(port: number): Promise<boolean> {
  return new Promise((resolveAnswer) => {
    const socket = connect({ host: '127.0.0.1', port });
    const settle = (answered: boolean) => {
      socket.destroy();
      resolveAnswer(answered);
    };
    socket.setTimeout(1000, () => settle(false));
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
  });
}

/** Stop before starting Iris if either port already answers: the walkthrough's requests would go to that server. */
async function refuseTakenPorts(): Promise<void> {
  const taken: string[] = [];
  for (const [name, p] of [['IRIS_PORT', MCP_PORT], ['IRIS_DASHBOARD_PORT', DASHBOARD_PORT]] as const) {
    if (await answers(p)) taken.push(`${p} (${name})`);
  }
  if (taken.length === 0) return;
  console.error(
    `Something already answers on 127.0.0.1 at port ${taken.join(' and ')}, an Iris of your own perhaps. ` +
      'This walkthrough would send its requests to that server, so it has started nothing. ' +
      'Stop that server, or choose free ports with IRIS_PORT and IRIS_DASHBOARD_PORT.',
  );
  process.exit(1);
}

/** Start Iris with npx, with the key made above and the walkthrough's own home and database in its environment. */
function startIris(): ChildProcess {
  // Iris gets only the key made above and the walkthrough's home and database: a key, home or database it
  // would also read from this shell (IRIS_API_KEY, IRIS_API_KEY_FILE, IRIS_HOME, IRIS_DB_PATH) is left out.
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !['IRIS_API_KEY', 'IRIS_API_KEY_FILE', 'IRIS_HOME', 'IRIS_DB_PATH'].includes(name.toUpperCase())),
  );
  // In the environment, not on the command line, so a process listing never shows the key.
  env.IRIS_API_KEY = API_KEY;
  env.IRIS_HOME = WALKTHROUGH_HOME;
  env.IRIS_DB_PATH = join(WALKTHROUGH_HOME, 'iris.db');
  const args = [
    '@iris-eval/mcp-server',
    '--transport', 'http',
    '--port', String(MCP_PORT),
    '--dashboard',
    '--dashboard-port', String(DASHBOARD_PORT),
  ];
  const options = { env, stdio: ['ignore', 'ignore', 'pipe'] as ('ignore' | 'pipe')[], windowsHide: true };
  return process.platform === 'win32'
    // On Windows npx is npx.cmd, which only a shell runs.
    ? spawn(`npx ${args.join(' ')}`, { ...options, shell: true })
    // Elsewhere it gets a process group of its own, so stopIris reaches every process in it.
    : spawn('npx', args, { ...options, detached: true });
}

/** Stop the Iris this script started and every process it launched: the shell, npx and Iris itself. */
async function stopIris(iris: ChildProcess): Promise<void> {
  const pid = iris.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    // /T stops the whole tree under the shell spawn() started; /F because a console process ignores a polite close.
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      return false; // no process is left in the group
    }
  };
  if (!signalGroup('SIGTERM')) return;
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!signalGroup(0)) return;
  }
  signalGroup('SIGKILL');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let iris: ChildProcess | undefined;

  // Start Iris if not already running
  if (!process.env.IRIS_ALREADY_RUNNING) {
    await refuseTakenPorts();
    console.log(`Starting Iris in HTTP mode, with its home in ${WALKTHROUGH_HOME}...`);
    const started = startIris();
    iris = started;
    // Iris logs to stderr: read it as it comes, so the pipe never fills, and keep the last lines to show if it stops.
    const irisLog: string[] = [];
    started.stderr?.on('data', (chunk: Buffer) => {
      irisLog.push(...chunk.toString().split(/\r?\n/).filter(Boolean));
      irisLog.splice(0, Math.max(0, irisLog.length - 20));
    });
    // Ctrl+C runs this, and so does SIGTERM (which Windows never sends): it stops the Iris this script started.
    // A client killed outright runs nothing (kill -9; on Windows taskkill /F, End task or Stop-Process), and the
    // Iris it started keeps running: the README's Example Files section shows how to stop it by its port.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        void stopIris(started);
        process.exit(130);
      });
    }

    console.log('Waiting for servers to start...');
    try {
      await waitForServer(`${MCP_URL}/health`, started);
      await waitForServer(`${DASHBOARD_URL}/api/v1/health`, started);
    } catch (err) {
      await stopIris(started);
      console.error(`${(err as Error).message}. Iris said:\n${irisLog.join('\n')}`);
      process.exit(1);
    }
    console.log('Servers ready.\n');
  }

  // Every request carries the key; the transport adds the session id once initialize has answered.
  const transport = new StreamableHTTPClientTransport(new URL(`${MCP_URL}/mcp`), {
    requestInit: { headers: AUTH_HEADER },
  });
  const client = new Client({ name: 'iris-http-example', version: '1.0.0' });

  try {
    await client.connect(transport);
    const server = client.getServerVersion();
    console.log(`Session ${transport.sessionId} open with ${server?.name} ${server?.version}\n`);

    // -----------------------------------------------------------------------
    // Step 1: Log a trace
    // -----------------------------------------------------------------------
    console.log('--- Step 1: Log a trace ---');
    const logResult = await callTool<{ trace_id: string; status: string }>(client, 'log_trace', {
      agent_name: 'code-review-agent',
      framework: 'langchain',
      input: 'Review this pull request for security issues',
      output: 'Found 2 potential SQL injection vulnerabilities in auth.ts on lines 42 and 87. The user input is concatenated directly into the query string without parameterization.',
      tool_calls: [
        { tool_name: 'read_file', input: { path: 'src/auth.ts' }, latency_ms: 45 },
        { tool_name: 'search_code', input: { query: 'SQL injection' }, output: { matches: 2 }, latency_ms: 120 },
      ],
      latency_ms: 3200,
      token_usage: { prompt_tokens: 1500, completion_tokens: 800, total_tokens: 2300 },
      cost_usd: 0.0345,
      metadata: { pr_number: 42, repo: 'acme/backend' },
      spans: [
        {
          name: 'llm_call',
          kind: 'LLM',
          status_code: 'OK',
          start_time: new Date(Date.now() - 3200).toISOString(),
          end_time: new Date().toISOString(),
          attributes: { model: 'gpt-4o' },
        },
      ],
    });

    const traceId = logResult.trace_id;
    console.log(`Logged trace: ${traceId} (status: ${logResult.status})\n`);

    // -----------------------------------------------------------------------
    // Step 2: Evaluate the output (completeness)
    // -----------------------------------------------------------------------
    console.log('--- Step 2: Evaluate output (completeness) ---');
    const evalResult = await callTool<{ id: string; score: number; passed: boolean; rule_results: Array<{ ruleName: string; state: string; score: number }> }>(
      client,
      'evaluate_output',
      {
        output: 'Found 2 potential SQL injection vulnerabilities in auth.ts on lines 42 and 87. The user input is concatenated directly into the query string without parameterization.',
        eval_type: 'completeness',
        expected: 'SQL injection found in auth.ts at the query concatenation on line 42',
        input: 'Review the code for security issues',
        trace_id: traceId,
      },
    );

    console.log(`Evaluation: id=${evalResult.id}, score=${evalResult.score}, passed=${evalResult.passed}`);
    for (const rule of evalResult.rule_results) {
      console.log(`  ${rule.ruleName}: ${rule.state}, score ${rule.score}`);
    }
    console.log();

    // -----------------------------------------------------------------------
    // Step 3: Evaluate with custom rules
    // -----------------------------------------------------------------------
    console.log('--- Step 3: Evaluate with custom rules ---');
    const customEval = await callTool<{ score: number; passed: boolean; rule_results: Array<{ ruleName: string; state: string; score: number; message: string }> }>(
      client,
      'evaluate_output',
      {
        output: 'Found 2 potential SQL injection vulnerabilities in auth.ts on lines 42 and 87.',
        eval_type: 'custom',
        custom_rules: [
          { name: 'min_response_length', type: 'min_length', config: { length: 50 }, weight: 1 },
          { name: 'mentions_file', type: 'contains_keywords', config: { keywords: ['auth.ts', 'SQL injection'] }, weight: 2 },
          { name: 'no_apology', type: 'regex_no_match', config: { pattern: "I apologize|I'm sorry", flags: 'i' }, weight: 1 },
        ],
      },
    );

    console.log(`Custom eval: score=${customEval.score}, passed=${customEval.passed}`);
    for (const rule of customEval.rule_results) {
      console.log(`  ${rule.ruleName}: ${rule.state}, score ${rule.score} -- ${rule.message}`);
    }
    console.log();

    // -----------------------------------------------------------------------
    // Step 4: Query traces via MCP
    // -----------------------------------------------------------------------
    console.log('--- Step 4: Query traces via MCP tool ---');
    const queryResult = await callTool<{ traces: Array<{ trace_id: string; agent_name: string; cost_usd: number }>; total: number }>(
      client,
      'get_traces',
      {
        agent_name: 'code-review-agent',
        limit: 5,
        sort_by: 'timestamp',
        sort_order: 'desc',
      },
    );

    console.log(`Found ${queryResult.total} trace(s)`);
    for (const t of queryResult.traces) {
      console.log(`  ${t.trace_id} | ${t.agent_name} | $${t.cost_usd}`);
    }
    console.log();

    // -----------------------------------------------------------------------
    // Step 5: Query the Dashboard REST API
    // -----------------------------------------------------------------------
    console.log('--- Step 5: Query Dashboard REST API ---');

    // 5a. List traces
    const traces = (await dashboardGet('/traces', {
      agent_name: 'code-review-agent',
      limit: '5',
      sort_by: 'cost_usd',
      sort_order: 'desc',
    })) as { traces: Array<{ trace_id: string }>; total: number };
    console.log(`Dashboard traces: ${traces.total} total, showing ${traces.traces.length}`);

    // 5b. Get single trace detail
    const detail = (await dashboardGet(`/traces/${traceId}`)) as {
      trace: { trace_id: string };
      spans: unknown[];
      evals: unknown[];
    };
    console.log(`Trace detail: ${detail.trace.trace_id}, ${detail.spans.length} span(s), ${detail.evals.length} eval(s)`);

    // 5c. Summary metrics
    const summary = (await dashboardGet('/summary', { hours: '24' })) as {
      total_traces: number;
      avg_latency_ms: number;
      total_cost_usd: number;
      eval_pass_rate: number;
    };
    console.log(`Summary: ${summary.total_traces} traces, avg latency ${summary.avg_latency_ms}ms, $${summary.total_cost_usd} total cost, ${(summary.eval_pass_rate * 100).toFixed(1)}% pass rate`);

    // 5d. Evaluations
    const evals = (await dashboardGet('/evaluations', { limit: '5' })) as {
      results: Array<{ id: string; score: number }>;
      total: number;
    };
    console.log(`Evaluations: ${evals.total} total`);

    // 5e. Filter values
    const filters = (await dashboardGet('/filters')) as {
      agent_names: string[];
      frameworks: string[];
    };
    console.log(`Filters: agents=${filters.agent_names.join(', ')}, frameworks=${filters.frameworks.join(', ')}`);

    // End the session on the server (DELETE /mcp), which frees its place there at once.
    await transport.terminateSession();
    console.log('\nSession ended. Done!');
  } finally {
    await client.close();
    if (iris) {
      await stopIris(iris);
      console.log(`Iris kept this walkthrough's data in ${WALKTHROUGH_HOME}: delete that folder when you are done.`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
