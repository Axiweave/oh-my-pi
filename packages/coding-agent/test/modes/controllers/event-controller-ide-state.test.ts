/** Only the main view publishes turn state. A job wait can settle the UI before the run ends. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as unexpectedStopClassifier from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";

import { cfgCompletionNotify, cfgErrorNotify } from "@oh-my-pi/pi-coding-agent/modes/settings";

import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { agentPause, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

function fakeIdeManager() {
	const sent: unknown[] = [];
	const manager = {
		getConnection: (name: string) =>
			name === "ide"
				? {
						transport: {
							notify: async (_method: string, params: Record<string, unknown>) => {
								sent.push(params.state);
							},
						},
					}
				: undefined,
	} as unknown as MCPManager;
	return { manager, sent };
}

/** Wait one event-loop turn to drain notification and settlement continuations. */
async function flushMicrotasks(): Promise<void> {
	await setImmediate();
}

const originalWarpProtocolVersion = process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;

function restoreWarpProtocolEnvironment(): void {
	if (originalWarpProtocolVersion === undefined) {
		delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	} else {
		process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = originalWarpProtocolVersion;
	}
}

beforeEach(async () => {
	delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
});

afterEach(restoreWarpProtocolEnvironment);

type StopReason = "stop" | "aborted" | "error";

function makeAssistantMessage(stopReason: StopReason): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		stopReason,
		usage: { inputTokens: 0, outputTokens: 0 },
		timestamp: Date.now(),
	} as unknown as AssistantMessage;
}

function makeAgentEndEvent(messages: AssistantMessage[]): Extract<AgentSessionEvent, { type: "agent_end" }> {
	return { type: "agent_end", messages } as Extract<AgentSessionEvent, { type: "agent_end" }>;
}

/** Full context needed to drive `#handleAgentEnd` -> `#finishAgentEnd` end to end. */
function makeTurnEndContext(
	mcpManager: MCPManager | undefined,
	options: { lastAssistantMessage?: AssistantMessage; focusedSubagent?: boolean } = {},
): InteractiveModeContext {
	const ctx = createInteractiveModeContext({
		mcpManager,
		session: { getLastAssistantMessage: () => options.lastAssistantMessage },
		sessionManager: { getSessionName: () => "test-session" },
	});
	Object.defineProperty(ctx, "viewSession", {
		configurable: true,
		writable: true,
		value: options.focusedSubagent ? { ...ctx.session, isStreaming: true } : ctx.session,
	});
	return ctx;
}

describe("EventController IDE session-state publishing", () => {
	it("publishes working on agent_start", async () => {
		const fake = fakeIdeManager();
		const controller = new EventController(makeTurnEndContext(fake.manager));

		await controller.handleEvent({ type: "agent_start" } as Extract<AgentSessionEvent, { type: "agent_start" }>);
		await flushMicrotasks();

		expect(fake.sent).toEqual(["working"]);
	});

	it("publishes nothing while a subagent is focused", async () => {
		const fake = fakeIdeManager();
		const controller = new EventController(makeTurnEndContext(fake.manager, { focusedSubagent: true }));

		await controller.handleEvent({ type: "agent_start" } as Extract<AgentSessionEvent, { type: "agent_start" }>);
		await controller.handleEvent(makeAgentEndEvent([makeAssistantMessage("stop")]));
		await flushMicrotasks();

		expect(fake.sent).toEqual([]);
	});

	it("publishes done, failed, or idle for a terminal agent_end depending on stop reason", async () => {
		const cases: Array<[StopReason, string]> = [
			["stop", "done"],
			["error", "failed"],
			["aborted", "idle"],
		];
		for (const [stopReason, expected] of cases) {
			const fake = fakeIdeManager();
			const controller = new EventController(makeTurnEndContext(fake.manager));

			await controller.handleEvent(makeAgentEndEvent([makeAssistantMessage(stopReason)]));
			await flushMicrotasks();

			expect(fake.sent).toEqual([expected]);
		}
	});

	it("does not publish for a pause with queued input", async () => {
		const fake = fakeIdeManager();
		const ctx = makeTurnEndContext(fake.manager);
		Object.assign(ctx.session, { queuedMessageCount: 1 });
		const controller = new EventController(ctx);

		await controller.handleEvent({ ...agentPause(true, [makeAssistantMessage("stop")]), awaiting: false });
		await flushMicrotasks();

		expect(fake.sent).toEqual([]);
	});

	it("publishes the drained async turn outcome only while the main session remains visible", async () => {
		const cases: Array<[StopReason, boolean, string[]]> = [
			["stop", false, ["working", "done"]],
			["aborted", false, ["working", "idle"]],
			["stop", true, ["working"]],
		];
		for (const [stopReason, focusSubagent, expected] of cases) {
			const fake = fakeIdeManager();
			const ctx = makeTurnEndContext(fake.manager);
			Object.assign(ctx.session, { hasPendingAsyncWork: () => true, isRunActive: true });
			const controller = new EventController(ctx);

			await controller.handleEvent({ type: "agent_start" });
			// The final reply lands while the job runs: the run is not finished, so no early `done`.
			await controller.handleEvent({
				type: "turn_end",
				message: makeAssistantMessage(stopReason),
				toolResults: [],
			} as Extract<AgentSessionEvent, { type: "turn_end" }>);
			await controller.handleEvent(agentPause(true, [makeAssistantMessage(stopReason)]));
			await flushMicrotasks();
			expect(fake.sent).toEqual(["working"]);

			if (focusSubagent) Object.assign(ctx, { viewSession: { ...ctx.session } });
			Object.assign(ctx.session, { hasPendingAsyncWork: () => false, isRunActive: false });
			await controller.handleEvent(makeAgentEndEvent([makeAssistantMessage(stopReason)]));
			await flushMicrotasks();

			expect(fake.sent).toEqual(expected);
		}
	});

	it("suppresses agent_end publishes while a retry is pending, then publishes once settled", async () => {
		const fake = fakeIdeManager();
		const controller = new EventController(makeTurnEndContext(fake.manager));

		await controller.handleEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 100,
			errorMessage: "overloaded",
		} as Extract<AgentSessionEvent, { type: "auto_retry_start" }>);
		await controller.handleEvent(makeAgentEndEvent([makeAssistantMessage("error")]));
		await flushMicrotasks();
		expect(fake.sent).toEqual([]);

		await controller.handleEvent({
			type: "auto_retry_end",
			success: false,
			attempt: 2,
			finalError: "still overloaded",
		} as Extract<AgentSessionEvent, { type: "auto_retry_end" }>);
		await controller.handleEvent(makeAgentEndEvent([makeAssistantMessage("error")]));
		await flushMicrotasks();
		expect(fake.sent).toEqual(["failed"]);
	});

	it("publishes done regardless of desktop notification settings and the Warp CLI protocol gate", async () => {
		cfgCompletionNotify.override(settings, "off");
		cfgErrorNotify.override(settings, "off");
		process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = "1";
		const fake = fakeIdeManager();
		const controller = new EventController(makeTurnEndContext(fake.manager));

		await controller.handleEvent(makeAgentEndEvent([makeAssistantMessage("stop")]));
		await flushMicrotasks();

		expect(fake.sent).toEqual(["done"]);
	});

	it("publishes the turn result at turn_end, before agent_end waits on advisor catch-up", async () => {
		const fake = fakeIdeManager();
		const controller = new EventController(makeTurnEndContext(fake.manager));
		const message = makeAssistantMessage("stop");

		await controller.handleEvent({ type: "agent_start" } as Extract<AgentSessionEvent, { type: "agent_start" }>);
		await controller.handleEvent({ type: "turn_end", message, toolResults: [] } as Extract<
			AgentSessionEvent,
			{ type: "turn_end" }
		>);
		await flushMicrotasks();
		expect(fake.sent).toEqual(["working", "done"]);

		// agent_end repeats the same state; the publisher dedupes it.
		await controller.handleEvent(makeAgentEndEvent([message]));
		await flushMicrotasks();
		expect(fake.sent).toEqual(["working", "done"]);
	});

	it("keeps working through a tool batch or pause_turn, and re-asserts it on a follow-up turn", async () => {
		const fake = fakeIdeManager();
		const controller = new EventController(makeTurnEndContext(fake.manager));
		const paused = { ...makeAssistantMessage("stop"), stopDetails: { type: "pause_turn" } } as AssistantMessage;

		await controller.handleEvent({ type: "agent_start" } as Extract<AgentSessionEvent, { type: "agent_start" }>);
		await controller.handleEvent({
			type: "turn_end",
			message: makeAssistantMessage("stop"),
			toolResults: [{ role: "toolResult" }],
		} as unknown as Extract<AgentSessionEvent, { type: "turn_end" }>);
		await controller.handleEvent({ type: "turn_end", message: paused, toolResults: [] } as Extract<
			AgentSessionEvent,
			{ type: "turn_end" }
		>);
		await flushMicrotasks();
		expect(fake.sent).toEqual(["working"]);

		await controller.handleEvent({
			type: "turn_end",
			message: makeAssistantMessage("stop"),
			toolResults: [],
		} as Extract<AgentSessionEvent, { type: "turn_end" }>);
		await controller.handleEvent({ type: "turn_start" } as Extract<AgentSessionEvent, { type: "turn_start" }>);
		await flushMicrotasks();
		expect(fake.sent).toEqual(["working", "done", "working"]);
	});
});

describe("EventController background-job settle judge", () => {
	type Pause = Extract<AgentSessionEvent, { type: "agent_pause" }>;

	/** The session emits a terminal end when all jobs drain without a wake. */
	function jobWaitHarness() {
		const fake = fakeIdeManager();
		const ctx = makeTurnEndContext(fake.manager);
		let running = true;
		let lastReply: AssistantMessage | undefined;
		Object.assign(ctx.session, {
			hasPendingAsyncWork: () => running,
			hasRunningAsyncJobs: () => running,
			isRunActive: true,
			wakeSources: { jobs: ["watcher"], agents: [], queued: false },
			getLastAssistantMessage: () => lastReply,
		});
		const controller = new EventController(ctx);
		const notify = vi.spyOn(controller, "sendCompletionNotification").mockImplementation(() => {});
		const settle = (message: AssistantMessage = makeAssistantMessage("stop")): Pause => {
			lastReply = message;
			return agentPause(true, [message]);
		};
		/** The session's last reply changes, as `/new` (none) or `/resume` (another session's) makes it. */
		const replaceLastReply = (message: AssistantMessage | undefined) => {
			lastReply = message;
		};
		const drain = async () => {
			running = false;
			Object.assign(ctx.session, { isRunActive: false, wakeSources: undefined });
			await controller.handleEvent(makeAgentEndEvent(lastReply ? [lastReply] : []));
			await flushMicrotasks();
		};
		return { fake, ctx, controller, notify, settle, drain, replaceLastReply };
	}

	it("Esc cancels the judge and leaves the IDE idle while the jobs keep running", async () => {
		const verdict = Promise.withResolvers<boolean | undefined>();
		const judge = vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockReturnValue(verdict.promise);
		const h = jobWaitHarness();
		Object.assign(h.ctx.session, { abort: async () => {} });
		await h.controller.handleEvent({ type: "agent_start" });
		await h.controller.handleEvent(h.settle());
		await h.controller.stopAwaitingAsyncWork();
		expect(judge.mock.calls[0]?.[1].signal?.aborted).toBe(true);
		verdict.resolve(true);
		Object.assign(h.ctx.session, { isRunActive: false });
		await h.controller.handleEvent(makeAgentEndEvent([makeAssistantMessage("stop")]));
		await flushMicrotasks();
		expect(h.fake.sent).toEqual(["working", "idle"]);
		expect(h.notify).not.toHaveBeenCalled();
	});

	it("settles a reply that needs the user as needs-input once, and the job drain keeps it", async () => {
		vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockResolvedValue(true);
		const h = jobWaitHarness();

		await h.controller.handleEvent({ type: "agent_start" });
		await h.controller.handleEvent(h.settle());
		await flushMicrotasks();
		expect(h.fake.sent).toEqual(["working", "needs-input"]);
		expect(h.controller.jobWaitNeedsInput).toBe(true);
		expect(h.notify).toHaveBeenCalledTimes(1);

		// The jobs end with no wake: the settled state is not demoted and not announced twice.
		await h.drain();
		expect(h.fake.sent).toEqual(["working", "needs-input"]);
		expect(h.notify).toHaveBeenCalledTimes(1);

		// The user replies: the verdict ends with the new run.
		await h.controller.handleEvent({ type: "agent_start" });
		await flushMicrotasks();
		expect(h.controller.jobWaitNeedsInput).toBe(false);
		expect(h.fake.sent).toEqual(["working", "needs-input", "working"]);
	});

	it("keeps the job wait for a no or a missing verdict", async () => {
		for (const verdict of [false, undefined]) {
			vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockResolvedValue(verdict);
			const h = jobWaitHarness();

			await h.controller.handleEvent({ type: "agent_start" });
			await h.controller.handleEvent(h.settle());
			await flushMicrotasks();
			expect(h.fake.sent).toEqual(["working"]);
			expect(h.notify).not.toHaveBeenCalled();

			await h.drain();
			expect(h.fake.sent).toEqual(["working", "done"]);
			expect(h.notify).toHaveBeenCalledTimes(1);
		}
	});

	it("drops a yes verdict that lands after a new run started", async () => {
		const verdict = Promise.withResolvers<boolean | undefined>();
		vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockReturnValue(verdict.promise);
		const h = jobWaitHarness();

		await h.controller.handleEvent({ type: "agent_start" });
		await h.controller.handleEvent(h.settle());
		await h.controller.handleEvent({ type: "agent_start" });
		verdict.resolve(true);
		await flushMicrotasks();

		expect(h.fake.sent).toEqual(["working"]);
		expect(h.controller.jobWaitNeedsInput).toBe(false);
		expect(h.notify).not.toHaveBeenCalled();
	});

	it("ends the verdict when the session's last reply changes, as after /new or /resume", async () => {
		const other = { ...makeAssistantMessage("stop"), timestamp: Date.now() + 60_000 } as AssistantMessage;
		for (const [label, nextReply] of [
			["new session", undefined],
			["resumed session", other],
		] as const) {
			vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockResolvedValue(true);
			const h = jobWaitHarness();
			await h.controller.handleEvent({ type: "agent_start" });
			await h.controller.handleEvent(h.settle());
			await flushMicrotasks();
			expect({ label, before: h.controller.jobWaitNeedsInput }).toEqual({ label, before: true });

			h.replaceLastReply(nextReply);
			expect({ label, after: h.controller.jobWaitNeedsInput }).toEqual({ label, after: false });
		}
	});

	it("drops a yes verdict that lands after the session changed", async () => {
		const verdict = Promise.withResolvers<boolean | undefined>();
		vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockReturnValue(verdict.promise);
		const h = jobWaitHarness();

		await h.controller.handleEvent({ type: "agent_start" });
		await h.controller.handleEvent(h.settle());
		h.replaceLastReply(undefined);
		verdict.resolve(true);
		await flushMicrotasks();

		expect(h.fake.sent).toEqual(["working"]);
		expect(h.notify).not.toHaveBeenCalled();
	});

	it("drops a yes verdict while a queued message waits for its turn", async () => {
		const verdict = Promise.withResolvers<boolean | undefined>();
		vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockReturnValue(verdict.promise);
		const h = jobWaitHarness();

		await h.controller.handleEvent({ type: "agent_start" });
		await h.controller.handleEvent(h.settle());
		Object.assign(h.ctx.session, { queuedMessageCount: 1 });
		verdict.resolve(true);
		await flushMicrotasks();

		expect(h.fake.sent).toEqual(["working"]);
		expect(h.controller.jobWaitNeedsInput).toBe(false);
	});

	it("keeps the verdict while the user views a running subagent and comes back", async () => {
		vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockResolvedValue(true);
		const h = jobWaitHarness();
		await h.controller.handleEvent({ type: "agent_start" });
		await h.controller.handleEvent(h.settle());
		await flushMicrotasks();

		// Focusing a streaming subagent replays its `agent_start` into the same controller.
		const main = h.ctx.viewSession;
		Object.assign(h.ctx, { viewSession: { ...h.ctx.session } });
		await h.controller.handleEvent({ type: "agent_start" });
		Object.assign(h.ctx, { viewSession: main });

		expect(h.controller.jobWaitNeedsInput).toBe(true);
	});

	it("asks no judge for a settle outside the trigger rules", async () => {
		const toolCall = {
			...makeAssistantMessage("stop"),
			content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }],
		} as unknown as AssistantMessage;
		// Each case breaks one rule of an otherwise judged settle `event`.
		const cases: Array<[string, (ctx: InteractiveModeContext, event: Pause) => Pause]> = [
			["no awaited async work", (_ctx, event) => ({ ...event, awaiting: false })],
			["aborted reply", (_ctx, event) => ({ ...event, messages: [makeAssistantMessage("aborted")] })],
			["error reply", (_ctx, event) => ({ ...event, messages: [makeAssistantMessage("error")] })],
			["reply with a tool call", (_ctx, event) => ({ ...event, messages: [toolCall] })],
			[
				"subagent view focused",
				(ctx, event) => {
					Object.assign(ctx, { viewSession: { ...ctx.session } });
					return event;
				},
			],
			[
				"speckit-auto run active",
				(ctx, event) => {
					Object.assign(ctx, { speckitAutoRunActive: true });
					return event;
				},
			],
			[
				"finished job result about to wake",
				(ctx, event) => {
					Object.assign(ctx.session, { hasPendingAsyncDelivery: () => true });
					return event;
				},
			],
			[
				"only another owner's work pending",
				(ctx, event) => {
					Object.assign(ctx.session, { hasRunningAsyncJobs: () => false });
					return event;
				},
			],
		];
		for (const [label, breakRule] of cases) {
			const judge = vi.spyOn(unexpectedStopClassifier, "classifyNeedsUser").mockResolvedValue(true);
			const h = jobWaitHarness();
			await h.controller.handleEvent({ type: "agent_start" });
			await h.controller.handleEvent(breakRule(h.ctx, h.settle()));
			await flushMicrotasks();
			expect({ label, calls: judge.mock.calls.length }).toEqual({ label, calls: 0 });
			expect(h.controller.jobWaitNeedsInput).toBe(false);
			judge.mockRestore();
		}
	});
});
