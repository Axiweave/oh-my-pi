import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DeveloperMessage, ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as ideState from "@oh-my-pi/pi-coding-agent/mcp/ide-state";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	cfgCompletionNotify,
	cfgErrorNotify,
	cfgSpeckitAutoDefaultOnStartup,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgPlanDefaultOnStartup, cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import * as speckitAuto from "@oh-my-pi/pi-coding-agent/modes/speckit-auto";
import type { SpeckitVerdict } from "@oh-my-pi/pi-coding-agent/modes/speckit-auto";
import type { InteractiveModeInitOptions, SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/launch-completion";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type CustomMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import * as terminal from "@oh-my-pi/pi-tui/driver/session";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { initTheme } from "../src/ui/theme/service";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const PHASE_COMMANDS = speckitAuto.SPECKIT_PHASE_COMMANDS.map(phase => `speckit.${phase}`);
const CLEAN: SpeckitVerdict = { next: "advance" };
const ASKS: SpeckitVerdict = { next: "ask" };
const IMAGE: ImageContent = { type: "image", data: "", mimeType: "image/png" };
const ORIGINAL_WARP_PROTOCOL = process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;

async function flush(): Promise<void> {
	for (let index = 0; index < 20; index++) await Promise.resolve();
}

describe("InteractiveMode speckit-auto mode", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let jobs: AsyncJobManager;
	let mode: InteractiveMode;
	let classify: Mock<typeof speckitAuto.classifySpeckitTurn>;
	let notify: Mock<typeof terminal.notifyTerminal>;
	let reply: AssistantMessage | undefined;
	let clock: number;
	let submitted: SubmittedUserInput[];
	let term: ModeTerminal;

	beforeAll(async () => {
		initTheme();
		tempDir = TempDir.createSync("@pi-speckit-auto-mode-");
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage);
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
		cfgCompletionNotify.override(settings, "on");
		cfgErrorNotify.override(settings, "on");
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		jobs = new AsyncJobManager({});
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({}),
			modelRegistry,
			asyncJobManager: jobs,
		});
		term = createModeTerminal();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, new EventBus(), term.frame);
		classify = vi.spyOn(speckitAuto, "classifySpeckitTurn").mockResolvedValue(CLEAN);
		notify = vi.spyOn(terminal, "notifyTerminal").mockImplementation(() => {});
		reply = undefined;
		clock = 1_000;
		submitted = [];
	});

	afterEach(async () => {
		vi.useRealTimers();
		mode.cancelPendingSubmission();
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await session.dispose();
		await jobs.dispose();
		vi.restoreAllMocks();
		resetSettingsForTest();
		if (ORIGINAL_WARP_PROTOCOL === undefined) delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
		else process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = ORIGINAL_WARP_PROTOCOL;
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** Starts the mode UI with every phase command installed; fake timers from here on. */
	async function start(options: InteractiveModeInitOptions = {}): Promise<void> {
		await mode.init({ suppressWelcomeIntro: true, ...options });
		mode.fileSlashCommands = new Set(PHASE_COMMANDS);

		vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
		vi.spyOn(mode, "ensureWorkingRow").mockImplementation(() => {});
		vi.spyOn(session, "getLastAssistantMessage").mockImplementation(() => reply);
		vi.useFakeTimers();
	}

	/** The main loop waits for the next input, which arms the tick. */
	function waitForInput(): void {
		void mode.getUserInput().then(input => submitted.push(input));
	}

	async function turnStarts(text: string): Promise<void> {
		const message: UserMessage = {
			role: "user",
			content: [{ type: "text", text }],
			timestamp: ++clock,
			...(text.startsWith("/") ? { promptTemplateInput: text } : {}),
		};
		session.agent.emitExternalEvent({ type: "message_start", message });
		await flush();
	}

	/** The running turn settles with a new reply that the check reads as `verdict`. */
	function turnSettles(verdict: SpeckitVerdict = CLEAN, stopReason: AssistantMessage["stopReason"] = "stop"): void {
		classify.mockResolvedValue(verdict);
		reply = { ...createAssistantMessage("done"), stopReason, timestamp: ++clock };
		waitForInput();
	}

	/** The main loop runs a submission the mode made: its turn starts, then the submit finishes. */
	async function ownTurnRuns(input: SubmittedUserInput): Promise<void> {
		mode.markPendingSubmissionStarted(input);
		await turnStarts(input.text);
		mode.finishPendingSubmission(input);
	}

	async function tick(count = 1): Promise<void> {
		for (let index = 0; index < count; index++) {
			vi.advanceTimersByTime(800);
			await flush();
		}
	}

	async function startRun(command: string): Promise<void> {
		mode.toggleSpeckitAutoMode();
		await turnStarts(command);
	}

	const texts = (): string[] => submitted.map(input => input.text);

	function saved(): speckitAuto.SpeckitAutoState | undefined {
		const entry = session.sessionManager
			.getBranch()
			.findLast(candidate => candidate.type === "custom" && candidate.customType === speckitAuto.SPECKIT_AUTO_ENTRY);
		return speckitAuto.parseSpeckitAutoState(entry?.type === "custom" ? entry.data : undefined);
	}

	/** The state the status segment shows. */
	const statusState = (): string | undefined => mode.statusLine.facts().speckitAuto?.state;

	/** Writes `messages` to the session file, then reloads that session as `/resume` does. */
	async function reload(...messages: Parameters<SessionManager["appendMessage"]>[0][]): Promise<void> {
		for (const message of messages) session.sessionManager.appendMessage(message);
		await session.sessionManager.flush();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const file = session.sessionFile;
		if (!file) throw new Error("Expected a session file");
		await session.switchSession(file);
	}

	const userText = (text: string): UserMessage => ({
		role: "user",
		content: [{ type: "text", text }],
		timestamp: ++clock,
		...(text.startsWith("/") ? { promptTemplateInput: text } : {}),
	});

	function setStreaming(value: () => boolean): void {
		Object.defineProperty(session, "isStreaming", { configurable: true, get: value });
	}

	/** A synthetic agent_start blocks the phase check until the session closes the run. */
	async function endAgentRun(): Promise<void> {
		session.agent.emitExternalEvent({ type: "agent_end", messages: [] });
		await session.waitForRunEnd();
	}

	/** omp opens a turn with its own custom message; the check reads only that turn's reply as `verdict`. */
	async function ompTurnRuns(customType: string, verdict: SpeckitVerdict): Promise<AssistantMessage> {
		session.agent.emitExternalEvent({ type: "agent_start" });
		const opener: CustomMessage = {
			role: "custom",
			customType,
			content: "Note for the agent.",
			display: true,
			attribution: "agent",
			timestamp: ++clock,
		};
		session.agent.emitExternalEvent({ type: "message_start", message: opener });
		await flush();
		const sideReply: AssistantMessage = {
			...createAssistantMessage("noted"),
			stopReason: "stop",
			timestamp: ++clock,
		};
		classify.mockImplementation(async (_phase, message) => (message === sideReply ? verdict : CLEAN));
		reply = sideReply;
		return sideReply;
	}

	it("cancels a pending phase check before shutdown yields to exit planning", async () => {
		await start();
		await startRun("/speckit.plan");
		turnSettles();
		const decision = Promise.withResolvers<SpeckitVerdict>();
		classify.mockReturnValue(decision.promise);
		await tick();
		expect(classify).toHaveBeenCalledTimes(1);
		const signal = classify.mock.calls[0]?.[2].signal;
		expect(signal?.aborted).toBe(false);
		vi.spyOn(postmortem, "quit").mockResolvedValue();
		vi.useRealTimers();

		const closing = mode.shutdown();
		const abortedBeforeExitPlanning = signal?.aborted;
		decision.resolve(CLEAN);
		await flush();
		await closing;

		expect(abortedBeforeExitPlanning).toBe(true);
		expect(texts()).toEqual([]);
		expect(classify).toHaveBeenCalledTimes(1);
	});

	describe("start timing and the guard", () => {
		it("submits the successor one tick after the decision, not before", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();

			await tick();
			expect(classify).toHaveBeenCalledTimes(1);
			expect(submitted).toHaveLength(0);

			await tick();
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("in the tasks scope runs analyze, then ends the run and starts nothing", async () => {
			await start();
			mode.toggleSpeckitAutoMode();
			mode.toggleSpeckitAutoMode();
			expect(saved()).toMatchObject({ enabled: true, scope: "tasks" });
			expect(mode.statusLine.facts().speckitAuto).toMatchObject({ stopAfter: "analyze" });
			await turnStarts("/speckit.tasks");
			turnSettles();

			await tick(3);
			expect(texts()).toEqual(["/speckit.analyze"]);
			await ownTurnRuns(submitted[0]);
			turnSettles({ ...CLEAN, analyze: { critical: 0, high: 0 } });

			await tick(3);
			expect(classify).toHaveBeenCalledTimes(2);
			expect(texts()).toEqual(["/speckit.analyze"]);
			expect(saved()).toMatchObject({ enabled: true, scope: "tasks", run: undefined });
			expect(mode.getSpeckitAutoDescription()).toBe("Speckit auto: on to analyze (waiting)");

			mode.toggleSpeckitAutoMode();
			expect(saved()).toMatchObject({ enabled: false, scope: "full" });
		});

		it("in the tasks scope goes on to converge after the user starts implement", async () => {
			await start();
			mode.setSpeckitAutoMode("tasks");
			await turnStarts("/speckit.implement");
			expect(mode.statusLine.facts().speckitAuto).toMatchObject({ stopAfter: undefined });
			expect(mode.getSpeckitAutoDescription()).toBe("Speckit auto: on (implement)");
			turnSettles();

			await tick(3);
			expect(texts()).toEqual(["/speckit.converge"]);
		});

		it("in the tasks scope goes on to converge after the user types implement into a run held at analyze", async () => {
			await start();
			mode.setSpeckitAutoMode("tasks");
			await turnStarts("/speckit.analyze");
			turnSettles({ next: "unclear", analyze: "unreadable" });
			await tick(3);
			expect(saved()?.run).toMatchObject({
				phase: "analyze",
				hold: { reason: expect.stringContaining("cannot tell") },
			});

			await turnStarts("/speckit.implement");
			expect(saved()?.run).toMatchObject({ history: ["analyze", "implement"], editing: true });
			turnSettles();
			await tick(3);
			expect(texts()).toEqual(["/speckit.converge"]);
		});

		it("ends a user-started implement run at its check after a cycle to the tasks scope", async () => {
			await start();
			const shown = vi.spyOn(mode, "showStatus");
			mode.setSpeckitAutoMode("full");
			await turnStarts("/speckit.implement");
			mode.setSpeckitAutoMode("tasks");
			turnSettles();

			await tick(3);
			expect(classify).toHaveBeenCalledTimes(1);
			expect(texts()).toEqual([]);
			expect(saved()).toMatchObject({ enabled: true, scope: "tasks", run: undefined });
			expect(shown).toHaveBeenCalledWith(expect.stringContaining("run stopped after implement (tasks mode)."));
		});

		it("ends the run when the cycle to the tasks scope finds a parked start past analyze", async () => {
			await start();
			await startRun("/speckit.analyze");
			turnSettles({ ...CLEAN, analyze: { critical: 0, high: 0 } });
			await tick();
			expect(classify).toHaveBeenCalledTimes(1);

			mode.toggleSpeckitAutoMode();
			await tick(3);
			expect(texts()).toEqual([]);
			expect(saved()).toMatchObject({ enabled: true, scope: "tasks", run: undefined });
		});

		const guards: [string, () => () => void][] = [
			["streaming", () => flag("isStreaming")],
			["compacting", () => flag("isCompacting")],
			["retrying", () => flag("isRetrying")],
			[
				"queued message",
				() => {
					Object.defineProperty(session, "queuedMessageCount", { configurable: true, get: () => 1 });
					return () => Reflect.deleteProperty(session, "queuedMessageCount");
				},
			],
			[
				"pending async delivery",
				() => {
					const spy = vi.spyOn(session, "hasPendingAsyncDelivery").mockReturnValue(true);
					return () => spy.mockReturnValue(false);
				},
			],
			[
				"pending submission",
				() => {
					const input = mode.startPendingSubmission({ text: "typed by the user" });
					return () => mode.finishPendingSubmission(input);
				},
			],
			[
				"submit in flight",
				() => {
					mode.speckitSubmitInFlight = 1;
					return () => {
						mode.speckitSubmitInFlight = 0;
					};
				},
			],
			[
				"draft text",
				() => {
					mode.composer.setDraft("draft");
					return () => mode.composer.setDraft("");
				},
			],
			[
				"pending image",
				() => {
					mode.composer.attachImage(IMAGE);
					return () => {
						mode.composer.clearDraft({ recall: false });
					};
				},
			],
			[
				"open overlay",
				() => {
					const spy = vi.spyOn(mode.shell.overlays, "open").mockReturnValue(true);
					return () => spy.mockReturnValue(false);
				},
			],
		];

		function flag(name: "isStreaming" | "isCompacting" | "isRetrying"): () => void {
			Object.defineProperty(session, name, { configurable: true, get: () => true });
			return () => Reflect.deleteProperty(session, name);
		}

		for (const [name, block] of guards) {
			it(`holds a parked start while ${name} blocks, then submits it without a new check`, async () => {
				await start();
				await startRun("/speckit.plan");
				turnSettles();
				await tick();

				const clear = block();
				await tick(3);
				expect(submitted).toHaveLength(0);

				clear();
				await tick();
				expect(texts()).toEqual(["/speckit.tasks"]);
				expect(classify).toHaveBeenCalledTimes(1);
			});
		}

		it("drops a parked start when a user turn starts and decides again after that turn settles", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			await tick();

			await turnStarts("Also cover the CLI flags.");
			await tick(3);
			expect(submitted).toHaveLength(0);

			turnSettles();
			await tick(2);
			expect(texts()).toEqual(["/speckit.tasks"]);
			expect(classify).toHaveBeenCalledTimes(2);
		});

		it("holds for the user when clarify waits for an answer", async () => {
			await start();
			await startRun("/speckit.clarify");
			turnSettles(ASKS);
			await tick(3);

			expect(submitted).toHaveLength(0);
			expect(saved()?.run?.hold?.kind).toBe("user");
		});

		it("checks the user's reply to the phase's question as an answer, and other free text as a side request", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles(ASKS);
			await tick();
			expect(saved()?.run?.hold?.kind).toBe("user");

			await turnStarts("ok 1");
			turnSettles({ next: "unclear" });
			await tick();
			expect(classify.mock.calls.at(-1)?.[3]).toMatchObject({ request: "ok 1", answers: true });
			expect(saved()?.run?.hold?.kind).toBe("needs-you");

			// The run now holds on `needs-you`, not on a question, so the next free text is a side request.
			await turnStarts("commit this");
			turnSettles();
			await tick();
			expect(classify.mock.calls.at(-1)?.[3]).toMatchObject({ request: "commit this" });
			expect(classify.mock.calls.at(-1)?.[3]?.answers).toBeUndefined();
		});

		it("checks free text typed while paused after an answer as a side request on resume", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles(ASKS);
			await tick();
			await turnStarts("ok 1");
			turnSettles({ next: "unclear" });
			await tick();
			expect(saved()?.run?.answering).toBe(true);

			mode.pauseSpeckitAuto();
			await turnStarts("commit this");
			turnSettles();
			// The saved run forgets the answer at once, so a reload does not bring it back.
			expect(saved()?.run?.answering).toBeUndefined();
			await mode.handleSpeckitAutoCommand("resume");
			await tick(2);
			expect(classify.mock.calls.at(-1)?.[3]).toMatchObject({ request: "commit this" });
			expect(classify.mock.calls.at(-1)?.[3]?.answers).toBeUndefined();
		});

		it("forgets the own-turn marker after a failed own submit, so the same text from the user is a user turn", async () => {
			await start();
			await startRun("/speckit.implement");
			turnSettles({ next: "proceed" });
			await tick(2);
			const [answer] = submitted;
			expect(answer.text).toBe(speckitAuto.SPECKIT_ANSWER_TEXT);

			// The submit fails before its turn starts; the main loop waits for input again.
			mode.finishPendingSubmission(answer);
			waitForInput();
			await tick();

			await turnStarts(answer.text);
			expect(saved()?.run?.autoAnswered).toBe(false);
		});

		it("drops a parked start when a user-invoked skill turn starts", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			await tick();

			const skill: CustomMessage = {
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "Run the review skill.",
				display: true,
				attribution: "user",
				timestamp: ++clock,
			};
			session.agent.emitExternalEvent({ type: "message_start", message: skill });
			await flush();
			await tick(3);
			expect(submitted).toHaveLength(0);

			turnSettles();
			await tick(2);
			expect(texts()).toEqual(["/speckit.tasks"]);
			expect(classify).toHaveBeenCalledTimes(2);
		});

		it("keeps a hold through a turn that omp starts on its own", async () => {
			await start();
			await startRun("/speckit.clarify");
			turnSettles(ASKS);
			await tick();
			expect(saved()?.run?.hold?.kind).toBe("user");

			const redirect: UserMessage = {
				role: "user",
				content: [{ type: "text", text: "Advisor: check the spec again." }],
				attribution: "agent",
				timestamp: ++clock,
			};
			session.agent.emitExternalEvent({ type: "message_start", message: redirect });
			await flush();

			expect(saved()?.run?.hold?.kind).toBe("user");
		});

		it("checks a newer reply instead of submitting a start parked before it", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			await tick();

			// A turn that continues the phase with no opener message (for example a retry) ends with an error report.
			turnSettles({ next: "error" });
			await tick(2);

			expect(submitted).toHaveLength(0);
			expect(classify).toHaveBeenCalledTimes(2);
			expect(saved()?.run?.hold).toBeDefined();
		});

		const HELD: SpeckitVerdict = { next: "error" };

		it("checks the phase reply, not the reply to an advisor turn that follows it", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			const phaseReply = reply;
			if (!phaseReply) throw new Error("Expected the phase reply");
			await ompTurnRuns("advisor", HELD);
			await tick();
			expect(classify).not.toHaveBeenCalled();
			await endAgentRun();
			await tick(2);

			expect(classify).toHaveBeenCalledTimes(1);
			expect(classify.mock.calls[0][1]).toBe(phaseReply);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("keeps a parked start through an advisor turn", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			await tick();
			await ompTurnRuns("advisor", HELD);
			await endAgentRun();
			await tick(2);

			expect(classify).toHaveBeenCalledTimes(1);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("checks the reply of a background job wake, which finishes the phase work", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			const wakeReply = await ompTurnRuns(ASYNC_RESULT_MESSAGE_TYPE, HELD);
			await endAgentRun();
			await tick(2);

			expect(classify.mock.calls.at(-1)?.[1]).toBe(wakeReply);
			expect(submitted).toHaveLength(0);
			expect(saved()?.run?.hold).toBeDefined();
		});

		/** A detached background job, such as a watcher: it runs until it is cancelled and wakes nobody. */
		function backgroundJobRuns(): string {
			return jobs.register("bash", "watcher", ({ signal }) => {
				const { promise, reject } = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => reject(new Error("cancelled")));
				return promise;
			});
		}

		it("starts the successor of a finished phase while a background job keeps running", async () => {
			await start();
			await startRun("/speckit.plan");
			backgroundJobRuns();
			turnSettles();
			await tick(2);

			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("waits for the job wake instead of holding an unfinished phase while its job runs", async () => {
			await start();
			await startRun("/speckit.implement");
			const job = backgroundJobRuns();
			turnSettles(HELD);
			await tick(3);
			expect(saved()?.run?.hold).toBeUndefined();
			expect(notify).not.toHaveBeenCalled();

			await ompTurnRuns(ASYNC_RESULT_MESSAGE_TYPE, CLEAN);
			jobs.cancel(job);
			await endAgentRun();
			await tick(2);

			expect(texts()).toEqual(["/speckit.converge"]);
		});

		it("holds an unfinished phase once its job ends without a wake", async () => {
			await start();
			await startRun("/speckit.implement");
			const job = backgroundJobRuns();
			turnSettles(HELD);
			await tick(2);
			expect(saved()?.run?.hold).toBeUndefined();

			jobs.cancel(job);
			await tick();

			expect(saved()?.run?.hold?.kind).toBe("needs-you");
			expect(submitted).toHaveLength(0);
		});

		it("holds an unfinished phase at once when the running job started before the phase turn", async () => {
			await start();
			backgroundJobRuns();
			vi.advanceTimersByTime(1_000);
			await startRun("/speckit.implement");
			turnSettles(HELD);
			await tick(2);

			expect(saved()?.run?.hold?.kind).toBe("needs-you");
			expect(submitted).toHaveLength(0);
		});

		it("shows needs-input for a hold on the user while the phase's job still runs", async () => {
			const ide = vi.spyOn(ideState, "publishIdeSessionState").mockImplementation(() => {});
			Object.defineProperty(session, "messages", { configurable: true, get: () => (reply ? [reply] : []) });
			await start();
			await startRun("/speckit.clarify");
			backgroundJobRuns();
			turnSettles(ASKS);
			await tick(3);

			expect(session.hasPendingAsyncWork()).toBe(true);
			expect(saved()?.run?.hold?.kind).toBe("user");
			expect(ide.mock.calls.at(-1)?.[1]).toBe("needs-input");
		});

		it("counts a settled turn that waits for its check as acting, so a pause stops the check", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			expect(mode.speckitAutoActing).toBe(true);

			mode.pauseSpeckitAuto();
			await tick(5);

			expect(classify).not.toHaveBeenCalled();
			expect(submitted).toHaveLength(0);
		});

		it("counts a remediation round only when its turn starts", async () => {
			const critical: SpeckitVerdict = { ...CLEAN, analyze: { critical: 1, high: 0 } };
			await start();
			await startRun("/speckit.analyze");
			turnSettles(critical);
			await tick();

			await turnStarts("Keep the CSV column order.");
			expect(saved()?.run?.remediationRounds).toBe(0);

			turnSettles(critical);
			await tick(2);
			expect(texts()).toEqual([speckitAuto.SPECKIT_REMEDIATION_TEXT]);
			await ownTurnRuns(submitted[0]);
			expect(saved()?.run?.remediationRounds).toBe(1);
		});

		it("re-runs analyze after a user-requested fix and counts it as a remediation round when that turn starts", async () => {
			const unreadable: SpeckitVerdict = { next: "unclear", analyze: "unreadable" };
			await start();
			await startRun("/speckit.analyze");
			turnSettles(unreadable);
			await tick();
			// The mode's own phase command is not a user request.
			expect(classify.mock.calls.at(-1)?.[3]?.request).toBeUndefined();

			await turnStarts("Fix the analyze findings.");
			turnSettles({ ...unreadable, next: "recheck" });
			await tick(2);
			expect(classify.mock.calls.at(-1)?.[3]?.request).toBe("Fix the analyze findings.");
			expect(texts()).toEqual(["/speckit.analyze"]);
			expect(saved()?.run?.remediationRounds).toBe(0);

			await ownTurnRuns(submitted[0]);
			expect(saved()?.run?.remediationRounds).toBe(1);
			turnSettles(unreadable);
			await tick();
			expect(classify.mock.calls.at(-1)?.[3]?.request).toBeUndefined();
		});

		it("drops a pending check when a phase wake starts and checks the wake's reply instead", async () => {
			await start();
			await startRun("/speckit.implement");
			turnSettles();
			const judged = Promise.withResolvers<SpeckitVerdict>();
			classify.mockImplementationOnce(() => judged.promise);
			await tick();
			expect(classify).toHaveBeenCalledTimes(1);

			const wakeReply = await ompTurnRuns(LAUNCH_COMPLETION_MESSAGE_TYPE, CLEAN);
			judged.resolve(HELD);
			await flush();
			expect(saved()?.run?.hold).toBeUndefined();
			expect(statusState()).toBe("running");

			await endAgentRun();
			await tick(2);
			expect(classify.mock.calls.at(-1)?.[1]).toBe(wakeReply);
			expect(texts()).toEqual(["/speckit.converge"]);
		});

		it("keeps the run when a phase wake starts while converge is being checked", async () => {
			await start();
			await startRun("/speckit.converge");
			turnSettles();
			const judged = Promise.withResolvers<SpeckitVerdict>();
			classify.mockImplementationOnce(() => judged.promise);
			await tick();

			setStreaming(() => true);
			await ompTurnRuns(ASYNC_RESULT_MESSAGE_TYPE, CLEAN);
			judged.resolve({ next: "complete" });
			await flush();

			expect(saved()?.run?.phase).toBe("converge");
			expect(statusState()).toBe("running");
		});

		it("checks the resumed phase reply after a compaction continuation that starts with a prelude", async () => {
			await start();
			await startRun("/speckit.implement");
			const compacted = flag("isCompacting");
			turnSettles(HELD);
			await tick();
			expect(classify).not.toHaveBeenCalled();

			// The continuation run: an eager prelude, then the hidden continue prompt, then the resumed reply.
			session.agent.emitExternalEvent({ type: "agent_start" });
			const prelude: CustomMessage = {
				role: "custom",
				customType: "eager-task-prelude",
				content: "Delegate with tasks.",
				display: false,
				attribution: "agent",
				timestamp: ++clock,
			};
			session.agent.emitExternalEvent({ type: "message_start", message: prelude });
			const resume: DeveloperMessage = {
				role: "developer",
				content: [{ type: "text", text: "Continue." }],
				attribution: "agent",
				synthetic: true,
				timestamp: ++clock,
			};
			session.agent.emitExternalEvent({ type: "message_start", message: resume });
			await flush();
			const resumed: AssistantMessage = { ...createAssistantMessage("All tasks done."), timestamp: ++clock };
			classify.mockImplementation(async (_phase, message) => (message === resumed ? CLEAN : HELD));
			reply = resumed;
			compacted();
			await endAgentRun();
			await tick(2);

			expect(classify.mock.calls.at(-1)?.[1]).toBe(resumed);
			expect(texts()).toEqual(["/speckit.converge"]);
		});

		it("counts one remediation round when a paused remediation resumes with its continue message", async () => {
			await start();
			await startRun("/speckit.analyze");
			turnSettles({ ...CLEAN, analyze: { critical: 1, high: 0 } });
			await tick(2);
			await ownTurnRuns(submitted[0]);
			expect(saved()?.run?.remediationRounds).toBe(1);

			mode.pauseSpeckitAuto();
			waitForInput();
			await mode.handleSpeckitAutoCommand("resume");
			await tick();
			expect(texts()).toEqual([
				speckitAuto.SPECKIT_REMEDIATION_TEXT,
				speckitAuto.renderSpeckitContinue("remediation"),
			]);
			await ownTurnRuns(submitted[1]);

			expect(saved()?.run).toMatchObject({ history: ["analyze", "remediation"], remediationRounds: 1 });
		});

		it("keeps the user's fix request through the continue message of its interrupted turn", async () => {
			const unreadable: SpeckitVerdict = { next: "unclear", analyze: "unreadable" };
			await start();
			await startRun("/speckit.analyze");
			turnSettles(unreadable);
			await tick();
			expect(saved()?.run?.hold?.kind).toBe("needs-you");

			await turnStarts("Fix the analyze findings.");
			mode.pauseSpeckitAuto();
			await mode.handleSpeckitAutoCommand("resume");
			await tick();
			expect(texts()).toEqual([speckitAuto.renderSpeckitContinue("analyze")]);
			await ownTurnRuns(submitted[0]);

			turnSettles(unreadable);
			classify.mockImplementation(async (_phase, _message, _deps, options) =>
				options?.request ? { ...unreadable, next: "recheck" } : unreadable,
			);
			await tick(2);
			expect(classify.mock.calls.at(-1)?.[3]?.request).toBe("Fix the analyze findings.");
			expect(texts().at(-1)).toBe("/speckit.analyze");
		});

		it("holds with a reason when its own start fails before the turn starts", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			await tick(2);
			expect(texts()).toEqual(["/speckit.tasks"]);

			vi.spyOn(session, "prompt").mockRejectedValue(new Error("No API key found for anthropic."));
			await submitInteractiveInput(mode, session, submitted[0]);
			waitForInput();
			await tick(5);

			expect(saved()?.run).toMatchObject({ phase: "plan", hold: { kind: "needs-you" } });
			expect(statusState()).toBe("needs-you");
			expect(notify).toHaveBeenCalledTimes(1);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});
	});

	describe("/spawn during a run", () => {
		/** The hidden prompt that `/spawn` sends; its display text marks it. */
		const kickoff = (): DeveloperMessage =>
			({
				role: "developer",
				content: [{ type: "text", text: "spawn kickoff" }],
				synthetic: true,
				userInitiated: true,
				displayText: "/spawn list the files",
				attribution: "user",
				timestamp: ++clock,
			}) as DeveloperMessage;

		/** A `/spawn` turn: idle, it opens a new agent run; else it joins the running one as a follow-up. Then its reply. */
		async function spawnTurnRuns(idle: boolean): Promise<AssistantMessage> {
			if (idle) session.agent.emitExternalEvent({ type: "agent_start" });
			session.agent.emitExternalEvent({ type: "message_start", message: kickoff() });
			await flush();
			const spawnReply: AssistantMessage = {
				...createAssistantMessage("Spawned oa-omp-1."),
				stopReason: "stop",
				timestamp: ++clock,
			};
			reply = spawnReply;
			if (idle) await endAgentRun();
			return spawnReply;
		}

		it("neither answers nor clears a held phase question", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles(ASKS);
			await tick();
			const held = saved()?.run;
			expect(held?.hold?.kind).toBe("user");
			const shown = statusState();
			const checks = classify.mock.calls.length;

			await spawnTurnRuns(true);
			await tick(3);

			expect(saved()?.run).toEqual(held);
			expect(statusState()).toBe(shown);
			expect(classify).toHaveBeenCalledTimes(checks);
			expect(submitted).toHaveLength(0);

			// The next typed text still answers the phase's question.
			await turnStarts("ok 1");
			turnSettles({ next: "unclear" });
			await tick();
			expect(classify.mock.calls.at(-1)?.[3]).toMatchObject({ request: "ok 1", answers: true });
		});

		it("leaves a paused run paused", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			mode.pauseSpeckitAuto();
			const paused = saved()?.run;
			expect(paused?.paused).toBe(true);

			await spawnTurnRuns(true);
			await tick(3);

			expect(saved()?.run).toEqual(paused);
			expect(statusState()).toBe("paused");
			expect(submitted).toHaveLength(0);
		});

		it("starts nothing of its own until /spawn has sent its kickoff", async () => {
			const zmx = process.env.ZMX_SESSION;
			process.env.ZMX_SESSION = "speckit-spawn-test";
			try {
				await start();
				await startRun("/speckit.plan");
				turnSettles();
				const tools = Promise.withResolvers<void>();
				vi.spyOn(session, "setActiveToolsByName").mockReturnValue(tools.promise);
				let startsBeforeKickoff: number | undefined;
				const prompt = vi.spyOn(session, "prompt").mockImplementation(async () => {
					startsBeforeKickoff = submitted.length;
					return true;
				});

				// The tool change is still pending: the kickoff is not sent yet.
				const spawning = mode.handleSpawnCommand("list the files");
				await tick(3);
				expect(submitted).toHaveLength(0);

				tools.resolve();
				expect(await spawning).toBe(true);
				await tick(3);

				expect(prompt).toHaveBeenCalledTimes(1);
				expect(prompt.mock.calls[0]?.[1]).toMatchObject({ displayText: "/spawn list the files" });
				expect(startsBeforeKickoff).toBe(0);
				expect(texts()).toEqual(["/speckit.tasks"]);
			} finally {
				if (zmx === undefined) delete process.env.ZMX_SESSION;
				else process.env.ZMX_SESSION = zmx;
			}
		});

		/** A run state at the moment `/spawn` sends its kickoff, and the starts the run makes with no spawn turn. */
		interface SpawnCase {
			phaseReply: AssistantMessage;
			/** Idle: the kickoff opens a new agent run. Else it joins the running phase turn as a follow-up. */
			idle: boolean;
			judged?: PromiseWithResolvers<SpeckitVerdict>;
		}
		async function settledRun(verdict: SpeckitVerdict, ticks: number): Promise<SpawnCase> {
			await startRun("/speckit.plan");
			turnSettles(verdict);
			const phaseReply = reply!;
			await tick(ticks);
			return { phaseReply, idle: true };
		}
		const spawnCases: [state: string, setup: () => Promise<SpawnCase>, starts: string[]][] = [
			["user hold", () => settledRun(ASKS, 1), []],
			["needs-you hold", () => settledRun({ next: "error" }, 1), []],
			[
				"paused",
				async () => {
					const state = await settledRun(CLEAN, 0);
					mode.pauseSpeckitAuto();
					return state;
				},
				[],
			],
			["parked start", () => settledRun(CLEAN, 1), ["/speckit.tasks"]],
			[
				"judge in flight",
				async () => {
					const judged = Promise.withResolvers<SpeckitVerdict>();
					await startRun("/speckit.plan");
					turnSettles();
					classify.mockReturnValue(judged.promise);
					await tick();
					expect(classify).toHaveBeenCalledTimes(1);
					return { phaseReply: reply!, idle: true, judged };
				},
				["/speckit.tasks"],
			],
			[
				"phase turn running",
				async () => {
					await startRun("/speckit.plan");
					reply = { ...createAssistantMessage("plan written"), stopReason: "stop", timestamp: ++clock };
					return { phaseReply: reply, idle: false };
				},
				["/speckit.tasks"],
			],
		];

		// Invariant: in every run state, a spawn turn leaves the saved run as it was, the judge reads only the phase
		// reply (never aborted, never with the kickoff as its request), and the run makes the starts it makes without it.
		it.each(spawnCases)("leaves the run as with no spawn turn: %s", async (_, setup, starts) => {
			await start();
			const { phaseReply, idle, judged } = await setup();
			const before = saved()?.run;

			const spawnReply = await spawnTurnRuns(idle);
			expect(saved()?.run).toEqual(before);
			if (!idle) waitForInput();
			judged?.resolve(CLEAN);
			await tick(3);

			for (const [, message, deps, turn] of classify.mock.calls) {
				expect(message).not.toBe(spawnReply);
				expect(message).toBe(phaseReply);
				expect(deps.signal?.aborted).toBe(false);
				expect(turn?.request).toBeUndefined();
			}
			expect(texts()).toEqual(starts);
		});

		it("resumes a reloaded run by checking the phase reply, not the spawn reply after it", async () => {
			await start();
			await startRun("/speckit.plan");
			const command = userText("/speckit.plan");
			turnSettles();
			const planReply = reply!;
			const spawnReply = await spawnTurnRuns(true);
			const spawnKickoff: DeveloperMessage = { ...kickoff(), timestamp: planReply.timestamp + 1 };
			await tick();
			mode.pauseSpeckitAuto();

			await reload(command, planReply, spawnKickoff, spawnReply);
			await mode.handleSpeckitAutoCommand("resume");
			await tick(2);

			expect(classify.mock.calls.at(-1)?.[1].timestamp).toBe(planReply.timestamp);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});
	});

	describe("turning the mode on after a phase command started", () => {
		/** The session holds `messages`; the last assistant message is the reply the check reads. */
		function sessionHas(...messages: AgentMessage[]): void {
			session.agent.replaceMessages(messages);
			reply = messages.findLast((message): message is AssistantMessage => message.role === "assistant");
		}
		const assistant = (text: string): AssistantMessage => ({
			...createAssistantMessage(text),
			stopReason: "stop",
			timestamp: ++clock,
		});

		it("checks a settled phase turn and starts its successor", async () => {
			await start();
			const before = assistant("earlier answer");
			const specify = assistant("spec written");
			sessionHas(userText("an earlier question"), before, userText("/speckit.specify build x"), specify);
			waitForInput();

			mode.toggleSpeckitAutoMode();
			expect(saved()?.run).toMatchObject({ phase: "specify", turnOpen: true });
			await tick();
			expect(classify).toHaveBeenCalledTimes(1);
			expect(classify.mock.calls[0][0]).toBe("specify");
			expect(classify.mock.calls[0][1]).toBe(specify);

			await tick();
			expect(texts()).toEqual(["/speckit.clarify"]);
		});

		it("checks a running phase turn once it settles", async () => {
			await start();
			sessionHas(userText("/speckit.plan"));
			setStreaming(() => true);

			mode.toggleSpeckitAutoMode();
			await tick(2);
			expect(classify).not.toHaveBeenCalled();

			setStreaming(() => false);
			turnSettles();
			await tick(2);
			expect(classify).toHaveBeenCalledTimes(1);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("waits for a phase command when the latest user turn is not one", async () => {
			await start();
			sessionHas(
				userText("/speckit.specify build x"),
				assistant("spec written"),
				userText("a side question"),
				assistant("an answer"),
			);
			waitForInput();

			mode.toggleSpeckitAutoMode();
			await tick(2);
			expect(saved()?.run).toBeUndefined();
			expect(statusState()).toBe("waiting");
			expect(classify).not.toHaveBeenCalled();
			expect(submitted).toHaveLength(0);
		});

		it("stops a typed implement at its check when the mode turns on in the tasks scope", async () => {
			await start();
			sessionHas(userText("/speckit.implement"));
			setStreaming(() => true);

			mode.setSpeckitAutoMode("tasks");
			expect(saved()?.run).toMatchObject({ phase: "implement", editing: false });

			setStreaming(() => false);
			turnSettles();
			await tick(3);
			expect(classify).toHaveBeenCalledTimes(1);
			expect(texts()).toEqual([]);
			expect(saved()?.run).toBeUndefined();
		});
	});

	describe("pause, resume, next, and session state", () => {
		it("submits nothing while paused during a parked start", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			await tick();
			expect(mode.speckitAutoActing).toBe(true);

			mode.pauseSpeckitAuto();
			await tick(10);

			expect(mode.speckitAutoActing).toBe(false);
			expect(submitted).toHaveLength(0);
		});

		it("resumes an interrupted turn with the continue message and keeps the phase", async () => {
			await start();
			await startRun("/speckit.plan");
			mode.pauseSpeckitAuto();
			waitForInput();

			await mode.handleSpeckitAutoCommand("resume");
			await tick();

			expect(texts()).toEqual([speckitAuto.renderSpeckitContinue("plan")]);
			expect(classify).not.toHaveBeenCalled();
			await ownTurnRuns(submitted[0]);
			expect(saved()?.run).toMatchObject({ phase: "plan", history: ["plan"], turnOpen: true, paused: false });
		});

		it("resumes a settled turn by checking it again", async () => {
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			await tick();
			mode.pauseSpeckitAuto();

			await mode.handleSpeckitAutoCommand("resume");
			await tick(2);

			expect(classify).toHaveBeenCalledTimes(2);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("next stops the streaming turn and submits the successor in the same call", async () => {
			await start();
			await startRun("/speckit.plan");
			let streaming = true;
			setStreaming(() => streaming);
			const abort = vi.spyOn(session, "abort").mockImplementation(async () => {
				streaming = false;
			});
			waitForInput();

			await mode.handleSpeckitAutoCommand("next");
			await flush();

			expect(abort).toHaveBeenCalledWith({ reason: USER_INTERRUPT_LABEL });
			expect(texts()).toEqual(["/speckit.tasks"]);
			expect(classify).not.toHaveBeenCalled();
		});

		it("next typed in the editor submits the successor while its own submit is in flight", async () => {
			await start();
			await startRun("/speckit.plan");
			waitForInput();

			await mode.composer.onSubmit?.("/speckit-auto next", ["/speckit-auto next"]);
			await flush();

			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("next keeps a draft typed during the abort and starts the successor only once the draft is gone", async () => {
			await start();
			await startRun("/speckit.plan");
			let streaming = true;
			setStreaming(() => streaming);
			const aborted = Promise.withResolvers<void>();
			vi.spyOn(session, "abort").mockImplementation(async () => {
				await aborted.promise;
				streaming = false;
			});
			waitForInput();

			const next = mode.composer.onSubmit?.("/speckit-auto next", ["/speckit-auto next"]);
			await flush();
			const draft = "Keep this draft. Review the CSV details first.";
			mode.composer.setDraft(draft);
			aborted.resolve();
			await next;
			await tick(3);

			expect(mode.composer.text()).toBe(draft);
			expect(submitted).toHaveLength(0);
			expect(statusState()).toBe("next");

			mode.composer.setDraft("");
			await tick();
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("next submits nothing when a user turn starts during the abort", async () => {
			await start();
			await startRun("/speckit.plan");
			let streaming = true;
			setStreaming(() => streaming);
			vi.spyOn(session, "abort").mockImplementation(async () => {
				streaming = false;
				await turnStarts("Stop, use SQLite instead.");
			});
			waitForInput();

			await mode.handleSpeckitAutoCommand("next");
			await tick(3);

			expect(submitted).toHaveLength(0);
		});

		it("restores a saved run paused and submits nothing until resume", async () => {
			session.sessionManager.appendCustomEntry(speckitAuto.SPECKIT_AUTO_ENTRY, {
				enabled: true,
				run: { ...speckitAuto.newSpeckitRun("plan", 3), turnOpen: false },
			});
			await start();
			turnSettles();
			await tick(3);

			expect(mode.speckitAutoEnabled).toBe(true);
			expect(mode.speckitAutoRunActive).toBe(false);
			expect(classify).not.toHaveBeenCalled();
			expect(submitted).toHaveLength(0);

			await mode.handleSpeckitAutoCommand("resume");
			await tick(2);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("resume of a restored held run checks the latest turn again", async () => {
			session.sessionManager.appendCustomEntry(speckitAuto.SPECKIT_AUTO_ENTRY, {
				enabled: true,
				run: {
					...speckitAuto.newSpeckitRun("plan", 3),
					turnOpen: false,
					hold: { kind: "needs-you", reason: "the phase reported an error or stopped early" },
				},
			});
			await start();
			turnSettles();

			await mode.handleSpeckitAutoCommand("resume");
			await tick(2);

			expect(classify).toHaveBeenCalledTimes(1);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("stops the in-memory mode on a session switch without a new entry", async () => {
			await start();
			await startRun("/speckit.plan");
			const before = session.sessionManager.getEntries().length;

			await mode.prepareSessionSwitch();
			turnSettles();
			await tick(3);

			expect(mode.speckitAutoEnabled).toBe(false);
			expect(session.sessionManager.getEntries()).toHaveLength(before);
			expect(submitted).toHaveLength(0);
		});

		it("keeps the mode on through /new, and /resume of the old session brings back its run paused", async () => {
			await start();
			await startRun("/speckit.plan");
			session.sessionManager.appendMessage({
				...createAssistantMessage("planned"),
				model: "claude-sonnet-4-5",
				timestamp: ++clock,
			});
			await session.sessionManager.flush();
			authStorage.keys.setRuntime("anthropic", "test-key");
			const oldFile = session.sessionFile;
			if (!oldFile) throw new Error("Expected a session file");

			await mode.handleClearCommand();

			expect(session.sessionFile).not.toBe(oldFile);
			expect(mode.speckitAutoEnabled).toBe(true);
			expect(saved()).toMatchObject({ enabled: true });
			expect(saved()?.run).toBeUndefined();

			await session.switchSession(oldFile);

			expect(mode.speckitAutoEnabled).toBe(true);
			expect(mode.speckitAutoRunActive).toBe(false);
			expect(saved()?.run).toMatchObject({ phase: "plan" });
		});

		it("keeps the mode on through /delete, and keeps it off through /new when it was off", async () => {
			await start();
			mode.toggleSpeckitAutoMode();
			session.sessionManager.appendMessage({ ...createAssistantMessage("hi"), timestamp: ++clock });
			await session.sessionManager.flush();

			await mode.handleDeleteCommand();
			expect(mode.speckitAutoEnabled).toBe(true);
			expect(saved()).toMatchObject({ enabled: true });

			// The toggle cycles on → stops before implement → off.
			mode.toggleSpeckitAutoMode();
			mode.toggleSpeckitAutoMode();
			await mode.handleClearCommand();
			expect(mode.speckitAutoEnabled).toBe(false);
			expect(saved()).toBeUndefined();
		});

		it("brings back the old session's run, paused, when /new fails", async () => {
			await start();
			await startRun("/speckit.plan");
			vi.spyOn(session, "newSession").mockRejectedValue(new Error("disk full"));

			await expect(mode.handleClearCommand()).rejects.toThrow("disk full");

			expect(mode.speckitAutoEnabled).toBe(true);
			expect(mode.speckitAutoRunActive).toBe(false);
			expect(saved()?.run).toMatchObject({ phase: "plan" });
		});

		it.each([
			["cancelled", () => vi.spyOn(session, "switchSession").mockResolvedValue(false)],
			["failed", () => vi.spyOn(session, "switchSession").mockRejectedValue(new Error("cwd change failed"))],
		])("brings back the run, paused, when a /resume switch is %s", async (_, stub) => {
			await start();
			await startRun("/speckit.plan");
			stub();

			await mode.handleResumeSession("/tmp/other-session.jsonl").catch(() => {});

			expect(mode.speckitAutoEnabled).toBe(true);
			expect(mode.speckitAutoRunActive).toBe(false);
			expect(statusState()).toBe("paused");
		});

		it("resumes a reloaded run by checking the phase reply, not the advisor reply after it", async () => {
			await start();
			await startRun("/speckit.plan");
			const command = userText("/speckit.plan");
			turnSettles();
			const planReply = reply;
			if (!planReply) throw new Error("Expected the phase reply");
			const advisorReply = await ompTurnRuns("advisor", { next: "error" });
			await endAgentRun();
			const advisor: CustomMessage = {
				role: "custom",
				customType: "advisor",
				content: "Note for the agent.",
				display: true,
				attribution: "agent",
				timestamp: planReply.timestamp + 1,
			};
			await tick();
			mode.pauseSpeckitAuto();

			await reload(command, planReply, advisor, advisorReply);
			await mode.handleSpeckitAutoCommand("resume");
			await tick(2);

			expect(classify.mock.calls.at(-1)?.[1].timestamp).toBe(planReply.timestamp);
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("keeps the user's fix request when a reload restores its interrupted turn", async () => {
			const unreadable: SpeckitVerdict = { next: "unclear", analyze: "unreadable" };
			await start();
			await startRun("/speckit.analyze");
			const command = userText("/speckit.analyze");
			turnSettles(unreadable);
			const analyzeReply = reply;
			if (!analyzeReply) throw new Error("Expected the analyze reply");
			await tick();
			const fix = userText("Fix the analyze findings.");
			await turnStarts("Fix the analyze findings.");
			mode.pauseSpeckitAuto();

			await reload(command, analyzeReply, fix);
			await mode.handleSpeckitAutoCommand("resume");
			await tick();
			expect(texts()).toEqual([speckitAuto.renderSpeckitContinue("analyze")]);
			await ownTurnRuns(submitted[0]);

			turnSettles(unreadable);
			classify.mockImplementation(async (_phase, _message, _deps, options) =>
				options?.request ? { ...unreadable, next: "recheck" } : unreadable,
			);
			await tick(2);
			expect(texts().at(-1)).toBe("/speckit.analyze");
		});

		it("refuses every other mode while on", async () => {
			await start();
			mode.toggleSpeckitAutoMode();
			const warn = vi.spyOn(mode, "showWarning");

			expect(await mode.handleLoopCommand("")).toBeUndefined();
			expect(await mode.handlePlanModeCommand()).toBe(false);
			expect(await mode.handlePlanModeCommand(undefined, undefined, "debate")).toBe(false);
			expect(await mode.handleGoalModeCommand()).toBe(false);
			expect(await mode.handleGuidedGoalCommand()).toBe(false);
			const prompt = vi.spyOn(session, "prompt");
			expect(await mode.handleGuidedLoopCommand()).toBe(false);
			expect(await mode.handleVibeModeCommand()).toBe(false);

			expect(warn).toHaveBeenCalledTimes(7);
			expect(prompt).not.toHaveBeenCalled();
			expect(mode.isGuidedLoopInterviewActive()).toBe(false);
			expect([mode.loopModeEnabled, mode.planModeEnabled, mode.goalModeEnabled, mode.vibeModeEnabled]).toEqual([
				false,
				false,
				false,
				false,
			]);
		});

		const blockers: [string, () => void][] = [
			["loop", () => (mode.loopModeEnabled = true)],
			["paused plan", () => (mode.planModePaused = true)],
			["goal", () => (mode.goalModeEnabled = true)],
			["vibe", () => (mode.vibeModeEnabled = true)],
		];
		for (const [name, block] of blockers) {
			it(`refuses to turn on while ${name} mode is on`, async () => {
				await start();
				block();
				const warn = vi.spyOn(mode, "showWarning");

				mode.toggleSpeckitAutoMode();

				expect(mode.speckitAutoEnabled).toBe(false);
				expect(warn).toHaveBeenCalledTimes(1);
			});
		}

		it("refuses to turn on during a guided loop interview", async () => {
			await start();
			vi.spyOn(session, "prompt").mockResolvedValue(true);
			vi.spyOn(session, "setActiveToolsByName").mockResolvedValue(undefined);
			expect(await mode.handleGuidedLoopCommand("watch CI")).toBe(true);
			expect(mode.isGuidedLoopInterviewActive()).toBe(true);
			const warn = vi.spyOn(mode, "showWarning");

			mode.toggleSpeckitAutoMode();

			expect(mode.speckitAutoEnabled).toBe(false);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith("Finish the guided loop interview first.");
		});

		it("keeps the phase when the user steers a running implement turn", async () => {
			await start();
			await startRun("/speckit.implement");
			setStreaming(() => true);

			await turnStarts("Also handle Windows paths.");

			expect(saved()?.run).toMatchObject({ phase: "implement", history: ["implement"] });
		});

		it("moves to a queued phase command only when its turn starts", async () => {
			await start();
			await startRun("/speckit.plan");
			// `/speckit.tasks` typed during the plan turn waits in the queue: no turn start yet.
			Object.defineProperty(session, "queuedMessageCount", { configurable: true, get: () => 1 });
			expect(saved()?.run?.phase).toBe("plan");

			await turnStarts("/speckit.tasks");
			expect(saved()?.run).toMatchObject({ phase: "tasks", history: ["plan", "tasks"] });
		});

		it("refuses to turn on and lists only the missing phase commands", async () => {
			await start();
			mode.fileSlashCommands = new Set(PHASE_COMMANDS.filter(name => name !== "speckit.converge"));
			const warn = vi.spyOn(mode, "showWarning");

			mode.toggleSpeckitAutoMode();

			expect(mode.speckitAutoEnabled).toBe(false);
			const message = String(warn.mock.calls[0]?.[0]);
			expect(message).toContain("/speckit.converge");
			expect(message).not.toContain("/speckit.plan");
		});

		it("does nothing after a phase command while the mode is off", async () => {
			await start();
			await turnStarts("/speckit.plan");
			turnSettles();
			await tick(3);

			expect(classify).not.toHaveBeenCalled();
			expect(submitted).toHaveLength(0);
		});

		it("runs every phase to a complete end and reports the rounds", async () => {
			const summary = vi.spyOn(speckitAuto, "formatSpeckitSummary");
			await start();
			await startRun("/speckit.specify Build a CLI");
			const steps: SpeckitVerdict[] = [
				CLEAN,
				CLEAN,
				CLEAN,
				CLEAN,
				{ ...CLEAN, analyze: { critical: 1, high: 0 } },
				CLEAN,
				{ ...CLEAN, analyze: { critical: 0, high: 2 } },
				CLEAN,
				{ next: "added" },
				CLEAN,
			];
			for (const verdict of steps) {
				turnSettles(verdict);
				await tick(2);
				await ownTurnRuns(submitted[submitted.length - 1]);
			}
			turnSettles({ next: "complete" });
			await tick(3);

			expect(texts()).toEqual([
				"/speckit.clarify",
				"/speckit.plan",
				"/speckit.tasks",
				"/speckit.analyze",
				speckitAuto.SPECKIT_REMEDIATION_TEXT,
				"/speckit.analyze",
				"/speckit.implement",
				"/speckit.converge",
				"/speckit.implement",
				"/speckit.converge",
			]);
			expect(summary).toHaveBeenCalledTimes(1);
			const [run, result] = summary.mock.calls[0];
			expect(result).toBe("complete");
			expect(run).toMatchObject({
				history: [
					"specify",
					"clarify",
					"plan",
					"tasks",
					"analyze",
					"remediation",
					"analyze",
					"implement",
					"converge",
					"implement",
					"converge",
				],
				remediationRounds: 1,
				convergeRounds: 1,
				convergeLimit: 3,
			});
			// One notification for the run end, none for the automatic phases.
			expect(notify).toHaveBeenCalledTimes(1);
			expect(mode.speckitAutoEnabled).toBe(true);
			expect(saved()?.run).toBeUndefined();
			expect(mode.getSpeckitAutoDescription()).toBe("Speckit auto: on (waiting)");
		});
	});

	describe("startup default", () => {
		const description = (scope: "full" | "tasks"): string =>
			`Speckit auto: ${scope === "tasks" ? "on to analyze" : "on"} (waiting)`;

		/** Sets `speckitAuto.defaultOnStartup` and installs `commands` where init loads them from. */
		function configure(value: "off" | "full" | "tasks", commands: readonly string[] = PHASE_COMMANDS): void {
			cfgSpeckitAutoDefaultOnStartup.override(session.settings, value);
			session.setSlashCommands(commands.map(name => ({ name, description: name, content: "", source: "test" })));
		}

		for (const scope of ["full", "tasks"] as const) {
			it(`turns the mode on at the ${scope} scope in a brand-new session`, async () => {
				configure(scope);
				await start();

				expect(mode.getSpeckitAutoDescription()).toBe(description(scope));
				expect(saved()).toMatchObject({ enabled: true, scope });
			});

			it(`leaves a session with a conversation off at the ${scope} default`, async () => {
				configure(scope);
				session.sessionManager.appendMessage({ ...createAssistantMessage("earlier"), timestamp: ++clock });
				await start();

				expect(mode.speckitAutoEnabled).toBe(false);
				expect(saved()).toBeUndefined();
			});

			it(`turns a /spawn child with a forked conversation on at the ${scope} default`, async () => {
				configure(scope);
				session.sessionManager.appendMessage({ ...createAssistantMessage("earlier"), timestamp: ++clock });
				session.sessionManager.appendCustomEntry(speckitAuto.SPECKIT_AUTO_ENTRY, { enabled: false, scope });
				await start({ spawnStart: true });

				expect(mode.getSpeckitAutoDescription()).toBe(description(scope));
			});

			it(`--speckit-auto ${scope} turns a /spawn child on at that scope over the configured default`, async () => {
				configure(scope === "full" ? "tasks" : "off");
				await start({ spawnStart: true, speckitScope: scope });

				expect(mode.getSpeckitAutoDescription()).toBe(description(scope));
				expect(saved()).toMatchObject({ enabled: true, scope });
			});
		}

		it("leaves the mode off when the default is off", async () => {
			configure("off");
			await start();

			expect(mode.speckitAutoEnabled).toBe(false);
			expect(saved()).toBeUndefined();
		});

		it("keeps a saved off in an empty session", async () => {
			configure("full");
			session.sessionManager.appendCustomEntry(speckitAuto.SPECKIT_AUTO_ENTRY, { enabled: false, scope: "full" });
			await start();

			expect(mode.speckitAutoEnabled).toBe(false);
		});

		it("stays off without a warning when a phase command is missing", async () => {
			configure(
				"full",
				PHASE_COMMANDS.filter(name => name !== "speckit.converge"),
			);
			const warn = vi.spyOn(mode, "showWarning");
			await start();

			expect(mode.speckitAutoEnabled).toBe(false);
			expect(warn).not.toHaveBeenCalled();
		});

		for (const [flag, blocker] of [
			["--goal", "goal"],
			["--plan-yolo", "plan"],
		] as const) {
			it(`gives way to a ${flag} start with one notice`, async () => {
				configure("full");
				const shown = vi.spyOn(mode, "showStatus");
				await start({ startupBlocker: blocker });

				expect(mode.speckitAutoEnabled).toBe(false);
				expect(shown.mock.calls.filter(([text]) => text.includes("stays off"))).toEqual([
					[`Speckit-auto mode stays off: ${blocker} mode is on.`],
				]);
			});
		}

		it("gives way to plan mode from plan.defaultOnStartup", async () => {
			configure("full");
			cfgPlanEnabled.override(session.settings, true);
			cfgPlanDefaultOnStartup.override(session.settings, true);
			const shown = vi.spyOn(mode, "showStatus");
			await start();

			expect(mode.planModeEnabled).toBe(true);
			expect(mode.speckitAutoEnabled).toBe(false);
			expect(shown.mock.calls.some(([text]) => text === "Speckit-auto mode stays off: plan mode is on.")).toBe(true);
		});

		it("applies on /new and /delete when the mode is off, but not on an internal reset", async () => {
			configure("tasks");
			await start();
			const offWithConversation = async (): Promise<void> => {
				mode.setSpeckitAutoMode("off");
				session.sessionManager.appendMessage({ ...createAssistantMessage("hi"), timestamp: ++clock });
				await session.sessionManager.flush();
			};

			await offWithConversation();
			await mode.handleNewCommand();
			expect(mode.getSpeckitAutoDescription()).toBe(description("tasks"));

			await offWithConversation();
			await mode.handleClearCommand();
			expect(mode.speckitAutoEnabled).toBe(false);

			await offWithConversation();
			await mode.handleDeleteCommand();
			expect(mode.getSpeckitAutoDescription()).toBe(description("tasks"));
		});

		it("keeps the scope that /new carries over instead of the default", async () => {
			configure("full");
			await start();
			mode.setSpeckitAutoMode("tasks");

			await mode.handleNewCommand();

			expect(mode.getSpeckitAutoDescription()).toBe(description("tasks"));
		});
	});

	describe("setSpeckitAutoMode", () => {
		it("turns the mode on at the target scope", async () => {
			await start();

			expect(mode.setSpeckitAutoMode("tasks")).toBe(true);
			expect(saved()).toMatchObject({ enabled: true, scope: "tasks" });
		});

		it("widens tasks to full without touching the active run", async () => {
			await start();
			await startRun("/speckit.plan");
			mode.setSpeckitAutoMode("tasks");
			const run = saved()?.run;

			expect(mode.setSpeckitAutoMode("full")).toBe(true);

			expect(saved()).toMatchObject({ enabled: true, scope: "full", run });
			expect(mode.speckitAutoRunActive).toBe(true);
		});

		it("changes nothing when the mode already is in the target state", async () => {
			await start();
			for (const target of ["off", "full", "tasks"] as const) {
				mode.setSpeckitAutoMode(target);
				const entries = session.sessionManager.getEntries().length;

				expect(mode.setSpeckitAutoMode(target)).toBe(true);
				expect(session.sessionManager.getEntries().length).toBe(entries);
			}
		});

		it("reports a refused turn-on and keeps the next cycle at full", async () => {
			await start();
			mode.planModeEnabled = true;

			expect(mode.setSpeckitAutoMode("tasks")).toBe(false);

			mode.planModeEnabled = false;
			mode.toggleSpeckitAutoMode();
			expect(saved()).toMatchObject({ enabled: true, scope: "full" });
		});
	});

	describe("notifications", () => {
		const agentEnd = (message: AssistantMessage): Extract<AgentSessionEvent, { type: "agent_end" }> => ({
			type: "agent_end",
			messages: [message],
		});

		it("suppresses the per-turn notifications while a run is active", async () => {
			await start();
			await startRun("/speckit.plan");

			mode.eventController.sendCompletionNotification(agentEnd(createAssistantMessage("done")));
			mode.eventController.sendErrorNotification(
				agentEnd({ ...createAssistantMessage(""), stopReason: "error", errorMessage: "boom" }),
			);
			expect(notify).not.toHaveBeenCalled();

			mode.pauseSpeckitAuto();
			mode.eventController.sendCompletionNotification(agentEnd(createAssistantMessage("done")));
			expect(notify).toHaveBeenCalledTimes(1);
		});

		it("sends one notification for a hold", async () => {
			await start();
			await startRun("/speckit.clarify");
			turnSettles(ASKS);
			await tick(5);

			expect(notify).toHaveBeenCalledTimes(1);
		});

		it("keeps the title and the IDE working between phases and shows the settled state on a hold", async () => {
			const title = vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
			const ide = vi.spyOn(ideState, "publishIdeSessionState").mockImplementation(() => {});
			Object.defineProperty(session, "messages", { configurable: true, get: () => (reply ? [reply] : []) });
			await start();
			await startRun("/speckit.plan");
			turnSettles();
			const planReply = reply;
			if (!planReply) throw new Error("Expected the plan reply");
			title.mockClear();
			ide.mockClear();

			await mode.eventController.handleEvent(agentEnd(planReply));
			await tick(2);

			// The plan turn ended and the mode started tasks: no done in between.
			expect(texts()).toEqual(["/speckit.tasks"]);
			expect(title.mock.calls.map(call => call[0])).not.toContain("idle");
			expect(ide.mock.calls.map(call => call[1])).not.toContain("done");

			await ownTurnRuns(submitted[0]);
			turnSettles(ASKS);
			await tick(5);

			expect(statusState()).toBe("user");
			expect(title.mock.calls.at(-1)?.[0]).toBe("idle");
			expect(ide.mock.calls.at(-1)?.[1]).toBe("needs-input");
		});

		it("sends none for a hold when completion.notify is off", async () => {
			cfgCompletionNotify.override(settings, "off");
			await start();
			await startRun("/speckit.clarify");
			turnSettles(ASKS);
			await tick(5);

			expect(saved()?.run?.hold?.kind).toBe("user");
			expect(notify).not.toHaveBeenCalled();
		});

		it("sends one notification for an output-limit hold", async () => {
			classify.mockRestore();
			await start();
			await startRun("/speckit.plan");
			reply = { ...createAssistantMessage("partial plan"), stopReason: "length", timestamp: ++clock };
			waitForInput();
			await tick(5);

			expect(saved()?.run?.hold?.kind).toBe("needs-you");
			expect(notify).toHaveBeenCalledTimes(1);
		});
	});

	describe("phase loads by the agent", () => {
		let callId = 0;
		/** One tool call of the main session: its start, then its end. */
		async function toolRuns(toolName: string, args: Record<string, unknown>, isError = false): Promise<void> {
			const toolCallId = `call-${++callId}`;
			session.agent.emitExternalEvent({ type: "tool_execution_start", toolCallId, toolName, args });
			session.agent.emitExternalEvent({
				type: "tool_execution_end",
				toolCallId,
				toolName,
				result: TOOL_RESULT,
				isError,
			});
			await flush();
		}
		const TOOL_RESULT = { content: [{ type: "text", text: "ok" }] };
		const specifyCall = (phase: string) => ({ command: `specify project command speckit.${phase} --json` });
		const commandRead = (phase: string) => ({ path: `.omp/commands/speckit.${phase}.md` });

		it("follows the phase the agent starts, so the settle check reads it and the next phase follows", async () => {
			await start();
			await startRun("/speckit.plan");

			await toolRuns("bash", specifyCall("tasks"));
			expect(saved()?.run).toMatchObject({ phase: "tasks", history: ["plan", "tasks"] });
			expect(mode.getSpeckitAutoDescription()).toBe("Speckit auto: on (tasks)");

			turnSettles();
			await tick(3);
			expect(classify.mock.calls.at(-1)?.[0]).toBe("tasks");
			expect(texts()).toEqual(["/speckit.analyze"]);
		});

		it("ignores failed loads, searches, and a load of the current phase", async () => {
			await start();
			await startRun("/speckit.plan");
			const shown = vi.spyOn(mode, "showStatus");

			await toolRuns("bash", specifyCall("tasks"), true);
			await toolRuns("bash", { command: "grep -rn speckit.tasks .specify/" });
			await toolRuns("grep", { pattern: "speckit.tasks" });
			await toolRuns("read", commandRead("plan"));

			expect(saved()?.run).toMatchObject({ phase: "plan", history: ["plan"] });
			expect(shown).not.toHaveBeenCalled();
		});

		it("does not count a remediation round for an analyze load inside analyze", async () => {
			await start();
			await startRun("/speckit.analyze");
			await toolRuns("read", commandRead("analyze"));
			expect(saved()?.run).toMatchObject({ phase: "analyze", history: ["analyze"], remediationRounds: 0 });
		});

		it("counts a converge round when the agent goes back to implement", async () => {
			await start();
			await startRun("/speckit.converge");
			await toolRuns("read", commandRead("implement"));
			expect(saved()?.run).toMatchObject({ phase: "implement", convergeRounds: 1 });
		});

		it("records every move of one turn in order, with one notice each", async () => {
			await start();
			await startRun("/speckit.plan");
			const shown = vi.spyOn(mode, "showStatus");

			await toolRuns("bash", specifyCall("tasks"));
			await toolRuns("read", { path: "skill://speckit-analyze" });
			expect(shown.mock.calls.map(call => call[0])).toEqual([
				"Speckit auto: the agent started tasks.",
				"Speckit auto: the agent started analyze.",
			]);

			mode.setSpeckitAutoMode("off");
			expect(shown.mock.calls.at(-1)?.[0]).toContain("Phases: plan → tasks → analyze.");
		});

		it("moves a paused run without ending the pause", async () => {
			await start();
			await startRun("/speckit.plan");
			mode.pauseSpeckitAuto();
			await toolRuns("bash", specifyCall("tasks"));
			expect(saved()?.run).toMatchObject({ phase: "tasks", paused: true });

			turnSettles();
			await tick(3);
			expect(classify).not.toHaveBeenCalled();
			expect(submitted).toHaveLength(0);
		});

		it("starts a run for a load in a free-text turn and checks it with the free text as the request", async () => {
			await start();
			mode.setSpeckitAutoMode("full");
			await turnStarts("write the plan");
			await toolRuns("read", commandRead("plan"));
			expect(saved()?.run).toMatchObject({ phase: "plan", history: ["plan"] });

			turnSettles();
			await tick(3);
			expect(classify.mock.calls.at(-1)?.[3]?.request).toBe("write the plan");
			expect(texts()).toEqual(["/speckit.tasks"]);
		});

		it("treats a specify load as a new feature, and keeps a pause across it", async () => {
			await start();
			await startRun("/speckit.tasks");
			const shown = vi.spyOn(mode, "showStatus");
			await toolRuns("bash", specifyCall("specify"));
			// One line: a second status right after the summary would replace it.
			expect(shown).toHaveBeenCalledTimes(1);
			expect(shown.mock.calls[0]?.[0]).toStartWith("Speckit auto run stopped. Phases: tasks.");
			expect(shown.mock.calls[0]?.[0]).toEndWith("Speckit auto: the agent started specify.");
			expect(saved()?.run).toMatchObject({ phase: "specify", history: ["specify"], paused: false });

			mode.pauseSpeckitAuto();
			await toolRuns("bash", specifyCall("specify"));
			expect(saved()?.run).toMatchObject({ phase: "specify", history: ["specify"], paused: true });
		});

		it("keeps the moved phase across a resume", async () => {
			await start();
			await startRun("/speckit.plan");
			await toolRuns("bash", specifyCall("tasks"));
			await reload(userText("/speckit.plan"), {
				...createAssistantMessage("done"),
				stopReason: "stop",
				timestamp: ++clock,
			});
			expect(mode.getSpeckitAutoDescription()).toBe("Speckit auto: paused (tasks)");
		});

		describe("stop before implement", () => {
			let streaming: boolean;
			let abort: Mock<AgentSession["abort"]>;
			beforeEach(() => {
				streaming = true;
				setStreaming(() => streaming);
				abort = vi.spyOn(session, "abort").mockImplementation(async () => {
					streaming = false;
				});
			});

			it.each(["implement", "converge"])("stops the turn when the agent loads %s", async phase => {
				await start();
				mode.setSpeckitAutoMode("tasks");
				await turnStarts("/speckit.analyze");
				const shown = vi.spyOn(mode, "showStatus");

				const toolCallId = `stop-${phase}`;
				session.agent.emitExternalEvent({
					type: "tool_execution_start",
					toolCallId,
					toolName: "read",
					args: commandRead(phase),
				});
				session.agent.emitExternalEvent({
					type: "tool_execution_end",
					toolCallId,
					toolName: "read",
					result: TOOL_RESULT,
				});
				// The abort is requested inside the end event, before the agent loop can start another tool call.
				expect(abort).toHaveBeenCalledWith({ reason: USER_INTERRUPT_LABEL });
				await flush();

				expect(saved()?.run).toBeUndefined();
				expect(shown).toHaveBeenCalledTimes(1);
				expect(shown.mock.calls[0]?.[0]).toStartWith("Speckit auto run stopped before implement. Phases: analyze.");
				expect(shown.mock.calls[0]?.[0]).toContain(`The agent started /speckit.${phase}`);
				turnSettles();
				await tick(3);
				expect(submitted).toHaveLength(0);
				expect(abort).toHaveBeenCalledTimes(1);
			});

			it("lets a run the user moved into editing go on to converge", async () => {
				await start();
				mode.setSpeckitAutoMode("tasks");
				await turnStarts("/speckit.implement");
				await toolRuns("read", commandRead("converge"));
				expect(abort).not.toHaveBeenCalled();
				expect(saved()?.run).toMatchObject({ phase: "converge", editing: true });
			});

			it("lets a paused run follow the user's own turn into implement", async () => {
				await start();
				mode.setSpeckitAutoMode("tasks");
				await turnStarts("/speckit.analyze");
				mode.pauseSpeckitAuto();
				await toolRuns("read", commandRead("implement"));
				expect(abort).not.toHaveBeenCalled();
				expect(saved()?.run).toMatchObject({ phase: "implement", paused: true, editing: false });
			});

			it("starts an editing run for an implement load with no run, as a typed command does", async () => {
				await start();
				mode.setSpeckitAutoMode("tasks");
				await turnStarts("implement the tasks");
				await toolRuns("read", commandRead("implement"));
				expect(abort).not.toHaveBeenCalled();
				expect(saved()?.run).toMatchObject({ phase: "implement", editing: true });
			});

			it("moves a full-scope run into implement without making it a user editing run", async () => {
				await start();
				mode.setSpeckitAutoMode("full");
				await turnStarts("/speckit.analyze");
				await toolRuns("read", commandRead("implement"));
				expect(abort).not.toHaveBeenCalled();
				expect(saved()?.run).toMatchObject({ phase: "implement", editing: false });
			});
		});
	});
});
