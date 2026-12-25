import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { IrisConfig } from './types/index.js';
import type { IStorageAdapter } from './types/query.js';
import type { CustomRuleStore } from './custom-rule-store.js';
import { EvalEngine } from './eval/engine.js';
import { rulesByType } from './eval/rules/index.js';
import { builtInRuleRoster } from './eval/criticality.js';
import { builtInNameKept, isBuiltInRuleName } from './eval/built-in-names.js';
import { LOCAL_TENANT } from './types/tenant.js';
import { registerAllTools } from './tools/index.js';
import { registerAllResources } from './resources/index.js';
import { registerPrompts } from './prompts.js';
import { createCustomRuleStore } from './custom-rule-store.js';
import { buildInstructions } from './instructions.js';
import { buildCapabilities, type Capabilities } from './capabilities.js';
import { judgeState } from './judge-enablement.js';
import { relevanceJudgeFromEnv, relevanceJudgeStartupWarnings, relevanceJudgeState } from './eval/llm-judge/relevance-judge.js';
import { judgeBudgetFromEnv } from './eval/llm-judge/budget.js';
import type { StoreGate } from './storage/ready.js';
import { errorResult, failureResult } from './tools/respond.js';
import { irisError } from './tools/errors.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { toolSwitchOf, TURNED_OFF_RECOVERY, type ToolSwitch } from './tools/tool-switch.js';
import { CAPABILITIES_RESOURCE_URI } from './resources/uris.js';
import { maxInputDepthOf, maxInputElementsOf } from './config/defaults.js';
import { countElements, MAX_EVALUATED_DEPTH, nestingDepth, tooDeepMessage } from './utils/element-count.js';

export interface IrisServer {
  mcpServer: McpServer;
  /**
   * Another MCP server over the same engine, store and rules. One MCP
   * server speaks to one client, so the HTTP transport asks for one per
   * session (transport/http.ts); everything they judge and store is shared.
   */
  newMcpServer: () => McpServer;
  evalEngine: EvalEngine;
  customRuleStore: CustomRuleStore;
  /** The instructions the client received at initialize — built from this server's runtime state. */
  instructions: string;
  /** What this server can do, as iris://capabilities and /api/v1/capabilities serve it. */
  capabilities: () => Capabilities;
}

export interface IrisServerOptions {
  /** `demo` when the server runs against the disposable demo database. */
  mode?: 'real' | 'demo';
  /** Where a warning line goes: the daily judge budget says here when it first refuses a call on a day. */
  warn?: (line: string) => void;
  /** Hold tool calls and resource reads until the store serves (storage/ready.ts); none when it serves from the start. */
  gate?: StoreGate;
}

/** Resources that never read the store answer during an upgrade too. */
const UNGATED_RESOURCES = new Set(['capabilities', 'proof']);

/**
 * Every tool call and resource read registered on `server` from here on
 * waits at the gate first (storage/ready.ts). A call refused there gets
 * the same error envelope as any other failure.
 */
function gateRequests(server: McpServer, gate: StoreGate): void {
  type Handler = (...args: unknown[]) => unknown;
  const registerTool = server.registerTool.bind(server) as unknown as (name: string, config: unknown, handler: Handler) => unknown;
  (server as unknown as { registerTool: typeof registerTool }).registerTool = (name, config, handler) =>
    registerTool(name, config, async (...args: unknown[]) => {
      if (!gate.open) {
        try {
          await gate.wait();
        } catch (err) {
          return failureResult(err);
        }
      }
      return handler(...args);
    });
  const registerResource = server.registerResource.bind(server) as unknown as (...args: unknown[]) => unknown;
  (server as unknown as { registerResource: typeof registerResource }).registerResource = (...args: unknown[]) => {
    const read = args[args.length - 1] as Handler;
    if (typeof args[0] === 'string' && UNGATED_RESOURCES.has(args[0])) return registerResource(...args);
    return registerResource(...args.slice(0, -1), async (...a: unknown[]) => {
      if (!gate.open) await gate.wait();
      return read(...a);
    });
  };
}

/**
 * The nesting limit on a tool call (security.maxInputDepth, #1040). The
 * arguments of every tool call to `server` are measured as they were sent,
 * before anything reads them: before the SDK checks them against the
 * tool's schema (a schema's own check may write a value out, which calls
 * itself once for each level), before the gate, before the tool. Arguments
 * nested deeper than the limit are answered with the error envelope of a
 * refused argument, and no rule reads them.
 *
 * The SDK answers every tool call from one handler, which McpServer sets
 * when the first tool is registered: this stands in front of that handler,
 * so it stands in front of every tool, whatever the tool's schema keeps.
 * The elements are counted first, as on the dashboard port: arguments over
 * that limit are left to the SDK's own count and refusal, so the walk that
 * measures the levels reads no more than the element limit allows.
 *
 * Returns whether the door stands: true once the handler it fronts was set.
 */
function limitNesting(server: McpServer, maxDepth: number, maxElements: number): () => boolean {
  type Handler = (request: unknown, extra: unknown) => unknown;
  const lowLevel = server.server;
  const setRequestHandler = lowLevel.setRequestHandler.bind(lowLevel) as unknown as (schema: unknown, handler: Handler) => void;
  let stands = false;
  (lowLevel as unknown as { setRequestHandler: typeof setRequestHandler }).setRequestHandler = (schema, handler) => {
    if (schema !== CallToolRequestSchema) return setRequestHandler(schema, handler);
    stands = true;
    return setRequestHandler(schema, (request, extra) => {
      const args = (request as { params?: { arguments?: unknown } } | undefined)?.params?.arguments;
      if (countElements(args, maxElements) <= maxElements && nestingDepth(args, maxDepth) > maxDepth) {
        return errorResult(
          irisError('IRIS_INVALID_ARGUMENT', tooDeepMessage("This call's arguments nest", maxDepth), {
            recovery: [
              'Send the nested value flatter, or as text.',
              maxDepth < MAX_EVALUATED_DEPTH
                ? `Or the operator raises security.maxInputDepth (IRIS_MAX_INPUT_DEPTH), which can be set as high as ${MAX_EVALUATED_DEPTH}.`
                : `security.maxInputDepth (IRIS_MAX_INPUT_DEPTH) is at its highest: no evaluation reads an input nested deeper than ${MAX_EVALUATED_DEPTH} levels.`,
            ],
          }),
        );
      }
      return handler(request, extra);
    });
  };
  return () => stands;
}

/**
 * A call to a tool the operator turned off (src/tools/tool-switch.ts). The
 * tool is not registered, so the SDK would answer "Tool X not found", which
 * reads like a broken install. This answers before the SDK looks the tool
 * up, behind the nesting limit, with Iris's own envelope: the tool is off
 * on purpose, who can make the change, and where the server says what it
 * has.
 */
function answerTurnedOff(server: McpServer, toolSwitch: ToolSwitch): void {
  if (toolSwitch.disabled.length === 0) return;
  type Handler = (request: unknown, extra: unknown) => unknown;
  const lowLevel = server.server;
  const setRequestHandler = lowLevel.setRequestHandler.bind(lowLevel) as unknown as (schema: unknown, handler: Handler) => void;
  (lowLevel as unknown as { setRequestHandler: typeof setRequestHandler }).setRequestHandler = (schema, handler) => {
    if (schema !== CallToolRequestSchema) return setRequestHandler(schema, handler);
    return setRequestHandler(schema, (request, extra) => {
      const name = (request as { params?: { name?: unknown } } | undefined)?.params?.name;
      const off = toolSwitch.disabled.find((d) => d.name === name);
      if (!off) return handler(request, extra);
      return errorResult(
        irisError('IRIS_INVALID_ARGUMENT', `${off.name} is not on this server's tool list: its operator turned it off (${off.setBy.join(' and ')}). Nothing was done.`, {
          recovery: [TURNED_OFF_RECOVERY[off.name], 'iris://capabilities lists the tools this server has under tools, and the ones turned off under disabledTools.'],
          retryable: false,
          see: CAPABILITIES_RESOURCE_URI,
        }),
      );
    });
  };
}

export function createIrisServer(
  config: IrisConfig,
  storage: IStorageAdapter,
  customRuleStore?: CustomRuleStore,
  options?: IrisServerOptions,
): IrisServer {
  const evalEngine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
  /*
   * The tools the operator turned off (src/tools/tool-switch.ts). A name
   * outside the list throws here, for a config built in code as for one
   * loaded. The engine and the store are told too, so the sentences an
   * evaluation carries, judged now or read back, name a tool where it is on.
   */
  const toolSwitch = toolSwitchOf(config);
  evalEngine.setToolSwitch(toolSwitch.on);
  storage.setToolSwitch?.(toolSwitch.on);
  /*
   * The relevance judge answers_the_ask gates on, when the deployment named
   * its model (IRIS_RELEVANCE_JUDGE_MODEL). A key alone never installs it:
   * the key enables evaluate_with_llm_judge, which a caller invokes and pays
   * for per call, and must not start billing every evaluation on upgrade.
   *
   * Every judge call on the user's key, its and the judge tools', draws on
   * one daily budget kept in this database, so a restart does not reset it
   * and an agent calling a judge tool in a loop stops where the operator said.
   */
  const warn = options?.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  const judgeBudget = judgeBudgetFromEnv({ ledger: storage.judgeSpendLedger(), log: warn });
  for (const note of judgeBudget.notes) warn(`LLM judge: ${note}.`);
  evalEngine.setJudgeBudget(judgeBudget.budget);
  evalEngine.setRelevanceJudge(relevanceJudgeFromEnv({ budget: judgeBudget.budget }));
  // A judge that is configured and cannot run fails open; say so once, at startup, where the operator is looking.
  for (const line of relevanceJudgeStartupWarnings(evalEngine.relevanceJudgeInForce())) warn(line);
  // Caller can inject a shared rule store (e.g. index.ts passes the
  // same instance the HTTP dashboard uses, so a rule deployed via MCP
  // is immediately visible in the dashboard without a restart). If
  // none provided, create a fresh one loading from the default path.
  const ruleStore = customRuleStore ?? createCustomRuleStore();
  // A rule stored under the name of a rule Iris ships, from before the doors refused one, keeps running: say so once, at startup (eval/built-in-names.ts).
  for (const rule of ruleStore.enabledRules(LOCAL_TENANT)) if (isBuiltInRuleName(rule.name)) warn(builtInNameKept(rule, toolSwitch.on));

  /*
   * The instructions are built from what THIS process will do: the
   * roster and bundles from the registry, the critical list after this
   * config's promotions and demotions, and whether a judge key reached
   * this environment. The key is read here once more at boot only to
   * describe the state; the judge tools resolve it again per call, and
   * both reads see the same environment because a process's environment
   * is fixed when its client spawns it.
   */
  const roster = builtInRuleRoster((rule) => evalEngine.effectiveCriticality(rule));
  const instructions = buildInstructions({
    ruleCount: roster.length,
    categories: Object.entries(rulesByType)
      .filter(([, rules]) => rules.length > 0)
      .map(([category]) => category),
    threshold: config.eval.defaultThreshold,
    critical: roster.filter((r) => r.critical).map((r) => r.name),
    judge: judgeState(),
    relevanceJudge: relevanceJudgeState(evalEngine.relevanceJudgeInForce()),
  });

  const capabilities = (): Capabilities =>
    buildCapabilities({ config, evalEngine, customRuleStore: ruleStore, mode: options?.mode });

  /*
   * The element limit (GHSA-46jr-4wx8-v453). The SDK counts a tool call's
   * array elements and object keys before it validates the arguments, and
   * answers a call over the limit with an isError result. It applies no
   * limit unless the server sets one, so every MCP server built here sets
   * it, for stdio and HTTP alike: one limit everywhere, as with
   * requestSizeLimit. The default and the measurements behind it are in
   * src/config/defaults.ts. A config built without the key (an embedder's)
   * still gets the default.
   */
  const maxToolInputElements = maxInputElementsOf(config.security);
  // The nesting limit beside it (limitNesting, above): set for stdio and HTTP alike, and from the default for a config built without the key.
  const maxInputDepth = maxInputDepthOf(config.security);

  const newMcpServer = (): McpServer => {
    const server = new McpServer(
      {
        name: config.server.name,
        version: config.server.version,
      },
      { instructions, maxToolInputElements },
    );
    // In front of everything a tool call meets, so a call nested too deep is refused before its arguments are checked and before it waits at the gate.
    const doorStands = limitNesting(server, maxInputDepth, maxToolInputElements);
    // Behind the nesting limit: a call to a tool turned off gets Iris's envelope, not the SDK's "not found".
    answerTurnedOff(server, toolSwitch);
    if (options?.gate) gateRequests(server, options.gate);
    registerAllTools(server, storage, evalEngine, ruleStore, toolSwitch.on);
    registerAllResources(server, storage, capabilities, ruleStore.auditPath);
    registerPrompts(server, config.server.version);
    // A server that could not put the limit in front of its tool calls does not start: the SDK did not set the handler where this stands.
    if (!doorStands()) throw new Error('The nesting limit (security.maxInputDepth) could not be put in front of tool calls: the MCP SDK did not set its tools/call handler where the limit stands.');
    return server;
  };

  return { mcpServer: newMcpServer(), newMcpServer, evalEngine, customRuleStore: ruleStore, instructions, capabilities };
}
