/** Drive the approval broker through a real tool and the interactive approval dialog. */
import { describe, expect, it, vi } from "bun:test";
import { Agent, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRuntime, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { APPROVE_ARM_MS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/approval-dialog";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { noopContextActions, noopExtensionActions } from "../../helpers/sdk-bare-session";
import { useControllerEnv } from "../../helpers/ucodingagen14";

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

function makeHarness() {
	const fake = fakeIdeManager();
	let uiContext: ExtensionUIContext | undefined;
	const ctx = createInteractiveModeContext({
		mcpManager: fake.manager,
		session: {
			agent: new Agent(),
			isStreaming: true,
			getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
		},
		setToolUIContext: (context, hasUI) => {
			expect(hasUI).toBe(true);
			uiContext = context;
		},
		addAutocompleteProvider: vi.fn(),
	});
	const term = attachTerminal(ctx);
	const controller = new ExtensionUiController(ctx);
	const approval = ctx.shell.dock.slot("approval");
	// ApprovalDialog captures Date.now at mount. Advance that same clock before sending the key.
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
	return {
		fake,
		approval,
		async init() {
			await controller.initHooksAndCustomTools();
			if (!uiContext) throw new Error("Missing extension UI context");
			return uiContext;
		},
		async waitForApproval() {
			for (let i = 0; i < 20 && !approval.occupied(); i++) await Promise.resolve();
			expect(approval.occupied()).toBe(true);
		},
		answer(key: string) {
			clock.mockReturnValue(Date.now() + APPROVE_ARM_MS);
			term.press(key);
			expect(approval.occupied()).toBe(false);
		},
	};
}

/** `createRunner()` from extension-context-async-jobs.test.ts: an ExtensionRunner with no extensions. */
function createRunner(): ExtensionRunner {
	const runtime = {
		flagValues: new Map(),
		pendingProviderRegistrations: [],
	} as unknown as ExtensionRuntime;
	return new ExtensionRunner([], runtime, "/tmp", fakeSessionManager, {} as never);
}

/** `approvalTool` from extensions-runner.test.ts, with a caller-controlled execute so the test can
 *  observe IDE state between approval and tool completion. */
function makeApprovalTool() {
	const executeDeferred = Promise.withResolvers<void>();
	const tool = {
		name: "dangerous_tool",
		label: "Dangerous Tool",
		description: "Test tool",
		parameters: {} as never,
		approval: "exec" as const,
		execute: () => executeDeferred.promise.then(() => ({ content: [{ type: "text" as const, text: "ok" }] })),
	} as unknown as AgentTool;
	return { tool, executeDeferred };
}

const fakeSessionManager = { getCwd: () => "/tmp", getSessionId: () => "test-session" } as never;
const modelRegistry = {} as never;

/** The execute-time `AgentToolContext` literal from extensions-runner.test.ts, generalized for approval-mode/policy overrides. */
function context(extra: Record<string, unknown> & { approval?: Record<string, unknown> } = {}): AgentToolContext {
	return {
		sessionManager: fakeSessionManager,
		modelRegistry,
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		settings: Settings.isolated({
			"tools.approvalMode": "always-ask",
			"tools.approval": extra.approval ?? {},
		}),
		...extra,
	} as unknown as AgentToolContext;
}

describe("Approval flow IDE session-state publishing", () => {
	it("an ordinary approval reports needs-input and returns to working before the tool finishes", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const runner = createRunner();
		runner.initialize(noopExtensionActions(), noopContextActions(), undefined, ui);
		expect(runner.hasUI()).toBe(true);

		const { tool, executeDeferred } = makeApprovalTool();
		const wrapper = new ExtensionToolWrapper(tool, runner) as ExtensionToolWrapper<any>;

		const execution = wrapper.execute("call-1", {}, undefined, undefined, context({}));
		await harness.waitForApproval();
		expect(harness.fake.sent).toEqual(["needs-input"]);

		harness.answer("enter");
		await flushMicrotasks();
		expect(harness.fake.sent).toEqual(["needs-input", "working"]);

		executeDeferred.resolve();
		await execution;
		expect(harness.fake.sent).toEqual(["needs-input", "working"]);
	});

	it("pending provider safety checks report needs-input even under yolo", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const runner = createRunner();
		runner.initialize(noopExtensionActions(), noopContextActions(), undefined, ui);

		const { tool, executeDeferred } = makeApprovalTool();
		const wrapper = new ExtensionToolWrapper(tool, runner) as ExtensionToolWrapper<any>;

		const toolContext = context({
			settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
			toolCall: {
				batchId: "b",
				index: 0,
				total: 1,
				toolCalls: [{ id: "call-2", name: "dangerous_tool" }],
				providerMetadata: {
					type: "computer",
					providerItemId: "item",
					actions: [],
					pendingSafetyChecks: [{ id: "sc-1", code: "malicious_instructions", message: "check" }],
				},
			},
		});
		const execution = wrapper.execute("call-2", {}, undefined, undefined, toolContext);
		await harness.waitForApproval();
		expect(harness.fake.sent).toEqual(["needs-input"]);

		harness.answer("enter");
		await flushMicrotasks();
		expect(harness.fake.sent).toEqual(["needs-input", "working"]);
		expect(toolContext.providerSafetyApproved).toBe(true);

		// Let the tool call settle so it does not leak into the next test.
		executeDeferred.resolve();
		await execution;
	});

	it("an approved call reports nothing while a different input still reports needs-input", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const runner = createRunner();
		runner.initialize(noopExtensionActions(), noopContextActions(), undefined, ui);

		const bypassed = makeApprovalTool();
		const bypassedWrapper = new ExtensionToolWrapper(bypassed.tool, runner) as ExtensionToolWrapper<any>;
		const bypassExecution = bypassedWrapper.execute(
			"call-3",
			{},
			undefined,
			undefined,
			context({ acpApprovedArgs: {} }),
		);
		bypassed.executeDeferred.resolve();
		await bypassExecution;
		expect(harness.fake.sent).toEqual([]);
		expect(harness.approval.occupied()).toBe(false);

		const prompted = makeApprovalTool();
		const promptedWrapper = new ExtensionToolWrapper(prompted.tool, runner) as ExtensionToolWrapper<any>;
		const promptedExecution = promptedWrapper.execute(
			"call-4",
			{},
			undefined,
			undefined,
			context({ acpApprovedArgs: { changed: true }, approval: { dangerous_tool: "prompt" } }),
		);
		await harness.waitForApproval();
		expect(harness.fake.sent).toEqual(["needs-input"]);

		harness.answer("enter");
		await flushMicrotasks();
		expect(harness.fake.sent).toEqual(["needs-input", "working"]);

		prompted.executeDeferred.resolve();
		await promptedExecution;
	});

	it("a denied approval returns to working and rejects", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const runner = createRunner();
		runner.initialize(noopExtensionActions(), noopContextActions(), undefined, ui);

		const { tool } = makeApprovalTool();
		const wrapper = new ExtensionToolWrapper(tool, runner) as ExtensionToolWrapper<any>;

		const execution = wrapper.execute("call-1", {}, undefined, undefined, context({}));
		await harness.waitForApproval();
		expect(harness.fake.sent).toEqual(["needs-input"]);

		harness.answer("escape");
		await flushMicrotasks();

		await expect(execution).rejects.toThrow("Tool call denied by user");
		expect(harness.fake.sent).toEqual(["needs-input", "working"]);
	});
});
