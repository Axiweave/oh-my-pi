import { describe, expect, it } from "bun:test";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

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

/** Drain the notify → then/catch → finally (→ re-flush) microtask chain deterministically. */
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

function makeHarness(isStreaming: boolean, answered = false) {
	const fake = fakeIdeManager();
	const ctx = createInteractiveModeContext({
		mcpManager: fake.manager,
		session: { isStreaming, messages: answered ? [assistantMessage()] : [] },
	});
	attachTerminal(ctx);
	return { ctx, fake, controller: new ExtensionUiController(ctx) };
}

describe("ExtensionUiController IDE session-state publishing", () => {
	it("a presented dialog reports needs-input and settling returns to working while streaming", async () => {
		const { fake, controller } = makeHarness(true);

		const abortA = new AbortController();
		const promiseA = controller.showHookSelector("A", ["a1", "a2"], { signal: abortA.signal });
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input"]);

		abortA.abort();
		await promiseA;
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input", "working"]);
	});

	it("queued dialogs stay needs-input with no intermediate working", async () => {
		const { fake, controller } = makeHarness(true);

		const abortA = new AbortController();
		const abortB = new AbortController();
		const promiseA = controller.showHookSelector("A", ["a1", "a2"], { signal: abortA.signal });
		const promiseB = controller.showHookSelector("B", ["b1", "b2"], { signal: abortB.signal });
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input"]);

		abortA.abort();
		await promiseA;
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input"]);

		abortB.abort();
		await promiseB;
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input", "working"]);
	});

	it("settling outside a turn returns to idle when nothing has run", async () => {
		const { fake, controller } = makeHarness(false);

		const abortA = new AbortController();
		const promiseA = controller.showHookSelector("A", ["a1", "a2"], { signal: abortA.signal });
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input"]);

		abortA.abort();
		await promiseA;
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input", "idle"]);
	});

	it("settling outside a turn restores how the last turn ended", async () => {
		const { fake, controller } = makeHarness(false, true);

		const abortA = new AbortController();
		const promiseA = controller.showHookSelector("A", ["a1"], { signal: abortA.signal });
		await flushMicrotasks();
		abortA.abort();
		await promiseA;
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input", "done"]);
	});

	it("a dialog aborted before its turn never reports", async () => {
		const { fake, controller } = makeHarness(true);

		const abortA = new AbortController();
		const abortB = new AbortController();
		const promiseA = controller.showHookSelector("A", ["a1"], { signal: abortA.signal });
		const promiseB = controller.showHookSelector("B", ["b1"], { signal: abortB.signal });
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input"]);

		abortB.abort();
		await promiseB;
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input"]);

		abortA.abort();
		await promiseA;
		await flushMicrotasks();
		expect(fake.sent).toEqual(["needs-input", "working"]);
	});
});
