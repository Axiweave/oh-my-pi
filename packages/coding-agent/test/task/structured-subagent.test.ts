import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveCyberAllowlist } from "@oh-my-pi/pi-coding-agent/config/cyber-mode";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { PLAN_DEBATE_REVIEW_OUTPUT_SCHEMA } from "@oh-my-pi/pi-coding-agent/plan-mode/debate";
import {
	cfgCompactionModelThresholdsEnabled,
	cfgCompactionThresholdPercent,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	disableProvider,
	enableProvider,
	getDisabledProviders,
	isProviderEnabled,
	setDisabledProviders,
} from "@oh-my-pi/pi-coding-agent/capability";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	normalizeModelPatternList,
	parseModelPattern,
	resolveModelOverride,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { formatModelSelectorValue } from "@oh-my-pi/pi-coding-agent/config/model-selector";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BeforeSubagentSpawnEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import * as planHandoff from "@oh-my-pi/pi-coding-agent/plan-mode/plan-handoff";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";

import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import {
	buildStructuredSubagentRecoveryHint,
	invalidModelSelectorReason,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { liveAfterGc } from "../helpers/gc";

import { cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgEvalToolsEnabled } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { cfgTaskAgentModelOverrides, cfgTaskEnableEffort } from "@oh-my-pi/pi-coding-agent/task/settings";

type Request = Partial<StructuredSubagentRequest>;
type Config = Record<string, unknown>;

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read", "write", "ast_grep"],
	output: { type: "object", properties: { agent: { type: "boolean" } } },
};
const GPT = "openai/gpt-4o";
const MODEL = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	reasoning: false,
	baseUrl: "https://api.anthropic.com",
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 8192,
});

interface SessionOptions {
	cwd?: string;
	/** Loaded settings; otherwise isolated settings built from `config`. */
	settings?: Settings;
	config?: Config;
	planMode?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: "strict";
	sessionAgents?: readonly AgentDefinition[];
}

function session(options: SessionOptions = {}): ToolSession {
	return {
		cwd: options.cwd ?? "/tmp",
		hasUI: false,
		outputSchema: options.outputSchema,
		outputSchemaMode: options.outputSchemaMode,
		settings:
			options.settings ??
			Settings.isolated({
				"task.maxRecursionDepth": 2,
				"task.isolation.enabled": false,
				"isolation.backend": "rcopy",
				"task.enableLsp": true,
				...options.config,
			}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => options.sessionAgents ?? [],
		getPlanModeState: () => (options.planMode ? { enabled: true } : undefined),
	} as unknown as ToolSession;
}

function request(overrides: Request = {}): StructuredSubagentRequest {
	return {
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		...overrides,
	};
}

function result(): SingleResult {
	return {
		index: 0,
		id: "Worker",
		agent: "worker",
		agentSource: "bundled",
		task: "Inspect the target.",
		exitCode: 0,
		output: '{"ok":true}',
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

function mockDiscovery(agent: AgentDefinition = AGENT): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
}

/** Records every executor dispatch and settles it with `result()` plus `patch`. */
function captureDispatch(patch: Partial<SingleResult> = {}): executorModule.ExecutorOptions[] {
	const dispatched: executorModule.ExecutorOptions[] = [];
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		dispatched.push(options);
		return { ...result(), ...patch };
	});
	return dispatched;
}

const leased: string[] = [];
/** Runs a retained invocation; its artifacts are removed after the test. */
async function settle(overrides: Request = {}) {
	const settled = await runStructuredSubagent(request({ retainArtifacts: true, ...overrides }));
	leased.push(settled.artifactsDir);
	return settled;
}

const isolated = (config: Config = {}): Request => ({
	session: session({ config: { "task.isolation.enabled": true, ...config } }),
	isolation: { requested: true },
});

/** Stubs isolated execution; returns a getter for the artifacts dir the run was given. */
function mockIsolatedRun(patch: Partial<SingleResult>): () => string | undefined {
	let artifactsDir: string | undefined;
	vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" } as never);
	vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions }) => {
		artifactsDir = baseOptions.artifactsDir;
		return { ...result(), ...patch };
	});
	return () => artifactsDir;
}

/** Settings loaded from a temp agent dir (initial `config.yml` = `agentConfig`) for a temp project. */
async function liveSettings(agentConfig = "{}\n") {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-structured-live-"));
	const projectDir = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const configPath = path.join(agentDir, "config.yml");
	await fs.mkdir(projectDir, { recursive: true });
	await Bun.write(configPath, agentConfig);
	const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
	return {
		settings,
		projectDir,
		configPath,
		async [Symbol.asyncDispose]() {
			settings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	resetRegisteredArtifactDirsForTests();
	await Promise.all(leased.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("structured subagent policy", () => {
	interface PolicyCase {
		agent?: Partial<AgentDefinition>;
		session?: SessionOptions;
		call?: Request;
	}
	const resolvePolicy = ({ agent, session: options, call }: PolicyCase) => {
		mockDiscovery({ ...AGENT, ...agent });
		return resolveEffectiveSubagentPolicy(request({ session: session(options), ...call }));
	};
	const tagged = { sessionAgents: [{ ...AGENT, name: "m1", model: ["a/x"] }] };
	const AX = { agent: { name: "m1" }, modelOverride: ["a/x"] };
	const BY = { name: "m1", model: ["b/y"] };
	const config = (settings: Config): PolicyCase => ({ session: { config: settings } });
	const tier = (overrides: Config) => config({ "task.agentServiceTierOverrides": overrides });
	const threshold = (overrides: Config) => config({ "task.agentCompactionThresholdOverrides": overrides });
	const retention = (overrides: Config) => config({ "task.agentCacheRetentionOverrides": overrides });
	const ROLES = { request: GPT, override: GPT, definition: GPT };
	/** The agent selects `model` (default `@definition`); every role alias resolves to GPT. */
	const roles = (call: Request, settings: Config = {}, model = "@definition"): PolicyCase => ({
		agent: { model: [model] },
		session: { config: { modelRoles: ROLES, ...settings } },
		call,
	});
	const override = (worker: string) => ({ "task.agentModelOverrides": { worker } });
	const EMPTY_ALIAS = { ...override("@empty"), modelRoles: { ...ROLES, empty: "" } };
	const DEFINITION = { modelRole: "definition", modelOverride: [GPT] };
	const NO_APPLY = { "task.isolation.apply": false };
	const inherited = { outputSchema: { session: true } };
	const callerSchema = { type: "object", properties: { caller: { type: "string" } } };
	const strictCaller = { outputSchema: callerSchema, schemaMode: "strict" } as const;
	const PERCENT_80 = { thresholdPercent: 80, thresholdTokens: -1 };
	const PERMISSIVE_AGENT = { source: "agent", mode: "permissive" };

	it.each<[string, PolicyCase, object]>([
		["a tagged agent (task)", { session: tagged, call: { agent: "m1" } }, AX],
		["a tagged agent (eval)", { session: tagged, call: { agent: "m1", invocationKind: "eval" } }, AX],
		["discovered over tagged", { agent: BY, session: tagged, call: { agent: "m1" } }, { modelOverride: ["b/y"] }],
		["an exact service tier", tier({ worker: "priority" }), { serviceTierOverride: "priority" }],
		["no tier for another case", tier({ Worker: "priority" }), { serviceTierOverride: undefined }],
		["an exact threshold", threshold({ worker: "80%", task: 90000 }), { compactionThresholdOverride: PERCENT_80 }],
		["no threshold for another case", threshold({ Worker: "80%" }), { compactionThresholdOverride: undefined }],
		["no threshold from the task key", threshold({ task: 90000 }), { compactionThresholdOverride: undefined }],
		["an exact cache retention", retention({ worker: "short", task: "none" }), { cacheRetentionOverride: "short" }],
		["no cache retention for another case", retention({ Worker: "short" }), { cacheRetentionOverride: undefined }],
		["role: request alias first", roles({ model: "@request" }, override("@override")), { modelRole: "request" }],
		["role: override alias next", roles({}, override("@override")), { modelRole: "override" }],
		["no role: concrete override", roles({}, override(GPT)), { modelRole: undefined }],
		["no role: explicit selector", roles({ model: GPT }), { modelRole: undefined }],
		["role: definition alias", roles({}), DEFINITION],
		["role: definition past an empty selector", roles({ model: "" }), DEFINITION],
		["role: definition past an empty override", roles({}, override("")), DEFINITION],
		["role: definition past an empty alias", roles({}, EMPTY_ALIAS), DEFINITION],
		["role: suffixed alias", roles({}, {}, "@definition:high"), { modelRole: "definition" }],
		["auto-apply (task)", { call: isolated() }, { applyChanges: true }],
		["capture when apply is off", { call: isolated(NO_APPLY) }, { applyChanges: false }],
		["auto-apply (eval)", { call: { ...isolated(NO_APPLY), invocationKind: "eval" } }, { applyChanges: true }],
		[
			"read-only tools without LSP or IRC in plan mode",
			{ session: { planMode: true }, call: { enableLsp: true, enableIrc: true } },
			{
				effectiveAgent: { tools: ["read", "grep", "glob", "web_search", "ast_grep"], spawns: undefined },
				enableLsp: false,
				enableIrc: false,
			},
		],
		[
			"the caller schema first",
			{ session: inherited, call: strictCaller },
			{ schema: { schema: callerSchema, source: "caller", mode: "strict", outputSchemaOverridesAgent: true } },
		],
		["the agent schema next", { session: inherited }, { schema: { source: "agent", schema: AGENT.output } }],
		[
			"the inherited session schema and mode last",
			{ agent: { output: undefined }, session: { ...inherited, outputSchemaMode: "strict" } },
			{ schema: { source: "session", mode: "strict", outputSchemaOverridesAgent: false } },
		],
		["an invalid agent schema permissively", { agent: { output: false } }, { schema: PERMISSIVE_AGENT }],
		["no result contract when the caller opts out", { call: { structured: false } }, { structured: false }],
		[
			"the agent's own contract when it opts in past the caller",
			{ agent: { structured: true }, call: { structured: false } },
			{ structured: true, schema: { source: "agent", schema: AGENT.output } },
		],
	])("resolves %s", async (_name, policyCase, expected) => {
		expect(await resolvePolicy(policyCase)).toMatchObject(expected);
	});

	it.each<[string, PolicyCase, string]>([
		[
			"an untagged pseudonym",
			{ session: tagged, call: { agent: "m9" } },
			'Unknown agent "m9". Available: worker, m1',
		],
		[
			"an invalid schema under inherited strict mode",
			{ agent: { output: undefined }, session: { outputSchema: false, outputSchemaMode: "strict" } },
			"Invalid strict effective output schema: boolean false schema rejects all outputs",
		],
	])("rejects %s", async (_name, policyCase, message) => {
		await expect(resolvePolicy(policyCase)).rejects.toThrow(message);
	});

	it("rescans agents when a plugin provider is disabled while an earlier discovery is in flight", async () => {
		const previouslyDisabled = getDisabledProviders();
		enableProvider("omp-plugins");
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let scans = 0;
		vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async () => {
			const pluginsEnabled = isProviderEnabled("omp-plugins");
			if (++scans === 1) {
				firstEntered.resolve();
				await releaseFirst.promise;
			}
			const agents = pluginsEnabled ? [AGENT, { ...AGENT, name: "plugin-worker" }] : [AGENT];
			return { agents, projectAgentsDir: null };
		});
		try {
			const first = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			await firstEntered.promise;
			disableProvider("omp-plugins");
			const second = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			releaseFirst.resolve();

			expect((await first).agent.name).toBe("plugin-worker");
			await expect(second).rejects.toThrow('Unknown agent "plugin-worker"');
		} finally {
			setDisabledProviders(previouslyDisabled);
		}
	});

	it("rejects recursion, plan-mode isolation controls, and plan-mode eval tools before discovery", async () => {
		const discover = vi.spyOn(discoveryModule, "discoverAgents");
		const previous = Bun.env.PI_BLOCKED_AGENT;
		Bun.env.PI_BLOCKED_AGENT = "worker";
		try {
			for (const invocationKind of ["task", "eval"] as const) {
				const error = await resolveEffectiveSubagentPolicy(request({ invocationKind })).catch((e: unknown) => e);
				expect(error).toBeInstanceOf(StructuredSubagentError);
				expect((error as Error).message).toBe(
					"Cannot spawn worker agent from within itself (recursion prevention). Use a different agent type.",
				);
			}
		} finally {
			if (previous === undefined) delete Bun.env.PI_BLOCKED_AGENT;
			else Bun.env.PI_BLOCKED_AGENT = previous;
		}

		const planSession = session({ planMode: true });
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: planSession, isolation: { requested: false } })),
		).rejects.toThrow("isolation, apply, and merge controls are unavailable in plan mode");
		cfgEvalToolsEnabled.set(planSession.settings, true);
		const parameters = { type: "object", properties: {} };
		const descriptor = { name: "word_count", description: "Count words", parameters, language: "python" as const };
		const customTools = createEvalCustomTools(planSession, [descriptor]);
		await expect(resolveEffectiveSubagentPolicy(request({ session: planSession, customTools }))).rejects.toThrow(
			"Eval-defined tools are unavailable in plan mode.",
		);
		expect(discover).not.toHaveBeenCalled();
	});

	it("reloads project task, retry, and service-tier policy before each launch", async () => {
		await using live = await liveSettings("task:\n  enableEffort: true\nretry:\n  modelFallback: true\n");
		await Bun.write(
			path.join(live.projectDir, ".omp", "config.yml"),
			"task:\n  agentModelOverrides:\n    hot-worker: xai-oauth/grok-4.6:medium\n  enableEffort: false\nretry:\n  modelFallback: false\n",
		);
		await Bun.write(
			path.join(live.projectDir, ".omp", "agents", "hot-worker.md"),
			"---\nname: hot-worker\ndescription: Newly added worker.\nmodel: openai/gpt-4o\n---\n\nInspect the assignment.\n",
		);
		const liveSession = session({ cwd: live.projectDir, settings: live.settings });

		const policy = await resolveEffectiveSubagentPolicy(request({ session: liveSession, agent: "hot-worker" }));

		expect(policy.modelOverride).toEqual(["xai-oauth/grok-4.6:medium"]);
		expect(cfgTaskEnableEffort.get(live.settings)).toBe(false);
		expect(cfgRetryModelFallback.get(live.settings)).toBe(false);
		mockDiscovery();
		for (const tier of ["priority", "none"] as const) {
			await Bun.write(live.configPath, `task:\n  agentServiceTierOverrides:\n    worker: ${tier}\n`);
			const reloaded = await resolveEffectiveSubagentPolicy(request({ session: liveSession }));
			expect(reloaded.serviceTierOverride).toBe(tier);
		}
	});
});

describe("structured subagent dispatch", () => {
	it("forwards tagged model agents and preserves the caller effort override", async () => {
		mockDiscovery();
		const inheritedAgent: AgentDefinition = { ...AGENT, name: "m1", model: ["b/y:high"], thinkingLevel: Effort.High };
		const dispatched = captureDispatch();
		await settle({ session: session({ sessionAgents: [inheritedAgent] }), agent: "m1", effort: Effort.Low });

		expect(dispatched[0]).toMatchObject({ inheritedSessionAgents: [inheritedAgent], thinkingLevel: Effort.High });
		expect(dispatched[0]?.effort).toBe(Effort.Low);
	});

	it("holds the parent on an inline child until it settles, but not on a detached one", async () => {
		mockDiscovery();
		const awaits = AgentRegistry.global().awaits;
		const heldDuringRun: boolean[] = [];
		const childIds: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			childIds.push(options.id);
			heldDuringRun.push(awaits.blocksOn("Main", options.id, Date.now()));
			return result();
		});

		await settle({ detached: false });
		await settle({ detached: true });

		expect(heldDuringRun).toEqual([true, false]);
		expect(awaits.blocksOn("Main", childIds[0]!, 0)).toBe(false);
	});

	it("normalizes a lone step without stepping, steps several, and keeps spawn handles out of the HUD", async () => {
		mockDiscovery();
		const dispatched = captureDispatch();
		await settle({ steps: ["# Target\r\nsrc/a.ts\n"], identity: { id: "AuthLoader", label: "AuthLoader" } });
		await settle({ steps: ["Add the parser.", "Wire it in."] });
		await settle({ invocationKind: "eval", identity: { label: "Refactor the auth flow" } });

		expect(dispatched[0]).toMatchObject({ task: "# Target\nsrc/a.ts", id: "AuthLoader" });
		expect(dispatched[0]?.steps).toBeUndefined();
		expect(dispatched[0]?.description).toBeUndefined();
		expect(dispatched[1]?.steps).toHaveLength(2);
		expect(dispatched[2]?.description).toBe("Refactor the auth flow");
	});

	it("reuses a cached output manager across concurrent allocations and sanitizes artifact ids", async () => {
		mockDiscovery();
		const sharedSession = session();
		const dispatched = captureDispatch();
		const run = () => settle({ session: sharedSession, identity: { label: "../../Worker" } });
		await Promise.all([run(), run()]);
		expect(dispatched.map(options => options.id).sort()).toEqual(["Worker", "Worker-2"]);
	});

	it("rejects an invalid caller schema before executor dispatch in both modes", async () => {
		mockDiscovery();
		const dispatch = vi.spyOn(executorModule, "runSubprocess");
		await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode: "permissive" }))).rejects.toThrow(
			"Invalid caller output schema: boolean false schema rejects all outputs",
		);
		await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode: "strict" }))).rejects.toThrow(
			"Invalid strict caller output schema: boolean false schema rejects all outputs",
		);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("lets before_subagent_spawn reroute a dispatch keeping its role, or block it before leasing", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const OPUS = "anthropic/claude-opus-4-5";
		const childSession = session({ config: { modelRoles: { definition: OPUS } } });
		const events: BeforeSubagentSpawnEvent[] = [];
		childSession.emitBeforeSubagentSpawn = async event => {
			events.push(event);
			return events.length === 1 ? { model: GPT, note: "pool test" } : { block: true, reason: "pool exhausted" };
		};
		const dispatched = captureDispatch();

		// Frontend preflight is side-effect free: stateful routers must not advance.
		await resolveEffectiveSubagentPolicy(request({ session: childSession }));
		expect(events).toEqual([]);

		await runStructuredSubagent(request({ session: childSession }));
		expect(dispatched[0]).toMatchObject({ modelOverride: [GPT], modelRole: "definition", modelRoute: "pool test" });
		expect(events[0]).toEqual({
			type: "before_subagent_spawn",
			agent: "worker",
			invocationKind: "task",
			modelRole: "definition",
			patterns: [OPUS],
		});

		for (const index of [undefined, 2]) {
			const blocked = request({
				session: childSession,
				parentToolCallId: "call_task",
				index,
				identity: { label: "Cheap" },
			});
			const error = await runStructuredSubagent(blocked).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(StructuredSubagentError);
			expect(error).toMatchObject({ kind: "preflight", message: "pool exhausted" });
		}
		expect(
			events
				.slice(1)
				.map(({ spawnKey, parentToolCallId, itemIndex }) => ({ spawnKey, parentToolCallId, itemIndex })),
		).toEqual([
			{ spawnKey: "Cheap", parentToolCallId: "call_task", itemIndex: 0 },
			{ spawnKey: "Cheap", parentToolCallId: "call_task", itemIndex: 2 },
		]);
		expect(dispatched).toHaveLength(1);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("suppresses plan capability sources while preserving non-plan propagation", async () => {
		mockDiscovery();
		const mcpManager = {};
		const extensionPaths = ["/plugins/example.ts"];
		const preparedExtensions = [
			{ path: extensionPaths[0], resolvedPath: extensionPaths[0], factory: () => {}, error: null },
		];
		const customToolPaths = [{ path: "/tools/example.ts", source: "project" }];
		const sources = { mcpManager, extensionPaths, customToolPaths };
		let explicitRoot = "/plugins/explicit";
		const extensionRoots = () => ({
			explicit: [explicitRoot],
			mode: "explicit-only" as const,
			configured: ["/plugins/configured"],
			configuredLevel: "project" as const,
		});
		const getApiKey = async () => "exact-account-key";
		const options = captureDispatch();
		for (const runSession of [
			Object.assign(session({ planMode: true }), sources),
			Object.assign(session(), sources, { preparedExtensions, effectiveExtensionRoots: extensionRoots }),
			Object.assign(session(), { enableMCP: false }),
			Object.assign(session(), sources, { restrictToolNames: true, getApiKey }),
		]) {
			await settle({ session: runSession });
		}

		const suppressed = {
			enableMCP: false,
			restrictToolNames: true,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
		};
		expect(options[0]).toMatchObject(suppressed);
		expect(options[1]).toMatchObject({
			enableMCP: true,
			restrictToolNames: false,
			mcpManager,
			preloadedExtensionPaths: extensionPaths,
			preloadedPreparedExtensions: preparedExtensions,
			preloadedCustomToolPaths: customToolPaths,
		});
		expect(options[1]?.extensionRoots?.()).toEqual(extensionRoots());
		explicitRoot = "/plugins/explicit-after-spawn";
		expect(options[1]?.extensionRoots?.().explicit).toEqual([explicitRoot]);
		expect(options[2]).toMatchObject({ enableMCP: false });
		expect(options[3]).toMatchObject({ ...suppressed, getApiKey });
		for (const index of [0, 2, 3]) expect(options[index]?.mcpManager).toBeUndefined();
	});

	it("forwards a restricted parent's extension-tool opt-in to its children (#20291)", async () => {
		mockDiscovery();
		const preparedExtensions = [{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: () => {}, error: null }];
		const options = captureDispatch();
		for (const runSession of [
			Object.assign(session(), { preparedExtensions, restrictToolNames: true, allowRestrictedExtensionTools: true }),
			Object.assign(session(), { preparedExtensions, restrictToolNames: true }),
		]) {
			await settle({ session: runSession });
		}

		expect(options[0]).toMatchObject({
			restrictToolNames: true,
			allowRestrictedExtensionTools: true,
			preloadedPreparedExtensions: preparedExtensions,
		});
		expect(options[1]?.allowRestrictedExtensionTools).toBeFalsy();
	});

	it("keeps nothing of the spawning session alive in what a parked child retains", async () => {
		// A parked child keeps its spawn options (its revive capture) while revivable. Nothing in them may
		// hold the spawning session: a lead whose lanes spawn reviewers would keep every finished lane alive.
		mockDiscovery();
		const roots = { explicit: [], mode: "merge" as const, configured: [], configuredLevel: "user" as const };
		const extensionRoots = () => roots;
		// createAgentSession gives every tool session its own protocol options; the fallback built from a
		// bare test session would close over that session.
		const localProtocolOptions = { getArtifactsDir: () => null, getSessionId: () => null };
		const parameters = { type: "object", properties: {} };
		const descriptor = {
			name: "review_echo",
			description: "Echo a review note.",
			parameters,
			language: "python" as const,
		};
		// What the executor carries past the run; these four end with it.
		const runScoped = new Set(["onProgress", "onToolResult", "onCleanupDeferred", "signal"]);
		const kept: Array<Partial<executorModule.ExecutorOptions>> = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async executorOptions => {
			kept.push(Object.fromEntries(Object.entries(executorOptions).filter(([key]) => !runScoped.has(key))));
			return result();
		});
		const spawners: WeakRef<ToolSession>[] = [];
		for (let i = 0; i < 3; i++) {
			const parent = session();
			cfgEvalToolsEnabled.set(parent.settings, true);
			Object.assign(parent, { effectiveExtensionRoots: extensionRoots, localProtocolOptions });
			spawners.push(new WeakRef(parent));
			await settle({ session: parent, customTools: createEvalCustomTools(parent, [descriptor]) });
		}
		// The spy's call log holds each run's whole options; keep only `kept`.
		vi.restoreAllMocks();

		expect(await liveAfterGc(spawners)).toBe(0);
		expect(kept).toHaveLength(3);
		for (const options of kept) {
			expect(options.extensionRoots?.()).toBe(roots);
			expect(options.customTools?.map(tool => tool.name)).toEqual(["review_echo"]);
		}
		// With its spawner gone, the child's kernel-defined tool reports itself unavailable.
		const outcome = await kept[0]!.customTools![0]!.execute("call-1", {}, undefined, undefined as never, undefined);
		expect(outcome.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining('The session whose python kernel defined "review_echo" has ended.'),
			},
		]);
	});
});

describe("structured subagent artifacts and results", () => {
	// PR #10625 review: a failed run stays interrogable via agent://<id> when it yielded schema-valid
	// data (even past its runtime limit) or ran detached; other failed handles are cleaned.
	it.each<[string, Partial<SingleResult>, Request, boolean]>([
		["retains a successful run", {}, {}, true],
		[
			"retains a failed run that yielded schema-valid output",
			{
				exitCode: 1,
				structuredOutput: { source: "agent", mode: "permissive", status: "valid", data: { ok: true } },
			},
			{},
			true,
		],
		["retains a failed detached run without valid output", { exitCode: 1 }, { detached: true }, true],
		["cleans a failed nonisolated eval handle", { exitCode: 1 }, { invocationKind: "eval" }, false],
	])("leases temporary artifacts for agent URLs and %s", async (_name, patch, overrides, retained) => {
		mockDiscovery();
		let existedDuringRun = false;
		let artifactsDir = "";
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir ?? "";
			existedDuringRun = (await fs.stat(artifactsDir)).isDirectory();
			return { ...result(), error: patch.exitCode ? "agent failed" : undefined, ...patch };
		});

		const settled = await settle(overrides);

		expect(existedDuringRun).toBe(true);
		expect(settled).toMatchObject({ artifactsDir, temporaryArtifacts: true });
		expect(path.basename(artifactsDir)).toMatch(/^omp-(task|eval-agent)-/);
		expect(settled.result.structuredOutput).toMatchObject({ source: "agent", mode: "permissive" });
		if (retained) {
			expect(artifactsDirsFromRegistry()).toContain(artifactsDir);
			await expect(fs.stat(artifactsDir)).resolves.toBeDefined();
		} else {
			expect(artifactsDirsFromRegistry()).toEqual([]);
			await expect(fs.stat(artifactsDir)).rejects.toThrow();
		}
		if (!patch.exitCode) expect(settled.result.structuredOutput?.data).toEqual({ ok: true });
	});

	it("reports a run that failed before yielding as unavailable, not schema-invalid", async () => {
		// Production 2026-09-21: a stream that died mid-prose was delivered as "schema invalid" with its
		// half-streamed text as payload. Nothing was validated: status is "unavailable", the error is the
		// provider's, and the partial prose is not presented as data.
		mockDiscovery();
		const error = "Anthropic stream envelope error: stream ended before message_stop";
		captureDispatch({ exitCode: 1, output: "I'll systematically investigate the codebase", stderr: error, error });

		const settled = await settle({ retainArtifacts: false });

		expect(settled.result.structuredOutput).toEqual({
			source: "agent",
			mode: "permissive",
			status: "unavailable",
			error,
		});
	});

	it("does not return unavailable structured metadata without an effective schema", async () => {
		mockDiscovery({ ...AGENT, output: undefined });
		captureDispatch({ structuredOutput: { source: "none", mode: "permissive", status: "unavailable" } });
		expect((await settle()).result).not.toHaveProperty("structuredOutput");
	});

	it("unregisters and removes a temporary lease when output ID allocation or plan loading fails", async () => {
		mockDiscovery();
		const remove = vi.spyOn(fs, "rm");
		const expectLeaseRemoved = async (run: Promise<unknown>, message: string) => {
			remove.mockClear();
			await expect(run).rejects.toThrow(`Subagent execution failed: ${message}`);
			const artifactsDir = remove.mock.calls[0]?.[0];
			expect(typeof artifactsDir).toBe("string");
			expect(artifactsDirsFromRegistry()).toEqual([]);
			await expect(fs.stat(artifactsDir as string)).rejects.toThrow();
		};

		const failingSession = session();
		failingSession.agentOutputManager = {
			allocate: async () => {
				throw new Error("allocate failed");
			},
		} as unknown as ToolSession["agentOutputManager"];
		await expectLeaseRemoved(runStructuredSubagent(request({ session: failingSession })), "allocate failed");

		vi.spyOn(planHandoff, "loadOverallPlanReference").mockRejectedValue(new Error("plan unavailable"));
		await expectLeaseRemoved(runStructuredSubagent(request()), "plan unavailable");
	});

	it("persists nested patch text in the recovery hint, or names why it could not", async () => {
		using dir = TempDir.createSync("omp-structured-subagent-");
		const nestedPatches = [{ relativePath: "sub/nested", patch: "diff --git a/file b/file\n" }];
		const completed = {
			...result(),
			patchPath: "/recovery/Worker.patch",
			branchName: "omp/task/Worker",
			nestedPatches,
		};

		const hint = await buildStructuredSubagentRecoveryHint(completed, dir.join("ok"));
		const nestedPath = dir.join("ok", "Worker.nested-0-sub_nested.patch");

		expect(hint).toContain("Captured patch preserved at /recovery/Worker.patch.");
		expect(hint).toContain(`Captured nested patch preserved at ${nestedPath}.`);
		expect(hint).toContain("Captured branch preserved as omp/task/Worker.");
		expect(await Bun.file(nestedPath).text()).toBe("diff --git a/file b/file\n");

		// `Bun.write` creates missing parents; a regular file in place of the directory makes it fail.
		await Bun.write(dir.join("file"), "");
		const failed = await buildStructuredSubagentRecoveryHint({ ...result(), nestedPatches }, dir.join("file"));
		expect(failed).toMatch(/Nested patches could not be written: .*(ENOTDIR|EEXIST)/);
		expect(failed).not.toContain("Captured nested patch preserved");
	});

	it("cleans ephemeral artifacts when isolation setup fails without recovery", async () => {
		mockDiscovery();
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockRejectedValue(new Error("not a repository"));
		await expect(runStructuredSubagent(request(isolated()))).rejects.toThrow(
			"Isolated subagent execution could not be prepared: not a repository",
		);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("names the preserved branch when nested persistence fails after a branch commit", async () => {
		mockDiscovery();
		mockIsolatedRun({
			branchName: "omp/task/Worker",
			branchBaseSha: "base",
			nestedPatches: [{ relativePath: "inner", patch: "diff --git a/b.txt b/b.txt\n" }],
			error: "Nested patch capture failed: ENOSPC. Isolation workspace retained at /wt/abc.",
		});
		expect((await settle(isolated())).mergeSummary).toContain("omp/task/Worker");
	});

	it.each<[string, Partial<SingleResult>, Config, RegExp]>([
		["a failed run for recovery", { exitCode: 1, error: "agent failed" }, {}, /^$/],
		[
			"a successful task run when auto-apply is disabled",
			{},
			{ "task.isolation.apply": false },
			/\/recovery\/Worker\.patch/,
		],
	])("retains isolated artifacts of %s", async (_name, patch, config, summary) => {
		mockDiscovery();
		const artifactsDir = mockIsolatedRun({ patchPath: "/recovery/Worker.patch", ...patch });
		const merge = vi.spyOn(isolationRunner, "mergeIsolatedChanges");

		const settled = await settle(isolated(config));

		expect(merge).not.toHaveBeenCalled();
		expect(settled.changesApplied).toBeNull();
		expect(settled.mergeSummary).toMatch(summary);
		expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
		await expect(fs.stat(artifactsDir() ?? "")).resolves.toBeDefined();
	});
});

describe("per-call model preflight", () => {
	it.each([false, true])("defers unavailable models during discovery (refreshing=%p)", async refreshing => {
		mockDiscovery();
		const childSession = Object.assign(session(), {
			modelRegistry: {
				getAvailable: () => (refreshing ? [MODEL] : []),
				isBackgroundRefreshPending: () => refreshing,
			},
		});
		const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession, model: "mock/new-model" }));
		expect(policy.modelOverride).toEqual(["mock/new-model"]);
	});

	it("uses the bundled reviewer role with a slow fallback and strict caller schema", async () => {
		const reviewer = getBundledAgent("plan-reviewer");
		if (!reviewer) throw new Error("Bundled plan-reviewer agent is missing");
		mockDiscovery(reviewer);

		const policy = await resolveEffectiveSubagentPolicy(
			request({
				session: session({ planMode: true }),
				agent: "plan-reviewer",
				outputSchema: PLAN_DEBATE_REVIEW_OUTPUT_SCHEMA,
				schemaMode: "strict",
				enableLsp: false,
				enableIrc: false,
			}),
		);

		expect(policy.agent.model).toEqual(["@reviewer", "@slow"]);
		expect(policy.effectiveAgent.tools).toEqual(["read", "grep", "glob", "web_search"]);
		expect(policy.schema).toEqual({
			schema: PLAN_DEBATE_REVIEW_OUTPUT_SCHEMA,
			source: "caller",
			mode: "strict",
			outputSchemaOverridesAgent: true,
		});
	});

	it("resolves the bundled impl-reviewer with read-only tools and the reviewer/slow model chain", async () => {
		const reviewer = getBundledAgent("impl-reviewer");
		if (!reviewer) throw new Error("Bundled impl-reviewer agent is missing");
		mockDiscovery(reviewer);

		const policy = await resolveEffectiveSubagentPolicy(
			request({
				agent: "impl-reviewer",
				outputSchema: PLAN_DEBATE_REVIEW_OUTPUT_SCHEMA,
				schemaMode: "strict",
				enableLsp: false,
				enableIrc: false,
			}),
		);

		expect(policy.agent.model).toEqual(["@reviewer", "@slow"]);
		expect(policy.effectiveAgent.tools).toEqual(["read", "grep", "glob", "web_search"]);
		expect(policy.enableIrc).toBe(false);
		expect(policy.schema).toEqual({
			schema: PLAN_DEBATE_REVIEW_OUTPUT_SCHEMA,
			source: "caller",
			mode: "strict",
			outputSchemaOverridesAgent: true,
		});
	});

	it("preserves raw cyber chains while descendants restore the root compaction policy", () => {
		const approved = `${MODEL.provider}/${MODEL.id}`;
		const rawChain = `openai/gpt-4o,${approved}`;
		const parent = Settings.isolated({
			modelRoles: { task: rawChain },
			cyberModels: [approved],
			"compaction.thresholdPercent": 75,
			"compaction.thresholdTokens": -1,
			"compaction.modelThresholdsEnabled": true,
		});
		const allowlist = resolveCyberAllowlist(parent, [MODEL]);
		if (!allowlist) throw new Error("The test allowlist did not resolve.");
		parent.applyCyberRoles("test", allowlist);
		const child = executorModule.createSubagentSettings(
			parent,
			executorModule.compactionThresholdSettings({ thresholdPercent: 40, thresholdTokens: -1 }),
		);
		const descendant = executorModule.createSubagentSettings(child);

		expect(child.getModelRole("task")).toBe(approved);
		expect(child.getRawModelRoles().task).toBe(rawChain);
		expect(cfgCompactionThresholdPercent.get(child)).toBe(40);
		expect(cfgCompactionModelThresholdsEnabled.get(child)).toBe(false);
		expect(descendant.getModelRole("task")).toBe(approved);
		expect(descendant.getRawModelRoles().task).toBe(rawChain);
		expect(cfgCompactionThresholdPercent.get(descendant)).toBe(75);
		expect(cfgCompactionModelThresholdsEnabled.get(descendant)).toBe(true);
		child.clearCyberRoles("parent", { operator: true });
		expect(child.getModelRole("task")).toBe(rawChain);
		expect(parent.getModelRole("task")).toBe(approved);
		expect(descendant.getModelRole("task")).toBe(approved);
	});

	it("rejects an ambiguous per-call selector instead of resolving it as the default role", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ config: { modelRoles: { definition: "openai/gpt-4o" } } });

		await expect(
			resolveEffectiveSubagentPolicy(request({ session: childSession, model: "default" })),
		).rejects.toThrow(/"@default"/);
		// The rule applies per pattern, not to the joined chain.
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: childSession, model: "openai/gpt-4o,default" })),
		).rejects.toThrow(/"@default"/);
	});

	it("rejects an ambiguous per-call selector carrying a thinking suffix", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ config: { modelRoles: { definition: "openai/gpt-4o" } } });

		for (const model of ["default:high", "DEFAULT:high", "inherit:low"]) {
			await expect(resolveEffectiveSubagentPolicy(request({ session: childSession, model }))).rejects.toThrow(
				/"@default"/,
			);
		}
	});

	it("fails a per-call selector that expands to nothing rather than silently demoting it", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ config: { modelRoles: { empty: "", definition: "openai/gpt-4o" } } });

		await expect(resolveEffectiveSubagentPolicy(request({ session: childSession, model: "@empty" }))).rejects.toThrow(
			/No available model matches `model`/,
		);
	});

	it("fails a per-call selector that matches no available model", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = session({ config: { modelRoles: { definition: "openai/gpt-4o" } } });
		const registry = { getAvailable: () => [MODEL] } as unknown as ToolSession["modelRegistry"];
		const withRegistry = { ...childSession, modelRegistry: registry } as ToolSession;

		await expect(
			resolveEffectiveSubagentPolicy(request({ session: withRegistry, model: "openai/does-not-exist" })),
		).rejects.toThrow(/No available model matches `model`/);

		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: withRegistry, model: "anthropic/claude-sonnet-4-5" }),
		);
		expect(policy.modelOverride).toEqual(["anthropic/claude-sonnet-4-5"]);
	});

	it("inherits the parent's active model for `@default`, not the configured default role", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = {
			...session({
				config: { modelRoles: { default: "openai/gpt-4o", definition: "anthropic/claude-sonnet-4-5" } },
			}),
			getActiveModelString: () => "zai/glm-5.2:high",
			getModelString: () => "openai/gpt-4o",
		} as ToolSession;

		const policy = await resolveEffectiveSubagentPolicy(request({ session: childSession, model: "@default" }));

		expect(policy.modelOverride).toEqual(["zai/glm-5.2:high"]);
		// The request still outranks the agent definition; it just resolves to inheritance.
		expect(policy.modelRole).toBeUndefined();
	});

	it.each(["reviewer", "plan-reviewer", "impl-reviewer"])(
		"lets an explicit request model override review plan mode for %s",
		async agentName => {
			mockDiscovery({ ...AGENT, name: agentName, model: ["@reviewer"] });
			const parent = {
				...session({
					config: { modelRoles: { plan: "p/plan", reviewer: "p/reviewer" } },
				}),
				getReviewPlan: () => true,
				getActiveModelString: () => "p/parent:high",
			} as ToolSession;
			cfgTaskAgentModelOverrides.override(parent.settings, { [agentName]: "p/saved" });

			for (const invocationKind of ["task", "eval"] as const) {
				const base = { session: parent, agent: agentName, invocationKind };
				const remapped = await resolveEffectiveSubagentPolicy(request(base));
				expect(remapped.modelOverride).toEqual(["p/plan"]);
				expect(remapped.modelRole).toBe("plan");

				const explicit = await resolveEffectiveSubagentPolicy(request({ ...base, model: "p/requested:low" }));
				expect(explicit.modelOverride).toEqual(["p/requested:low"]);
				expect(explicit.modelRole).toBeUndefined();
				expect(explicit.parentActiveModelPattern).toBeUndefined();

				const inherited = await resolveEffectiveSubagentPolicy(request({ ...base, model: "@default" }));
				expect(inherited.modelOverride).toEqual(["p/parent:high"]);
				expect(inherited.modelRole).toBeUndefined();
				expect(inherited.modelInheritsLiveThinkingLevel).toBe(true);
			}
		},
	);

	it("validates an explicit reviewer alias against the plan model while review plan mode is on", async () => {
		mockDiscovery();
		const plan = `${MODEL.provider}/${MODEL.id}`;
		const parent = {
			...session({ config: { modelRoles: { plan, reviewer: "unavailable/reviewer" } } }),
			getReviewPlan: () => true,
			modelRegistry: { getAvailable: () => [MODEL] },
		} as ToolSession;

		const policy = await resolveEffectiveSubagentPolicy(request({ session: parent, model: "@reviewer" }));
		expect(policy.modelOverride).toEqual([plan]);
		expect(policy.modelRole).toBe("plan");
		expect(policy.parentActiveModelPattern).toBeUndefined();
	});

	it("withholds the parent credential fallback from an explicit per-call model and marks inherited effort", async () => {
		mockDiscovery();
		const parent = "anthropic/claude-sonnet-4-5:high";
		const childSession = { ...session(), getActiveModelString: () => parent } as ToolSession;
		const dispatched = captureDispatch();

		for (const model of [
			"openai/gpt-4o",
			["openai/gpt-4o", "openai/gpt-4o-mini"],
			"@default",
			"@default:low",
			undefined,
		]) {
			await runStructuredSubagent(request({ session: childSession, model }));
		}

		expect(
			dispatched.map(options => [options.parentActiveModelPattern, options.modelInheritsLiveThinkingLevel ?? false]),
		).toEqual([
			// A requested model that cannot authenticate fails rather than running on the parent's.
			[undefined, false],
			[undefined, false],
			// `@default` names the parent; its live `:high` is inherited, not requested.
			[parent, true],
			[parent, false],
			// No selector: the agent inherits the session model and the #985 fallback stays.
			[parent, true],
		]);
	});

	it("admits mixed inherited requests when configured role candidates are unavailable", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const childSession = {
			...session({
				config: { modelRoles: { default: "openai/gpt-4o", smol: "openai/gpt-4o", definition: "openai/gpt-4o" } },
			}),
			getActiveModelString: () => "anthropic/claude-sonnet-4-5",
			getModelString: () => "openai/gpt-4o",
			modelRegistry: { getAvailable: () => [MODEL] },
		} as ToolSession;
		const policy = await resolveEffectiveSubagentPolicy(
			request({ session: childSession, model: "@default:high,@smol" }),
		);
		const selected = resolveModelOverride(
			normalizeModelPatternList(policy.modelOverride),
			{ getAvailable: () => [MODEL] },
			childSession.settings,
		);

		expect(selected.model).toBe(MODEL);
		expect(policy.modelRole).toBeUndefined();
	});
});

describe("per-call selector syntax", () => {
	it("rejects a comma-only selector instead of treating it as no selector", () => {
		expect(invalidModelSelectorReason(" , ", "The call")).toMatch(/invalid .*model/);
	});

	for (const model of [
		"anthropic/claude-sonnet-4-5:heigh",
		["anthropic/claude-sonnet-4-5:heigh", "anthropic/claude-sonnet-4-5"],
		"@default,anthropic/claude-sonnet-4-5:heigh",
	]) {
		it(`rejects an invalid thinking suffix instead of silently dropping it: ${JSON.stringify(model)}`, async () => {
			mockDiscovery();
			const childSession = {
				...session(),
				getActiveModelString: () => "anthropic/claude-sonnet-4-5",
				modelRegistry: { getAvailable: () => [MODEL] },
			} as ToolSession;
			await expect(resolveEffectiveSubagentPolicy(request({ session: childSession, model }))).rejects.toThrow(
				/Invalid thinking suffix/,
			);
		});
	}
});

describe("session upstream routing inheritance", () => {
	it("preserves @upstream provider pinning on inherited subagent models", async () => {
		const ROUTED = "openrouter/z-ai/glm-4.7@cerebras";
		const routedModel = parseModelPattern(ROUTED, [getBundledModel("openrouter", "z-ai/glm-4.7")!]).model;

		using dir = TempDir.createSync("omp-subagent-upstream-");
		const authStorage = await AuthStorage.create(dir.join("auth.db"));
		authStorage.keys.setRuntime("openrouter", "test-key");
		const { session: parentSession } = await sdkModule.createAgentSession({
			cwd: dir.path(),
			authStorage,
			settings: Settings.isolated({ "task.isolation.enabled": false }),
			sessionManager: SessionManager.inMemory(dir.path()),
			model: routedModel,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
		});

		try {
			const dispatched = captureDispatch({ agent: "task" });
			const taskResult = await parentSession.getToolByName("task")!.execute("call-1", {
				i: "run worker",
				context: "test",
				tasks: [{ name: "Worker", solutionSpace: "single", steps: ["do work"] }],
			});
			expect(taskResult.isError).toBeFalsy();
			const manager = parentSession.asyncJobManager;
			const job = manager?.getJob("Worker");
			if (!manager || !job) throw new Error("Worker was not scheduled");
			manager.acknowledgeDeliveries([job.id]);
			await job.promise;
			expect(job.status, job.errorText).toBe("completed");
			expect(dispatched).toHaveLength(1);
			const inherited = formatModelSelectorValue(ROUTED, parentSession.agent.state.thinkingLevel);
			expect(dispatched[0]).toMatchObject({ modelOverride: [inherited], parentActiveModelPattern: inherited });
		} finally {
			await parentSession.dispose();
		}
	});
});
