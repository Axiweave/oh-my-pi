import { beforeAll, afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import * as loopCondition from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import type { LoopConditionVerdict } from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import { createLoopLimitRuntime } from "@oh-my-pi/pi-coding-agent/modes/loop-limit";
import { cfgLoopMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode loop auto-submit", () => {
	const harness = useModeHarness({}, "all");
	let mode: InteractiveMode;
	let session: AgentSession;
	let pendingInput: Promise<SubmittedUserInput> | undefined;
	/** Session activity flags the loop gate reads; every test starts idle. */
	const busy = { isCompacting: false, isStreaming: false, hasPostPromptWork: false, isRunActive: false };

	beforeAll(async () => {
		({ mode, session } = harness);
		const filePath = path.join(harness.dir, "recap.md");
		await Bun.write(filePath, "---\nname: recap\n---\nSummarize recent changes.\n");
		mode.skillCommands.set("skill:recap", {
			name: "recap",
			description: "",
			filePath,
			baseDir: harness.dir,
			source: "test",
		});
	});

	beforeEach(() => {
		vi.useFakeTimers();
		cfgLoopMode.set(settings, "prompt");
		vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
		vi.spyOn(mode, "ensureWorkingRow").mockImplementation(() => {});
		for (const key in busy) {
			busy[key as keyof typeof busy] = false;
			Object.defineProperty(session, key, { configurable: true, get: () => busy[key as keyof typeof busy] });
		}
	});

	afterEach(async () => {
		mode.disableLoopMode("Loop mode disabled.");
		mode.cancelPendingSubmission();
		mode.composer.setDraft("");
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await pendingInput;
		pendingInput = undefined;
		mode.vibeModeEnabled = false;
		session.setVibeModeState(undefined);
		for (const key in busy) Reflect.deleteProperty(session, key);
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** Enables the loop (with `prompt`, when given) and collects what `getUserInput` resolves. */
	function armLoop(prompt?: string): SubmittedUserInput[] {
		const resolved: SubmittedUserInput[] = [];
		mode.loopModeEnabled = true;
		if (prompt !== undefined) mode.loopPrompt = prompt;
		pendingInput = mode.getUserInput();
		void pendingInput.then(input => resolved.push(input));
		return resolved;
	}

	/** Fires the loop timer and drains the follow-up microtasks. */
	async function tick(ms = 800): Promise<void> {
		vi.advanceTimersByTime(ms);
		for (let i = 0; i < 3; i++) await Promise.resolve();
	}

	function stubCondition(verdict: LoopConditionVerdict, command = "test -f GO") {
		mode.loopCondition = { command, until: false };
		return vi.spyOn(loopCondition, "evaluateLoopCondition").mockResolvedValue(verdict);
	}

	/** A condition that stays in flight until the returned `pending` settles. */
	function inFlightCondition() {
		const pending = Promise.withResolvers<LoopConditionVerdict>();
		let signal: AbortSignal | undefined;
		vi.spyOn(loopCondition, "evaluateLoopCondition").mockImplementation(async (_condition, options) => {
			signal = options.signal;
			return await pending.promise;
		});
		mode.loopCondition = { command: "sleep 30", until: false };
		return { pending, aborted: () => signal?.aborted };
	}

	function expectResetLoopDisabled(resolved: SubmittedUserInput[], showStatus: unknown): void {
		expect(resolved).toHaveLength(0);
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.loopPrompt).toBeUndefined();
		expect(showStatus).toHaveBeenCalledWith("Exit vibe mode before using reset loops. Loop mode disabled.");
	}

	// A paused run (`agent_pause` while background work holds it open) is not the
	// end of an iteration: neither the condition nor the budget runs until it ends.
	it.each(["isCompacting", "hasPostPromptWork", "isRunActive"] as const)(
		"holds the next iteration, its condition, and its budget while %s",
		async flag => {
			busy[flag] = true;
			const evaluate = stubCondition({ kind: "continue" });
			const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
			mode.loopLimit = { ...limit };
			const resolved = armLoop("check progress");

			await tick();
			expect(resolved).toHaveLength(0);
			expect(evaluate).not.toHaveBeenCalled();
			expect(mode.loopLimit).toEqual(limit);

			busy[flag] = false;
			await tick();
			expect(evaluate.mock.calls.map(call => call[0])).toEqual([{ command: "test -f GO", until: false }]);
			expect(mode.loopLimit).toEqual({ ...limit, remaining: 2 });
			expect(resolved.map(input => input.text)).toEqual(["check progress"]);
			expect(mode.loopModeEnabled).toBe(true);
		},
	);

	it("ends a loop whose time limit passed while the composer held a draft, keeping the draft", async () => {
		mode.loopLimit = { kind: "duration", durationMs: 60_000, deadlineMs: Date.now() - 1 };
		const resolved = armLoop("check progress");
		mode.composer.setDraft("half-typed message");

		await tick();
		expect(resolved).toHaveLength(0);
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.composer.text()).toBe("half-typed message");
	});

	it("does not recompact when a compact loop turn starts another prompt before resubmitting", async () => {
		cfgLoopMode.set(settings, "compact");
		const compact = vi.spyOn(mode, "handleCompactCommand").mockImplementation(async () => {
			busy.isStreaming = true;
			return "ok";
		});
		const resolved = armLoop("repeat after compact");

		await tick();
		expect(compact).toHaveBeenCalledTimes(1);
		expect(resolved).toHaveLength(0);

		busy.isStreaming = false;
		await tick();
		expect(compact).toHaveBeenCalledTimes(1);
		expect(resolved.map(input => input.text)).toEqual(["repeat after compact"]);
	});

	it("disables reset loops when vibe blocks the session transition", async () => {
		cfgLoopMode.set(settings, "reset");
		mode.vibeModeEnabled = true;
		const showStatus = vi.spyOn(mode, "showStatus");
		const resolved = armLoop("do not resubmit");

		await tick();
		expectResetLoopDisabled(resolved, showStatus);
	});

	it("reports waiting, running, paused, resumed, and disabled loop states", async () => {
		const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
		await mode.handleLoopCommand("3");
		expect(mode.statusLine.facts().loop).toEqual({ state: "waiting", limit });
		const steps: [() => void, "running" | "paused"][] = [
			[() => mode.setLoopPrompt("repeat this"), "running"],
			[() => mode.pauseLoop(), "paused"],
			[() => mode.setLoopPrompt("resume this"), "running"],
		];
		for (const [step, state] of steps) {
			step();
			expect(mode.statusLine.facts().loop).toEqual({ state, limit });
		}
		mode.disableLoopMode();
		expect(mode.statusLine.facts().loop).toBeUndefined();
	});

	it("replaces an active loop's prompt with /loop <prompt>; a bare /loop turns it off", async () => {
		await mode.handleLoopCommand("3");
		mode.setLoopPrompt("first body");
		const replacement = await mode.handleLoopCommand("second body");
		expect(replacement).toBe("second body");
		// The dispatcher submits the returned prompt, then arms it for later runs.
		mode.setLoopPrompt(replacement!);
		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.loopPrompt).toBe("second body");
		expect(await mode.handleLoopCommand("")).toBeUndefined();
		expect(mode.loopModeEnabled).toBe(false);
	});

	describe("continue condition", () => {
		// A halted iteration never ran, so `/loop 3 --until ...` keeps all 3 remaining.
		it("disables the loop without submitting or spending budget when the condition halts", async () => {
			const message = "Loop condition `bun test` is now satisfied. Loop mode disabled.";
			stubCondition({ kind: "halt", message }, "bun test");
			const showStatus = vi.spyOn(mode, "showStatus");
			const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
			mode.loopLimit = { ...limit };
			const observed = mode.loopLimit;
			const resolved = armLoop("fix the tests");

			await tick();
			expect(resolved).toHaveLength(0);
			expect(mode.loopModeEnabled).toBe(false);
			expect(showStatus).toHaveBeenCalledWith(message);
			expect(observed).toEqual(limit);
		});

		// Esc between iterations kills the condition and skips the iteration without
		// tearing down loop mode; the late verdict must not resurrect it.
		it("aborts an in-flight condition on pause and ignores its late verdict", async () => {
			const { pending, aborted } = inFlightCondition();
			const resolved = armLoop("keep going");
			await tick();
			expect(aborted()).toBe(false);

			mode.pauseLoop();
			expect(aborted()).toBe(true);
			expect(mode.loopModeEnabled).toBe(true);
			expect(mode.loopModePaused).toBe(true);

			pending.resolve({ kind: "continue" });
			await tick(0);
			expect(resolved).toHaveLength(0);
			expect(mode.loopModeEnabled).toBe(true);
		});

		// A manual submit supersedes the gate even when it repeats the loop prompt;
		// otherwise a `sleep 30`-style condition keeps running beside the new turn.
		it.each(["a different manual prompt", "keep going"])(
			"aborts an in-flight condition when a manual prompt (%s) supersedes it",
			async manual => {
				const { aborted } = inFlightCondition();
				armLoop("keep going");
				await tick();
				expect(aborted()).toBe(false);

				mode.setLoopPrompt(manual);
				expect(aborted()).toBe(true);
			},
		);

		// The pre-gate vibe guard is stale once the condition is awaiting; the loop
		// must disable on the entering /vibe transition, settled or still activating.
		it.each([
			["after /vibe settles", true],
			["while /vibe tool activation is in flight", false],
		])("disables a reset loop when the condition resolves %s", async (_label, vibeSettles) => {
			cfgLoopMode.set(settings, "reset");
			const { pending } = inFlightCondition();
			const clear = vi.spyOn(mode, "handleClearCommand");
			const showStatus = vi.spyOn(mode, "showStatus");
			const vibeGate = Promise.withResolvers<void>();
			if (vibeSettles) vibeGate.resolve();
			vi.spyOn(session, "activateVibeTools").mockImplementation(() => vibeGate.promise);
			const resolved = armLoop("reset me");
			await tick();

			const vibeEnter = mode.handleVibeModeCommand();
			if (vibeSettles) await vibeEnter;
			else await tick(0);
			expect(mode.vibeModeEnabled).toBe(vibeSettles);

			pending.resolve({ kind: "continue" });
			await tick(0);
			expect(clear).not.toHaveBeenCalled();
			expectResetLoopDisabled(resolved, showStatus);

			vibeGate.resolve();
			await vibeEnter;
			expect(mode.vibeModeEnabled).toBe(true);
		});
	});

	it("resubmits a /skill: prompt dispatched inline by the submit handler", async () => {
		new InputController(mode).setupEditorSubmitHandler();
		const promptCustomMessage = vi.spyOn(session, "promptCustomMessage").mockResolvedValue(true);
		mode.disableLoopMode();
		const resolved = armLoop();

		await mode.composer.onSubmit?.("/skill:recap go", ["/skill:recap go"]);
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(mode.loopPrompt).toBe("/skill:recap go");
		expect(resolved).toHaveLength(0);

		await tick();
		expect(resolved.map(input => input.text)).toEqual(["/skill:recap go"]);
	});

	// A plain loop prompt paints an optimistic user row; a skill's row comes from
	// the dispatched custom message instead.
	it.each([
		["/skill:recap go", 0],
		["repeat this", 1],
	])("paints the right optimistic user rows when resubmitting %s", async (prompt, rows) => {
		const resolved = armLoop(prompt);

		await tick();
		expect(resolved.map(input => input.text)).toEqual([prompt]);
		expect(mode.addMessageToChat).toHaveBeenCalledTimes(rows);
	});

	describe("every interval", () => {
		const MINUTE = 60_000;
		let runs: { text: string; at: number }[] = [];

		beforeEach(() => {
			runs = [];
		});

		afterEach(() => {
			setSystemTime();
			mode.composer.clearDraft({ recall: false });
		});

		// The run loop calls getUserInput once each turn ends; record when each run is submitted.
		function waitForRun(): void {
			pendingInput = mode.getUserInput();
			void pendingInput.then(input => runs.push({ text: input.text, at: Date.now() }));
		}

		function startIntervalLoop(intervalMs: number, prompt = "tick"): number {
			mode.loopModeEnabled = true;
			mode.loopIntervalMs = intervalMs;
			mode.setLoopPrompt(prompt);
			return Date.now();
		}

		const GAP_SEED = 0x6a9;
		it(`starts each run exactly one interval after the previous run started (seed ${GAP_SEED})`, async () => {
			let state = GAP_SEED;
			let lastStart = startIntervalLoop(MINUTE);
			for (let i = 0; i < 5; i++) {
				state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
				const turnMs = state % 59_000;
				busy.isStreaming = true;
				await tick(turnMs);
				busy.isStreaming = false;
				waitForRun();
				await tick(lastStart + MINUTE - Date.now() - 1);
				expect({ turnMs, runs: runs.length }).toEqual({ turnMs, runs: i });
				await tick(1);
				expect({ turnMs, runs: runs.length, gap: runs[i]?.at - lastStart }).toEqual({
					turnMs,
					runs: i + 1,
					gap: MINUTE,
				});
				lastStart = runs[i].at;
			}
		});

		it("runs once, 800 ms after idle, when a turn outlasts the interval, and never while busy", async () => {
			startIntervalLoop(MINUTE);
			busy.isStreaming = true;
			await tick(90_000);
			busy.isStreaming = false;
			waitForRun();
			await tick(799);
			expect(runs).toHaveLength(0);
			await tick(1);
			expect(runs).toHaveLength(1);

			// Armed while the next turn still runs: due passes ten times over, nothing runs.
			busy.isStreaming = true;
			waitForRun();
			await tick(10 * MINUTE);
			expect(runs).toHaveLength(1);
			busy.isStreaming = false;
			await tick(800);
			expect(runs).toHaveLength(2);
			await tick(10 * MINUTE);
			expect(runs).toHaveLength(2);
		});

		it("runs once right after a wall-clock jump past the due time (system sleep)", async () => {
			startIntervalLoop(15 * MINUTE);
			waitForRun();
			setSystemTime(new Date(Date.now() + 20 * MINUTE));
			await tick(1_000);
			expect(runs).toHaveLength(1);
		});

		it.each([
			["with", MINUTE],
			["without", undefined],
		])("keeps the draft text and images when a loop run starts %s an interval", async (_label, intervalMs) => {
			const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
			mode.composer.setDraft("draft");
			mode.composer.attachImage(image);
			const original = mode.composer.text();
			startIntervalLoop(intervalMs as number);
			waitForRun();
			await tick(MINUTE);
			expect(runs).toHaveLength(1);
			expect(mode.composer.text()).toBe(original);
			expect(mode.composer.pendingImages).toEqual([image]);
		});

		it("keeps the 800 ms resubmit without an interval", async () => {
			mode.loopModeEnabled = true;
			mode.setLoopPrompt("tick");
			waitForRun();
			await tick(799);
			expect(runs).toHaveLength(0);
			await tick(1);
			expect(runs).toHaveLength(1);
		});

		it("stops after the count limit, with every run on schedule and no extra wait", async () => {
			const showStatus = vi.spyOn(mode, "showStatus");
			mode.loopLimit = createLoopLimitRuntime({ kind: "iterations", iterations: 2 });
			const start = startIntervalLoop(MINUTE);
			for (let i = 0; i < 2; i++) {
				waitForRun();
				await tick(MINUTE);
			}
			expect(runs.map(run => run.at - start)).toEqual([MINUTE, 2 * MINUTE]);
			// The budget is spent: the loop ends on the next tick, not one interval later.
			waitForRun();
			await tick(800);
			expect(runs).toHaveLength(2);
			expect(mode.loopModeEnabled).toBe(false);
			expect(showStatus).toHaveBeenCalledWith("Loop limit reached. Loop mode disabled.");
		});

		it("stops at the time limit, with every run on schedule", async () => {
			mode.loopLimit = createLoopLimitRuntime({ kind: "duration", durationMs: 60 * MINUTE });
			const start = startIntervalLoop(15 * MINUTE);
			for (let i = 0; i < 4; i++) {
				waitForRun();
				await tick(15 * MINUTE);
			}
			expect(runs.map(run => run.at - start)).toEqual([15 * MINUTE, 30 * MINUTE, 45 * MINUTE]);
			expect(mode.loopModeEnabled).toBe(false);
		});

		it("checks the condition at each due time, not when the wait starts", async () => {
			const checkedAt: number[] = [];
			vi.spyOn(loopCondition, "evaluateLoopCondition").mockImplementation(async () => {
				checkedAt.push(Date.now());
				return { kind: "continue" };
			});
			mode.loopCondition = { command: "true", until: false };
			const start = startIntervalLoop(MINUTE);
			for (let i = 0; i < 3; i++) {
				waitForRun();
				await tick(MINUTE);
			}
			expect(checkedAt.map(at => at - start)).toEqual([MINUTE, 2 * MINUTE, 3 * MINUTE]);
			expect(runs).toHaveLength(3);
		});

		it("compacts once for each due run and never during the wait", async () => {
			cfgLoopMode.set(settings, "compact");
			const compact = vi.spyOn(mode, "handleCompactCommand").mockResolvedValue("ok");
			startIntervalLoop(MINUTE);
			waitForRun();
			await tick(MINUTE - 1);
			expect(compact).not.toHaveBeenCalled();
			await tick(1);
			expect(compact).toHaveBeenCalledTimes(1);
			expect(runs).toHaveLength(1);
		});

		describe("replace and status", () => {
			it("keeps the prompt and moves the due time", async () => {
				const start = startIntervalLoop(MINUTE);
				waitForRun();
				await tick(10_000);
				expect(await mode.handleLoopCommand("every 120s")).toBeUndefined();
				expect(mode.loopPrompt).toBe("tick");
				await tick(start + 2 * MINUTE - Date.now() - 1);
				expect(runs).toHaveLength(0);
				await tick(1);
				expect(runs).toEqual([{ text: "tick", at: start + 2 * MINUTE }]);
			});

			it("hands a new prompt back to the dispatcher", async () => {
				startIntervalLoop(MINUTE);
				expect(await mode.handleLoopCommand("every 30s other")).toBe("other");
				expect(mode.loopIntervalMs).toBe(30_000);
			});

			it("every +<duration> runs nothing now and the first run one interval later", async () => {
				const start = Date.now();
				waitForRun();
				expect(await mode.handleLoopCommand("every +60s tick")).toBeUndefined();
				expect(mode.loopPrompt).toBe("tick");
				await tick(MINUTE - 1);
				expect(runs).toHaveLength(0);
				await tick(1);
				expect(runs).toEqual([{ text: "tick", at: start + MINUTE }]);
			});

			it("changes nothing on an invalid replace", async () => {
				vi.spyOn(mode, "showError").mockImplementation(() => {});
				mode.loopLimit = createLoopLimitRuntime({ kind: "iterations", iterations: 5 });
				const start = startIntervalLoop(MINUTE);
				const limit = mode.loopLimit;
				waitForRun();
				expect(await mode.handleLoopCommand("every 1.5h")).toBeUndefined();
				expect(mode.showError).toHaveBeenCalledTimes(1);
				expect({ on: mode.loopModeEnabled, prompt: mode.loopPrompt, interval: mode.loopIntervalMs }).toEqual({
					on: true,
					prompt: "tick",
					interval: MINUTE,
				});
				expect(mode.loopLimit).toBe(limit);
				await tick(MINUTE);
				expect(runs).toEqual([{ text: "tick", at: start + MINUTE }]);
			});

			it("clears the parts that the replace leaves out", async () => {
				await mode.handleLoopCommand("3 every 60s --until 'x'");
				expect(await mode.handleLoopCommand("every 60s")).toBeUndefined();
				expect(mode.loopLimit).toBeUndefined();
				expect(mode.loopCondition).toBeUndefined();
				expect(mode.loopIntervalMs).toBe(MINUTE);
			});

			it("turns the loop off on a bare /loop", async () => {
				startIntervalLoop(MINUTE);
				await mode.handleLoopCommand("");
				expect(mode.loopModeEnabled).toBe(false);
				expect(mode.loopIntervalMs).toBeUndefined();
			});

			it("arms nothing for a replace during a turn; the turn end arms the new interval", async () => {
				const start = startIntervalLoop(MINUTE);
				busy.isStreaming = true;
				await mode.handleLoopCommand("every 120s");
				expect(mode.statusLine.facts().loop?.nextRunAt).toBeUndefined();
				await tick(30_000);
				busy.isStreaming = false;
				waitForRun();
				await tick(start + 2 * MINUTE - Date.now());
				expect(runs).toEqual([{ text: "tick", at: start + 2 * MINUTE }]);
			});

			it("does not run after Esc pauses the wait", async () => {
				startIntervalLoop(MINUTE);
				waitForRun();
				await tick(10_000);
				mode.pauseLoop();
				await tick(5 * MINUTE);
				expect(runs).toHaveLength(0);
			});

			it("restarts the schedule from a new /loop prompt sent during the wait", async () => {
				const start = startIntervalLoop(MINUTE);
				waitForRun();
				await tick(20_000);
				mode.setLoopPrompt("new");
				mode.onInputCallback?.({ text: "new", cancelled: false, started: false });
				waitForRun();
				await tick(MINUTE - 1);
				expect(runs).toHaveLength(1);
				await tick(1);
				expect(runs[1]).toEqual({ text: "new", at: start + 20_000 + MINUTE });
			});

			it("runs a prompt typed during the wait once and keeps the loop prompt", async () => {
				new InputController(mode).setupEditorSubmitHandler();
				const start = startIntervalLoop(MINUTE);
				waitForRun();
				await tick(20_000);
				await mode.composer.onSubmit?.("side question", ["side question"]);
				expect(mode.loopPrompt).toBe("tick");
				waitForRun();
				await tick(start + MINUTE - Date.now());
				expect(runs.map(run => run.text)).toEqual(["side question", "tick"]);
			});

			it("keeps the loop prompt through Esc; a typed prompt does not resume it, /loop with args does", async () => {
				new InputController(mode).setupEditorSubmitHandler();
				startIntervalLoop(MINUTE);
				waitForRun();
				mode.pauseLoop();
				await mode.composer.onSubmit?.("hello", ["hello"]);
				expect({ prompt: mode.loopPrompt, paused: mode.loopModePaused }).toEqual({ prompt: "tick", paused: true });
				waitForRun();
				await tick(5 * MINUTE);
				expect(runs.map(run => run.text)).toEqual(["hello"]);
				expect(await mode.handleLoopCommand("every 60s")).toBeUndefined();
				await tick(800);
				expect(runs.map(run => run.text)).toEqual(["hello", "tick"]);
			});

			it("keeps a reset loop running across the new session of its own reset", async () => {
				cfgLoopMode.set(settings, "reset");
				const clear = vi.spyOn(mode, "handleClearCommand").mockImplementation(async () => {
					await session.newSession();
				});
				const sessionId = session.sessionManager.getSessionId();
				mode.loopModeEnabled = true;
				mode.setLoopPrompt("tick");
				waitForRun();
				await tick(800);
				expect(clear).toHaveBeenCalledTimes(1);
				await clear.mock.results[0]?.value;
				await tick(0);
				expect(session.sessionManager.getSessionId()).not.toBe(sessionId);
				expect(mode.loopModeEnabled).toBe(true);
				expect(runs.map(run => run.text)).toEqual(["tick"]);
			});

			it("pauses a reset loop and runs nothing when a hook cancels the reset", async () => {
				cfgLoopMode.set(settings, "reset");
				// A cancelled newSession keeps the session id.
				const clear = vi.spyOn(mode, "handleClearCommand").mockResolvedValue();
				const showStatus = vi.spyOn(mode, "showStatus");
				mode.loopModeEnabled = true;
				mode.setLoopPrompt("tick");
				waitForRun();
				await tick(800);
				await tick(0);
				expect(clear).toHaveBeenCalledTimes(1);
				expect(runs).toEqual([]);
				expect(mode.loopModePaused).toBe(true);
				expect(mode.loopPrompt).toBe("tick");
				expect(showStatus).toHaveBeenCalledWith(
					"Loop paused: the session reset was cancelled. /loop with arguments resumes it.",
				);
				await tick(5 * MINUTE);
				expect(runs).toEqual([]);
			});

			it("starts no run while a session switch is pending", async () => {
				// Hold a real newSession open after its transition starts.
				const held = Promise.withResolvers<void>();
				vi.spyOn(session, "abort").mockImplementation(() => held.promise);
				mode.loopModeEnabled = true;
				mode.setLoopPrompt("tick");
				waitForRun();
				const switching = session.newSession();
				expect(session.isSessionTransitioning).toBe(true);
				await tick(5_000);
				expect(runs).toEqual([]);
				expect(mode.loopModeEnabled).toBe(true);
				held.resolve();
				await switching;
				await tick(5_000);
				expect(mode.loopModeEnabled).toBe(false);
				expect(runs).toEqual([]);
			});

			// Model check over generated command sequences. Invariants after every step:
			// the loop prompt changes only on enable, disable, the first prompt while the
			// loop waits, or `/loop … <prompt>`; a disabled loop has no prompt; Esc keeps
			// the prompt; a scheduled run sends exactly the loop prompt, and only when the
			// loop is on, not paused, and has a prompt.
			const MODEL_SEED = 0x10091;
			const OP_KINDS = [
				"typed",
				"skill",
				"steer",
				"esc",
				"loopPrompt",
				"loopArgs",
				"bareLoop",
				"switch",
				"cancelledSwitch",
				"tick",
			] as const;
			type Op = { kind: (typeof OP_KINDS)[number]; text: string };

			async function resetLoop(): Promise<void> {
				mode.disableLoopMode();
				mode.onInputCallback?.({ text: "", cancelled: true, started: false });
				await pendingInput;
				vi.clearAllTimers();
				busy.isStreaming = false;
				runs = [];
			}

			/** Runs `ops` from a disabled loop; returns the first broken invariant, if any. */
			async function checkOps(ops: Op[]): Promise<string | undefined> {
				await resetLoop();
				const model = { enabled: false, prompt: undefined as string | undefined, paused: false };
				for (const [step, op] of ops.entries()) {
					if (!mode.onInputCallback) waitForRun();
					const before = runs.length;
					switch (op.kind) {
						case "typed":
						case "skill":
							await mode.composer.onSubmit?.(op.text, [op.text]);
							if (model.enabled && model.prompt === undefined && !model.paused) model.prompt = op.text;
							break;
						case "steer":
							busy.isStreaming = true;
							await mode.composer.onSubmit?.(op.text, [op.text]);
							busy.isStreaming = false;
							break;
						case "esc":
							if (mode.loopModeEnabled) mode.pauseLoop();
							if (model.enabled) model.paused = true;
							break;
						case "loopPrompt":
							await mode.composer.onSubmit?.(`/loop every 60s ${op.text}`, [`/loop every 60s ${op.text}`]);
							Object.assign(model, { enabled: true, prompt: op.text, paused: false });
							break;
						case "loopArgs":
							await mode.composer.onSubmit?.("/loop every 60s", ["/loop every 60s"]);
							if (!model.enabled) model.prompt = undefined;
							Object.assign(model, { enabled: true, paused: false });
							break;
						case "bareLoop":
							await mode.composer.onSubmit?.("/loop", ["/loop"]);
							Object.assign(model, { enabled: !model.enabled, prompt: undefined, paused: false });
							break;
						case "switch":
							await session.newSession();
							Object.assign(model, { enabled: false, prompt: undefined, paused: false });
							break;
						case "cancelledSwitch":
							await mode.prepareSessionSwitch();
							break;
						case "tick": {
							await tick(MINUTE + 1_000);
							const sent = runs.slice(before).map(run => run.text);
							const due = model.enabled && !model.paused && model.prompt !== undefined ? [model.prompt] : [];
							if (!Bun.deepEquals(sent, due)) {
								return `step ${step} tick sent ${JSON.stringify(sent)}, expected ${JSON.stringify(due)}`;
							}
							break;
						}
					}
					await tick(0);
					const actual = {
						enabled: mode.loopModeEnabled,
						prompt: mode.loopPrompt,
						paused: mode.loopModeEnabled && mode.loopModePaused,
					};
					const expected = { ...model, paused: model.enabled && model.paused };
					if (!Bun.deepEquals(actual, expected)) {
						return `step ${step} ${op.kind}: state ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`;
					}
				}
				return undefined;
			}

			it(`keeps the loop prompt model over generated command sequences (seed ${MODEL_SEED})`, async () => {
				vi.spyOn(session, "promptCustomMessage").mockResolvedValue(true);
				vi.spyOn(session, "prompt").mockResolvedValue(true);
				new InputController(mode).setupEditorSubmitHandler();

				let state = MODEL_SEED;
				const next = (limit: number) => {
					state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
					return state % limit;
				};
				for (let sequence = 0; sequence < 40; sequence++) {
					const ops = Array.from({ length: 16 }, (_, index): Op => {
						const kind = OP_KINDS[next(OP_KINDS.length)];
						return { kind, text: kind === "skill" ? `/skill:recap ${index}` : `${kind} ${index}` };
					});
					if (!(await checkOps(ops))) continue;
					// Shrink: drop each op that the failure does not need.
					let smallest = ops;
					for (let index = smallest.length - 1; index >= 0; index--) {
						const candidate = smallest.toSpliced(index, 1);
						if (await checkOps(candidate)) smallest = candidate;
					}
					const failure = await checkOps(smallest);
					throw new Error(
						`seed ${MODEL_SEED} sequence ${sequence}: ${failure}\nops: ${JSON.stringify(smallest.map(op => op.kind))}`,
					);
				}
			});

			it("shows the next run time only while the loop waits", async () => {
				const lastNextRunAt = () => mode.statusLine.facts().loop?.nextRunAt;
				const start = startIntervalLoop(MINUTE);
				waitForRun();
				expect(lastNextRunAt()).toBe(start + MINUTE);
				await tick(MINUTE);
				expect(runs).toHaveLength(1);
				expect(lastNextRunAt()).toBeUndefined();

				// Armed during a turn (as after a compaction-queued prompt): shown once idle.
				busy.isStreaming = true;
				waitForRun();
				expect(lastNextRunAt()).toBeUndefined();
				busy.isStreaming = false;
				await tick(1_000);
				expect(lastNextRunAt()).toBe(start + 2 * MINUTE);

				mode.pauseLoop();
				expect(lastNextRunAt()).toBeUndefined();
			});
		});
	});
});
