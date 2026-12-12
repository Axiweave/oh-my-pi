import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { FORK_API_KEY_REFUSAL } from "@oh-my-pi/pi-coding-agent/cli/fork-child";
import { cfgSpawnConfirm } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { cfgSpeckitAutoDefaultOnStartup } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { SPECKIT_PHASE_COMMANDS } from "@oh-my-pi/pi-coding-agent/modes/speckit-auto";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionWorktree from "@oh-my-pi/pi-coding-agent/session/session-worktree";
import * as siblingSpawn from "@oh-my-pi/pi-coding-agent/session/sibling-spawn";
import { createTools, type Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { SpawnSessionTool } from "@oh-my-pi/pi-coding-agent/tools/spawn-session";
import { isSpawnKickoff } from "@oh-my-pi/pi-coding-agent/modes/speckit-auto";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { saveEnv } from "./helpers/t-coding-agen-41";
import { initTheme } from "../src/ui/theme/service";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const realGit = vcs.git;

type Harness = { term: ModeTerminal; mode: InteractiveMode; session: AgentSession; cleanup: () => Promise<void> };

async function createHarness(term?: ModeTerminal): Promise<Harness> {
	resetSettingsForTest();
	const tempDir = TempDir.createSync("@pi-spawn-command-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	const settings = Settings.isolated({ "compaction.enabled": false });
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
	const initialTools = await createTools(
		{ cwd: tempDir.path(), hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*", settings },
		["read"],
	);
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: initialTools, messages: [] } }),
		sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
		settings,
		modelRegistry,
		toolRegistry: new Map<string, Tool>(initialTools.map(tool => [tool.name, tool] as const)),
		rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
	});
	const terminal = term ?? createModeTerminal();
	const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
	vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
	vi.spyOn(mode, "ensureWorkingRow").mockImplementation(() => {});

	vi.spyOn(vcs, "repo").mockReturnValue(null);
	vi.spyOn(vcs, "git").mockReturnValue(null);
	await mode.init({ suppressWelcomeIntro: true });
	return {
		term: terminal,
		mode,
		session,
		cleanup: async () => {
			mode.stop();
			await mode.shell.stop();
			terminal.dispose();
			await session.dispose();
			authStorage.close();
			await tempDir.remove();
			resetSettingsForTest();
		},
	};
}

/** Emit `agent_start` and wait until the session delivered it to subscribers. */
async function startRun(h: Harness): Promise<void> {
	const delivered = Promise.withResolvers<void>();
	const unsubscribe = h.session.subscribe(event => {
		if (event.type === "agent_start") delivered.resolve();
	});
	try {
		h.session.agent.emitExternalEvent({ type: "agent_start" });
		await delivered.promise;
	} finally {
		unsubscribe();
	}
}

/** Emit one agent event and wait until the session delivered it to subscribers. */
async function emit(h: Harness, event: Parameters<Agent["emitExternalEvent"]>[0]): Promise<void> {
	const delivered = Promise.withResolvers<void>();
	const unsubscribe = h.session.subscribe(e => {
		if (e.type === event.type) delivered.resolve();
	});
	try {
		h.session.agent.emitExternalEvent(event);
		await delivered.promise;
	} finally {
		unsubscribe();
	}
}

/** The hidden developer message that `/spawn` sends, as `isSpawnKickoff` sees it. */
const kickoffMessage = (request: string): AgentMessage =>
	({
		role: "developer",
		content: [{ type: "text", text: "kickoff" }],
		displayText: `/spawn ${request}`,
		userInitiated: true,
		synthetic: true,
		timestamp: Date.now(),
	}) as unknown as AgentMessage;

const assistantCalls = (...names: string[]): AgentMessage =>
	({
		role: "assistant",
		content: names.map((name, i) => ({ type: "toolCall", id: `call-${i}`, name, arguments: {} })),
	}) as unknown as AgentMessage;

const askResult = (isError: boolean): AgentMessage =>
	({
		role: "toolResult",
		toolCallId: "call-0",
		toolName: "ask",
		content: [],
		isError,
		timestamp: Date.now(),
	}) as unknown as AgentMessage;
const assistantText = { role: "assistant", content: [{ type: "text", text: "ok" }] } as unknown as AgentMessage;

describe("spawn: sessions per /spawn (FR-001) and the --api-key refusal (FR-020)", () => {
	let h: Harness | undefined;
	const env = { ZMX_SESSION: process.env.ZMX_SESSION, OMP_SPAWN_PARENT: process.env.OMP_SPAWN_PARENT };
	const argv = process.argv;
	const startFiles: string[] = [];

	beforeAll(() => {
		initTheme();
	});

	afterEach(async () => {
		await h?.cleanup();
		h = undefined;
		vi.restoreAllMocks();
		process.argv = argv;
		for (const file of startFiles.splice(0)) fs.rmSync(file, { force: true });
		for (const [name, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	async function spawnHarness(term?: ModeTerminal) {
		process.env.ZMX_SESSION = "oa-omp-spawncmd-abc123";
		delete process.env.OMP_SPAWN_PARENT;
		h = await createHarness(term);
		vi.spyOn(siblingSpawn, "zmxSessionExecutable").mockResolvedValue("omp");
		const announce = vi.spyOn(siblingSpawn, "writeSpawnAnnouncement").mockImplementation(() => {});
		const create = vi.spyOn(siblingSpawn, "createSibling").mockImplementation(async ({ startFile }) => {
			if (startFile) startFiles.push(startFile);
		});
		const handler = h.session.peekSpawnHandler();
		if (!handler) throw new Error("Expected the spawn handler after init");
		return { h, create, announce, handler };
	}

	it("parallel calls in one run each create a session", async () => {
		const { h, create, handler } = await spawnHarness();
		await startRun(h);

		await Promise.all([handler({ mode: "fresh", text: "first" }), handler({ mode: "fresh", text: "second" })]);

		const texts = create.mock.calls.map(([args]) => fs.readFileSync(args.startFile!, "utf8"));
		expect(texts.sort()).toEqual(["first", "second"]);
	});

	it("sends the start text only through the start file, and every failure shows once in A", async () => {
		const { h, create, handler } = await spawnHarness();
		const showError = vi.spyOn(h.mode, "showError").mockImplementation(() => {});
		const text = 'Run the checks.\n<file name="x">\n"quoted" text';
		await startRun(h);
		await handler({ mode: "fresh", text });
		const { argv, startFile } = create.mock.calls[0]![0];
		expect(argv.some(arg => arg.startsWith("@") || arg.includes("Run the checks"))).toBe(false);
		expect(fs.readFileSync(startFile!, "utf8")).toBe(text);

		create.mockImplementationOnce(async () => {
			throw new Error("zmx failed");
		});
		await startRun(h);
		await expect(handler({ mode: "fresh", text })).rejects.toThrow("zmx failed");
		const failedFile = create.mock.calls[1]![0].startFile!;
		expect(fs.existsSync(failedFile)).toBe(false);
		expect(showError.mock.calls).toEqual([["Spawn failed: zmx failed"]]);

		// A refusal before creation shows in A too, not only in the tool result.
		delete process.env.ZMX_SESSION;
		await startRun(h);
		await expect(handler({ mode: "fresh", text })).rejects.toThrow("spawn needs a zmx session");
		expect(showError.mock.calls.at(-1)).toEqual(["Spawn failed: spawn needs a zmx session"]);
		expect(showError).toHaveBeenCalledTimes(2);
		expect(create).toHaveBeenCalledTimes(2);
	});

	it("speckit follows the commands of B's directory: plain without /speckit.specify, no speckit-auto without every phase", async () => {
		// Discovery also reads user commands from the home and active agent directories.
		using home = TempDir.createSync("@pi-spawn-home-");
		using _env = { [Symbol.dispose]: saveEnv(["HOME", "USERPROFILE"]) };
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		process.env.HOME = home.path();
		process.env.USERPROFILE = home.path();
		vi.spyOn(os, "homedir").mockReturnValue(home.path());
		setAgentDir(home.join(".omp", "agent"));

		const { h, create, handler } = await spawnHarness();
		using bare = TempDir.createSync("@pi-spawn-bare-");
		using kit = TempDir.createSync("@pi-spawn-kit-");
		using partial = TempDir.createSync("@pi-spawn-partial-");
		const install = (dir: string, phases: readonly string[]) => {
			fs.mkdirSync(path.join(dir, ".omp", "commands"), { recursive: true });
			for (const phase of phases) {
				fs.writeFileSync(path.join(dir, ".omp", "commands", `speckit.${phase}.md`), "Run: $ARGUMENTS\n");
			}
		};
		install(kit.path(), SPECKIT_PHASE_COMMANDS);
		// spec-kit without converge: B still specifies, but speckit-auto cannot run, and A says so.
		install(
			partial.path(),
			SPECKIT_PHASE_COMMANDS.filter(phase => phase !== "converge"),
		);
		const spawn = async (cwd?: string) => {
			await startRun(h);
			const result = await handler({ mode: "fresh", text: "billing retry", speckit: true, cwd });
			const call = create.mock.calls.at(-1)![0];
			const scope = call.argv.filter(arg => arg.startsWith("--speckit-auto"));
			return { result, start: fs.readFileSync(call.startFile!, "utf8"), scope };
		};
		const skipped = (dir: string) => `; spec-kit skipped: no /speckit.specify in ${dir}`;
		// A stale launch flag of A never reaches B; only the spawn's own scope does.
		process.argv = [...argv.slice(0, 2), "--speckit-auto", "tasks"];

		// A without the command, B in A's directory: plain start, no speckit-auto.
		const plain = await spawn();
		expect(plain).toMatchObject({ start: "billing retry", scope: [] });
		expect(plain.result).toEndWith(skipped(h.session.sessionManager.getCwd()));

		// The check reads B's directory, not A's, both ways. With the default off, B runs every phase.
		expect(await spawn(kit.path())).toMatchObject({
			start: "/speckit.specify billing retry",
			scope: ["--speckit-auto=full"],
		});
		for (const phase of SPECKIT_PHASE_COMMANDS) h.mode.fileSlashCommands.add(`speckit.${phase}`);
		const bareRun = await spawn(bare.path());
		expect(bareRun).toMatchObject({ start: "billing retry", scope: [] });
		expect(bareRun.result).toEndWith(skipped(bare.path()));
		expect(await spawn()).toMatchObject({ start: "/speckit.specify billing retry", scope: ["--speckit-auto=full"] });
		const partialRun = await spawn(partial.path());
		expect(partialRun).toMatchObject({ start: "/speckit.specify billing retry", scope: [] });
		expect(partialRun.result).toEndWith(`; speckit-auto skipped: no /speckit.converge in ${partial.path()}`);

		// A configured scope carries over.
		cfgSpeckitAutoDefaultOnStartup.override(h.session.settings, "tasks");
		expect(await spawn()).toMatchObject({ scope: ["--speckit-auto=tasks"] });
	});

	it("a spec-kit handoff_summary gets the feature-description focus; a plain one keeps the bare focus", async () => {
		const { h, create, handler } = await spawnHarness();
		h.mode.fileSlashCommands.add("speckit.specify");
		const generate = vi
			.spyOn(h.session, "generateHandoffDocument")
			.mockResolvedValue({ document: "## Goal\nretry billing" } as never);
		const spawn = async (speckit?: boolean) => {
			await startRun(h);
			await handler({ mode: "handoff_summary", text: "billing retry", speckit });
			return fs.readFileSync(create.mock.calls.at(-1)![0].startFile!, "utf8");
		};

		expect(await spawn(true)).toBe("/speckit.specify ## Goal\nretry billing");
		const focus = generate.mock.calls[0]![0]!;
		expect(focus).not.toBe("billing retry");
		expect(focus).toContain("billing retry");

		expect(await spawn()).toBe("## Goal\nretry billing");
		expect(generate.mock.calls[1]![0]).toBe("billing retry");
	});

	it("a /spawn window stays open for its whole run and frees the next /spawn at agent_end (SC-006)", async () => {
		const { h, create, handler } = await spawnHarness();
		vi.spyOn(h.session, "prompt").mockResolvedValue(true);
		expect(await h.mode.handleSpawnCommand("two sessions")).toBe(true);
		const kickoff = kickoffMessage("two sessions");
		await startRun(h);
		await emit(h, { type: "message_start", message: kickoff });
		await handler({ mode: "fresh", text: "first" });
		await handler({ mode: "fresh", text: "second" });

		expect(create).toHaveBeenCalledTimes(2);
		expect(h.session.isSpawnWindowOpen()).toBe(true);
		expect(await h.mode.handleSpawnCommand("another")).toBe(false);

		await emit(h, { type: "agent_end", messages: [kickoff, assistantCalls("spawn_session", "spawn_session")] });
		expect(h.session.isSpawnWindowOpen()).toBe(false);
		expect(await h.mode.handleSpawnCommand("another")).toBe(true);
	});

	it("a /spawn while another /spawn window is open is refused, and the first window stays open", async () => {
		const { h, create, handler } = await spawnHarness();
		const promptSpy = vi.spyOn(h.session, "prompt").mockResolvedValue(true);
		const followUp = vi.spyOn(h.session, "followUp").mockResolvedValue();
		const warning = vi.spyOn(h.mode, "showWarning");
		expect(await h.mode.handleSpawnCommand("first session")).toBe(true);

		expect(await h.mode.handleSpawnCommand("second session")).toBe(false);
		expect(warning).toHaveBeenCalledWith("A /spawn is already running. Wait for it to finish.");
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(followUp).not.toHaveBeenCalled();

		await startRun(h);
		await handler({ mode: "fresh", text: "first" });
		expect(create).toHaveBeenCalledTimes(1);
		expect(h.session.isSpawnWindowOpen()).toBe(true);
	});

	it("only calls after the kickoff decide the close: an earlier ask does not keep the window open (FR-015)", async () => {
		const { h } = await spawnHarness();
		vi.spyOn(h.session, "prompt").mockResolvedValue(true);
		const kickoff = kickoffMessage("x");

		expect(await h.mode.handleSpawnCommand("x")).toBe(true);
		await emit(h, { type: "message_start", message: kickoff });
		await emit(h, { type: "agent_end", messages: [assistantCalls("ask"), kickoff, assistantCalls("read")] });
		expect(h.session.isSpawnWindowOpen()).toBe(false);

		// A cancelled ask after the kickoff keeps the window for the reply run.
		expect(await h.mode.handleSpawnCommand("x")).toBe(true);
		await emit(h, { type: "message_start", message: kickoff });
		await emit(h, {
			type: "agent_end",
			messages: [assistantCalls("spawn_session"), kickoff, assistantCalls("ask"), askResult(true)],
		});
		expect(h.session.isSpawnWindowOpen()).toBe(true);
		await emit(h, { type: "agent_end", messages: [] });
		expect(h.session.isSpawnWindowOpen()).toBe(false);

		// An answered ask followed by a text-only reply ends the /spawn: the next one is accepted.
		expect(await h.mode.handleSpawnCommand("x")).toBe(true);
		await emit(h, { type: "message_start", message: kickoff });
		await emit(h, { type: "agent_end", messages: [kickoff, assistantCalls("ask"), askResult(false), assistantText] });
		expect(h.session.isSpawnWindowOpen()).toBe(false);
		expect(await h.mode.handleSpawnCommand("x")).toBe(true);
	});

	it("a queued kickoff keeps the window open until it runs; a dropped one frees it", async () => {
		const { h } = await spawnHarness();
		Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
		expect(await h.mode.handleSpawnCommand("queued")).toBe(true);
		expect(h.session.agent.peekFollowUpQueue().some(isSpawnKickoff)).toBe(true);

		// The session publishes agent_end only after the stream stops.
		Reflect.deleteProperty(h.session, "isStreaming");
		// The run that was in progress ends without the kickoff; it had spawned before.
		await emit(h, { type: "agent_end", messages: [assistantCalls("spawn_session")] });
		expect(h.session.isSpawnWindowOpen()).toBe(true);

		h.session.agent.clearFollowUpQueue();
		await emit(h, { type: "agent_end", messages: [] });
		expect(h.session.isSpawnWindowOpen()).toBe(false);
		vi.spyOn(h.session, "prompt").mockResolvedValue(true);
		expect(await h.mode.handleSpawnCommand("again")).toBe(true);
	});

	for (const during of ["model call", "tool"] as const) {
		it(`an interrupt during a ${during} before the queued kickoff starts puts /spawn back in the editor; the next prompt does not spawn`, async () => {
			const { h } = await spawnHarness();
			const started = Promise.withResolvers<void>();
			const waitForAbort = async (signal?: AbortSignal) => {
				started.resolve();
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
			};
			const schema = type({});
			const pause: AgentTool<typeof schema> = {
				name: "pause",
				label: "Pause",
				description: "Wait for an abort",
				parameters: schema,
				async execute(_id, _params, signal) {
					await waitForAbort(signal);
					return { content: [{ type: "text", text: "stopped" }], details: {} };
				},
			};
			const mock = createMockModel({
				responses: [
					during === "tool"
						? { content: [{ type: "toolCall", id: "pause-1", name: "pause", arguments: {} }] }
						: async (_context, options) => {
								await waitForAbort(options?.signal);
								return { content: ["stopped"] };
							},
					{ content: ["hi"] },
					{ content: ["hi"] },
				],
			});
			h.session.agent.streamFn = mock.stream;
			h.session.agent.setTools([...h.session.agent.state.tools, pause]);
			h.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
			const run = h.session.prompt("long work");
			await started.promise;
			expect(await h.mode.handleSpawnCommand("late request")).toBe(true);
			expect(h.session.agent.peekFollowUpQueue().some(isSpawnKickoff)).toBe(true);

			// Esc in loop mode aborts and keeps the queue.
			await h.session.abort({ reason: USER_INTERRUPT_LABEL });
			await run;
			await h.session.waitForIdle();
			expect(h.session.isSpawnWindowOpen()).toBe(false);
			expect(h.session.agent.peekFollowUpQueue().some(isSpawnKickoff)).toBe(false);
			expect(h.mode.composer.text()).toBe("/spawn late request");

			await h.session.prompt("hello");
			await h.session.waitForIdle();
			expect(h.session.messages.some(isSpawnKickoff)).toBe(false);
			expect(h.session.getLastAssistantMessage()?.content).toEqual([
				expect.objectContaining({ type: "text", text: "hi" }),
			]);
		});
	}

	it("a kickoff queued after its run ended frees the next /spawn and goes back to the editor", async () => {
		const { h } = await spawnHarness();
		Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
		const warning = vi.spyOn(h.mode, "showWarning");
		expect(await h.mode.handleSpawnCommand("first")).toBe(true);
		// While a run is live, the queued kickoff still runs: a second /spawn waits.
		expect(await h.mode.handleSpawnCommand("too early")).toBe(false);
		expect(warning).toHaveBeenCalledTimes(1);
		Reflect.deleteProperty(h.session, "isStreaming");

		const promptSpy = vi.spyOn(h.session, "prompt").mockResolvedValue(true);
		expect(await h.mode.handleSpawnCommand("second")).toBe(true);
		expect(warning).toHaveBeenCalledTimes(1);
		expect(promptSpy.mock.calls[0]![1]).toMatchObject({ displayText: "/spawn second" });
		expect(h.session.agent.peekFollowUpQueue().some(isSpawnKickoff)).toBe(false);
		expect(h.mode.composer.text()).toBe("/spawn first");
	});

	it("an agent_end while the kickoff is still being sent keeps the window open", async () => {
		const { h } = await spawnHarness();
		const sent = Promise.withResolvers<void>();
		Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
		const sending = Promise.withResolvers<void>();
		vi.spyOn(h.session, "followUp").mockImplementation(() => {
			sending.resolve();
			return sent.promise;
		});
		const started = h.mode.handleSpawnCommand("slow");
		await sending.promise;

		Reflect.deleteProperty(h.session, "isStreaming");
		await emit(h, { type: "agent_end", messages: [] });
		expect(h.session.isSpawnWindowOpen()).toBe(true);
		sent.resolve();
		expect(await started).toBe(true);
		expect(h.session.isSpawnWindowOpen()).toBe(true);
	});

	describe("overview (mode plan)", () => {
		it("an approved overview covers its tasks; a call beyond them asks again", async () => {
			const { h, create, handler } = await spawnHarness();
			cfgSpawnConfirm.set(h.session.settings, true);
			const confirm = vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(true);
			await startRun(h);

			expect(await handler({ mode: "plan", tasks: ["A: fresh", "B: fresh"] })).toBe("Approved: spawn the 2 tasks.");
			await expect(handler({ mode: "plan", tasks: ["A", "B"] })).rejects.toThrow("already showed");
			for (const text of ["a", "b", "c"]) await handler({ mode: "fresh", text });

			expect(confirm.mock.calls.map(([title]) => title)).toEqual(["Spawn these 2 sessions?", "Spawn this session?"]);
			expect(create).toHaveBeenCalledTimes(3);
		});

		it("a declined overview spawns nothing", async () => {
			const { h, create, handler } = await spawnHarness();
			cfgSpawnConfirm.set(h.session.settings, true);
			vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(false);
			await startRun(h);

			expect(await handler({ mode: "plan", tasks: ["A", "B"] })).toBe("Overview declined: spawn nothing.");
			await expect(handler({ mode: "fresh", text: "a" })).rejects.toThrow("declined");
			expect(create).not.toHaveBeenCalled();
		});

		it("with spawn.confirm off, shows no dialog", async () => {
			const { h, create, handler } = await spawnHarness();
			cfgSpawnConfirm.set(h.session.settings, false);
			const confirm = vi.spyOn(h.mode, "showHookConfirm");
			await startRun(h);

			expect(await handler({ mode: "plan", tasks: ["A", "B"] })).toContain("spawn.confirm is off");
			await handler({ mode: "fresh", text: "a" });
			expect(confirm).not.toHaveBeenCalled();
			expect(create).toHaveBeenCalledTimes(1);
		});

		it.each([
			[{ mode: "plan", tasks: ["only one"] }],
			[{ mode: "plan", tasks: ["A", " "] }],
			[{ mode: "plan", tasks: ["A", "B"], text: "x" }],
			[{ mode: "plan", tasks: ["A", "B"], new_worktree: true }],
			[{ mode: "fresh", text: "x", new_worktree: true }],
			[{ mode: "fresh", text: "x", new_worktree: true, branch: " " }],
			[{ mode: "fresh", text: "x", tasks: ["A", "B"] }],
		] as const)("the tool refuses %j", async params => {
			const { h, handler } = await spawnHarness();
			const tool = new SpawnSessionTool({ peekSpawnHandler: () => handler } as never);
			await expect(tool.execute("call", params as never)).rejects.toThrow();
			expect(h.session.isSpawnWindowOpen()).toBe(false);
		});
	});

	it("a taken spawn branch gets the next free -N suffix", async () => {
		const { h, handler } = await spawnHarness();
		using repo = TempDir.createSync("@pi-spawn-branch-");
		await $`git init -q && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init && git branch feat/eng-1-x && git branch feat/eng-1-x-2`
			.cwd(repo.path())
			.quiet();
		vi.spyOn(vcs, "git").mockImplementation(realGit);
		vi.spyOn(h.session.sessionManager, "getCwd").mockReturnValue(repo.path());
		const branches: string[] = [];
		vi.spyOn(sessionWorktree, "createSessionWorktree").mockImplementation(async (cwd, _settings, branch) => {
			branches.push(branch);
			return { path: cwd, branch, sourceCwd: cwd, baseCommit: "0", keptChanges: true };
		});
		await startRun(h);
		await handler({ mode: "fresh", text: "a", new_worktree: true, branch: "feat/eng-1-x" });
		await handler({ mode: "fresh", text: "b", new_worktree: true, branch: "feat/eng-1-y" });
		expect(branches).toEqual(["feat/eng-1-x-3", "feat/eng-1-y"]);
	});

	it("a parent started with --api-key spawns nothing and names the reason", async () => {
		const { h, create, handler } = await spawnHarness();
		const promptSpy = vi.spyOn(h.session, "prompt").mockResolvedValue(true);
		const error = vi.spyOn(h.mode, "showError");
		process.argv = [...argv.slice(0, 2), "--api-key", "sk-test-secret"];

		expect(await h.mode.handleSpawnCommand("start a session")).toBe(false);
		expect(error).toHaveBeenCalledWith(FORK_API_KEY_REFUSAL);
		expect(promptSpy).not.toHaveBeenCalled();
		await startRun(h);
		await expect(handler({ mode: "fresh", text: "work" })).rejects.toThrow(FORK_API_KEY_REFUSAL);
		expect(create).not.toHaveBeenCalled();
	});

	// The child of a master session is a plain session the user steers, and Emacs must not move the focus to it.
	for (const master of [false, true]) {
		it(`a spawn from a parent ${master ? "in" : "not in"} master mode drops --master and ${master ? "adds" : "omits"} oa-origin=master`, async () => {
			const { h, create, handler } = await spawnHarness();
			process.argv = [...argv.slice(0, 2), "--master"];
			h.mode.masterModeEnabled = master;
			await startRun(h);
			await handler({ mode: "fresh", text: "work" });
			const { argv: childArgv, labels } = create.mock.calls[0]![0];
			expect(childArgv).not.toContain("--master");
			expect(labels).toEqual(
				master
					? { "oa-parent": "oa-omp-spawncmd-abc123", "oa-origin": "master" }
					: { "oa-parent": "oa-omp-spawncmd-abc123" },
			);
		});
	}

	// The child starts on the parent's live model profile, not the config's startup one or a stale
	// launch flag. An empty value tells a child of a parent with no live profile to install none.
	for (const live of [undefined, "fable"]) {
		it(`a spawn from a parent on ${live ?? "no"} model profile passes --model-profile=${live ?? ""}`, async () => {
			const { h, create, handler } = await spawnHarness();
			process.argv = [...argv.slice(0, 2), "--model-profile", "opus"];
			Object.defineProperty(h.session, "activeModelProfile", { get: () => live, configurable: true });
			await startRun(h);
			await handler({ mode: "fresh", text: "work" });
			const { argv: childArgv } = create.mock.calls[0]![0];
			expect(childArgv.filter(arg => arg.startsWith("--model-profile"))).toEqual([`--model-profile=${live ?? ""}`]);
			expect(childArgv).not.toContain("opus");
		});
	}

	describe("/fork spawn", () => {
		/** A spawn harness whose A has a saved session file, so fork mode has something to copy. */
		async function forkHarness(term?: ModeTerminal) {
			const spawn = await spawnHarness(term);
			const manager = spawn.h.session.sessionManager;
			manager.appendMessage({ role: "user", content: "keep this context", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile();
			// Without a file every case below would only test the "no saved conversation" refusal.
			expect(file !== undefined && fs.existsSync(file)).toBe(true);
			const prompt = vi.spyOn(spawn.h.session, "prompt").mockResolvedValue(true);
			const followUp = vi.spyOn(spawn.h.session, "followUp").mockResolvedValue();
			const showError = vi.spyOn(spawn.h.mode, "showError").mockImplementation(() => {});
			const showStatus = vi.spyOn(spawn.h.mode, "showStatus").mockImplementation(() => {});
			return { ...spawn, file: file!, prompt, followUp, showError, showStatus };
		}

		it("creates one pure fork of A with no model turn and no new message", async () => {
			const { h, create, announce, file, prompt, followUp, showError, showStatus } = await forkHarness();
			const transcript = fs.readFileSync(file, "utf8");
			const messages = h.session.messages.length;

			await h.mode.handleForkSpawnCommand();

			expect(showError).not.toHaveBeenCalled();
			expect(create).toHaveBeenCalledTimes(1);
			const { name, argv, labels, startFile, publishState } = create.mock.calls[0]![0];
			expect(argv.slice(-2)).toEqual(["--fork", path.resolve(file)]);
			expect(startFile).toBeUndefined();
			expect(labels).toEqual({ "oa-parent": "oa-omp-spawncmd-abc123" });
			// A Sibling Session publishes its state through oa-parent, not OMP_PUBLISH_STATE.
			expect(publishState).toBe(false);
			expect(name.startsWith("oa-omp-")).toBe(true);
			expect(announce.mock.calls).toEqual([[name]]);
			expect(showStatus.mock.calls).toEqual([[`Spawned ${name}`]]);
			expect(prompt).not.toHaveBeenCalled();
			expect(followUp).not.toHaveBeenCalled();
			expect(h.session.messages.length).toBe(messages);
			expect(fs.readFileSync(file, "utf8")).toBe(transcript);
			expect(h.session.isSpawnWindowOpen()).toBe(false);
		});

		it("ignores spawn.confirm", async () => {
			const { h, create } = await forkHarness();
			cfgSpawnConfirm.set(h.session.settings, true);
			const confirm = vi.spyOn(h.mode, "showHookConfirm");
			await h.mode.handleForkSpawnCommand();
			expect(confirm).not.toHaveBeenCalled();
			expect(create).toHaveBeenCalledTimes(1);
		});

		it("outside zmx creates nothing and names the reason", async () => {
			const { h, create, showError } = await forkHarness();
			delete process.env.ZMX_SESSION;
			await h.mode.handleForkSpawnCommand();
			expect(create).not.toHaveBeenCalled();
			expect(showError.mock.calls).toEqual([["Spawn failed: spawn needs a zmx session"]]);
		});

		it("leaves an open /spawn window and its spawn slot alone", async () => {
			const { h, create, handler } = await forkHarness();
			expect(await h.mode.handleSpawnCommand("x")).toBe(true);
			await h.mode.handleForkSpawnCommand();
			expect(create).toHaveBeenCalledTimes(1);
			expect(h.session.isSpawnWindowOpen()).toBe(true);
			await handler({ mode: "fresh", text: "the /spawn session" });
			expect(create).toHaveBeenCalledTimes(2);
		});

		it.each([
			[false, 0],
			[true, 1],
		])("during a turn asks first; answer %p creates %p sessions", async (answer, sessions) => {
			const { h, create } = await forkHarness();
			Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
			const confirm = vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(answer);
			await h.mode.handleForkSpawnCommand();
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(confirm.mock.calls[0]![0]).toBe("Fork while a response is running?");
			expect(create).toHaveBeenCalledTimes(sessions);
			Reflect.deleteProperty(h.session, "isStreaming");
		});

		describe("IDE fork request", () => {
			const packet = "\x1b_pi:action;fork-spawn\x1b\\";

			/**
			 * The packet path starts the fork without awaiting it. Spy on the call so a
			 * test awaits the fork itself; a dialog refusal runs synchronously.
			 */
			function watchForks(h: Harness) {
				const run = vi.spyOn(h.mode, "handleForkSpawnCommand");
				return { run, settled: () => Promise.all(run.mock.results.map(result => result.value)) };
			}

			it("forks during a turn without the busy-turn question", async () => {
				const { h, create } = await forkHarness();
				Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
				const confirm = vi.spyOn(h.mode, "showHookConfirm");
				const forks = watchForks(h);
				h.term.feed(packet);
				expect(forks.run.mock.calls).toEqual([[false]]);
				await forks.settled();
				expect(create).toHaveBeenCalledTimes(1);
				expect(confirm).not.toHaveBeenCalled();
				Reflect.deleteProperty(h.session, "isStreaming");
			});

			it("leaves the draft text and cursor unchanged", async () => {
				const { h, create } = await forkHarness();
				h.mode.composer.setDraft("draft text");
				const cursor = h.mode.composer.cursor();
				const forks = watchForks(h);
				h.term.feed(packet);
				await forks.settled();
				expect(create).toHaveBeenCalledTimes(1);
				expect(h.mode.composer.text()).toBe("draft text");
				expect(h.mode.composer.cursor()).toEqual(cursor);
			});

			it("an open dialog blocks the request with a warning", async () => {
				const { h, create } = await forkHarness();
				vi.spyOn(h.mode.shell.overlays, "open").mockReturnValue(true);
				const warning = vi.spyOn(h.mode, "showWarning").mockImplementation(() => {});
				const forks = watchForks(h);
				h.term.feed(packet);
				expect(warning.mock.calls).toEqual([["Fork request ignored: close the open dialog first."]]);
				expect(forks.run).not.toHaveBeenCalled();
				expect(create).not.toHaveBeenCalled();
			});

			it("an open /spawn window does not block the request", async () => {
				const { h, create } = await forkHarness();
				expect(await h.mode.handleSpawnCommand("x")).toBe(true);
				const forks = watchForks(h);
				h.term.feed(packet);
				await forks.settled();
				expect(create).toHaveBeenCalledTimes(1);
				expect(h.session.isSpawnWindowOpen()).toBe(true);
			});

			it("two packets back to back create two sessions with different names", async () => {
				const { h, create } = await forkHarness();
				const forks = watchForks(h);
				h.term.feed(packet);
				h.term.feed(packet);
				await forks.settled();
				expect(create).toHaveBeenCalledTimes(2);
				const [first, second] = create.mock.calls.map(([args]) => args.name);
				expect(first).not.toBe(second);
			});

			it("works through a Composer that was started before InteractiveMode adopted it", async () => {
				const term = createModeTerminal({ columns: 80, rows: 24 });
				await term.start();
				const { h, create } = await forkHarness(term);
				const forks = watchForks(h);
				term.feed(packet);
				await forks.settled();
				expect(create).toHaveBeenCalledTimes(1);
			});
		});
	});
});
