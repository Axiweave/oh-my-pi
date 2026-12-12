/**
 * Exiting plan mode mid-stream aborts the in-flight turn (#9699).
 * `/plan` pauses and then turns plan mode off without approving the draft.
 */
import { describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import {
	CORE_PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	convertToLlm,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode plan mode exit", () => {
	let streamFn: StreamFn | undefined;
	const h = useModeHarness({
		eventBus: true,
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: {
			convertToLlm,
			streamFn: (...args) => {
				if (!streamFn) throw new Error("No test stream configured");
				return streamFn(...args);
			},
		},
	});

	it("aborts the in-flight turn when exited mid-stream (#9699)", async () => {
		const { mode, session } = h;
		const started = Promise.withResolvers<void>();
		let abortReason: unknown;
		streamFn = (_model, _context, options) => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				options?.signal?.addEventListener(
					"abort",
					() => {
						abortReason = options.signal?.reason;
						stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
					},
					{ once: true },
				);
				started.resolve();
			});
			return stream;
		};

		await mode.handlePlanModeCommand();
		const prompt = session.prompt("Investigate and plan");
		await started.promise;
		expect(session.isStreaming).toBe(true);

		await mode.handlePlanModeCommand();
		await prompt;

		expect(mode.planModeEnabled).toBe(false);
		expect(session.isStreaming).toBe(false);
		expect(session.getPlanModeState()).toBeUndefined();
		expect(abortReason).toBe(USER_INTERRUPT_LABEL);
	});

	it("third /plan returns the session to mode 'none' instead of re-entering plan", async () => {
		const { mode, session } = h;
		// First /plan → enter plan mode.
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		expect(mode.planModePaused).toBe(false);
		expect(session.sessionManager.buildSessionContext().mode).toBe("plan");

		// Second /plan → pause (PLAN.md is empty so no confirm prompt).
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(mode.planModePaused).toBe(true);
		expect(session.sessionManager.buildSessionContext().mode).toBe("plan_paused");

		// Third /plan → fully disable. Pre-fix this re-entered plan mode and the
		// session cycled forever between plan ↔ plan_paused.
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(mode.planModePaused).toBe(false);
		expect(session.sessionManager.buildSessionContext().mode).toBe("none");
	});

	it("after exiting through paused, /plan starts a fresh plan session (not a re-entry)", async () => {
		const { mode, session } = h;
		await mode.handlePlanModeCommand(); // enter
		await mode.handlePlanModeCommand(); // pause
		await mode.handlePlanModeCommand(); // off — clears the reentry marker

		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		// `reentry` mirrors `#planModeHasEntered`. The fresh /plan after a full
		// exit should look like a first entry, not a resume, so plan-mode prompts
		// don't read "you're back in plan mode" on what is logically a new run.
		expect(session.getPlanModeState()?.reentry).toBe(false);
	});

	it("keeps an active debate workflow when /plan requests another workflow", async () => {
		const { mode, session } = h;
		await mode.handlePlanModeCommand(undefined, undefined, "debate");
		const warning = vi.spyOn(mode, "showWarning");

		await mode.handlePlanModeCommand(undefined, undefined, "parallel");

		expect(session.getPlanModeState()?.workflow).toBe("debate");
		expect(mode.planModeEnabled).toBe(true);
		expect(warning).toHaveBeenCalledWith("Plan mode is already active with the debate workflow.");
	});

	it("allows /plan to exit an active plan mode after plan.enabled is disabled", async () => {
		await h.mode.handlePlanModeCommand();
		cfgPlanEnabled.set(h.session.settings, false);
		vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(true);

		await h.mode.handlePlanModeCommand();

		expect(h.mode.planModeEnabled).toBe(false);
		expect(h.session.sessionManager.buildSessionContext().mode).toBe("plan_paused");
		await h.mode.handlePlanModeCommand();
		expect(h.session.sessionManager.buildSessionContext().mode).toBe("none");
	});

	it("removes stale plan restrictions from the first turn after exit", async () => {
		const { mode, session } = h;
		const contexts: string[] = [];
		streamFn = (_model, context) => {
			contexts.push(JSON.stringify(context));
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Done") });
			});
			return stream;
		};

		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		await session.prompt("Investigate and plan");
		const marker = expect.objectContaining({ role: "custom", customType: CORE_PLAN_MODE_CONTEXT_MESSAGE_TYPE });
		// Automatic plan context is live only. Older transcripts can still contain it.
		expect(session.messages).toContainEqual(marker);
		expect(session.sessionManager.buildSessionContext({ transcript: true }).messages).not.toContainEqual(marker);
		session.sessionManager.appendCustomMessageEntry(
			CORE_PLAN_MODE_CONTEXT_MESSAGE_TYPE,
			"Plan mode active. NEVER run state-changing commands.",
			false,
		);
		expect(session.sessionManager.buildSessionContext({ transcript: true }).messages).toContainEqual(marker);
		expect(session.sessionManager.buildSessionContext().messages).not.toContainEqual(marker);

		await session.prompt("Refine the plan");
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(mode.planModePaused).toBe(true);
		expect(session.getPlanModeState()).toBeUndefined();
		await session.prompt("Commit the completed change");

		expect(contexts).toHaveLength(3);
		expect(contexts[0]).toContain("Plan mode active.");
		expect(contexts[1].split("Plan mode active.")).toHaveLength(2);
		expect(contexts[2]).not.toContain("Plan mode active.");
		expect(contexts[2]).not.toContain("NEVER run state-changing commands");
	});
});
