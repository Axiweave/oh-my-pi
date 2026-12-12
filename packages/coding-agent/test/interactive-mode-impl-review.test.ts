/**
 * Contracts: implementation review on InteractiveMode after a debate plan is
 * approved.
 *
 * 1. Debate "Approve and execute" begins the implementation review with the
 *    consensus hash/title, installs the impl proposal handler, and exposes
 *    `propose` without enabling `write` (state carries `restoreTools`).
 *    Parallel-workflow approval and a disabled `plan.implReview` do none of
 *    this.
 * 2. Cold restore: a valid `impl_review` entry rehydrates state + handler and
 *    exposes `propose` for nonterminal phases; an invalid entry appends
 *    `"none"`.
 * 3. Entering plan mode with a pending implementation review supersedes it:
 *    the toolset is restored, the handler dropped, and the state cleared.
 * 4. Session switch: the outgoing session's cleanup restores its toolset and
 *    drops the review without appending a mode entry to the target.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { initTheme } from "../src/ui/theme/service";
import { hashPlanContent } from "@oh-my-pi/pi-coding-agent/plan-mode/debate";
import { serializeImplReviewState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

import { cfgPlanImplReview } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";

function stubTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text" as const, text: `${name} executed` }] };
		},
	};
}

const TOOL_NAMES = ["read", "write", "ask", "propose"];

describe("InteractiveMode implementation review", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;

	beforeAll(async () => {
		initTheme();
		tempDir = TempDir.createSync("@pi-impl-review-mode-");
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage);
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		({ session, mode, term } = openFixture());
	});

	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	afterAll(() => {
		authStorage?.close();
		tempDir?.removeSync();
	});

	function openFixture() {
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		const opened = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({}),
			modelRegistry,
			toolRegistry: new Map(TOOL_NAMES.map(name => [name, stubTool(name)])),
			builtInToolNames: TOOL_NAMES,
		});
		const term = createModeTerminal();
		return {
			term,
			session: opened,
			mode: new InteractiveMode(opened, "test", undefined, undefined, undefined, new EventBus(), term.frame),
		};
	}

	function planPathFor(target: AgentSession, url: string): string {
		return resolveLocalUrlToPath(url, {
			getArtifactsDir: () => target.sessionManager.getArtifactsDir(),
			getSessionId: () => target.sessionManager.getSessionId(),
		});
	}

	async function approveDebatePlan(
		planFilePath: string,
		reviewedContent: string,
	): Promise<{ consensusHash: string; executionPrompt: string | undefined }> {
		const resolvedPlanPath = planPathFor(session, planFilePath);
		await Bun.write(resolvedPlanPath, reviewedContent);
		const consensusHash = hashPlanContent(reviewedContent);
		await session.setActiveToolsByName(["read"]);
		mode.planModeEnabled = true;
		mode.planModePlanFilePath = planFilePath;
		session.setPlanModeState({
			enabled: true,
			planFilePath,
			workflow: "debate",
			debate: { phase: "consensus", round: 1, planHash: consensusHash, summary: "Ready." },
		});
		vi.spyOn(mode, "showPlanReview").mockResolvedValue("execute");
		const promptSpy = vi.spyOn(session, "prompt").mockResolvedValue(undefined as never);
		await mode.handlePlanApproval({ planFilePath, planExists: true, title: "auth", consensusHash });
		return { consensusHash, executionPrompt: promptSpy.mock.calls[0]?.[0] };
	}

	it("debate approval starts the review, installs the handler, and exposes propose", async () => {
		const planFilePath = "local://auth-plan.md";
		const { consensusHash, executionPrompt } = await approveDebatePlan(planFilePath, "# Auth\n\nReviewed bytes.");

		expect(session.getImplReviewState()).toMatchObject({
			planFilePath,
			planHash: consensusHash,
			planTitle: "auth",
			phase: "implementing",
			restoreTools: ["read"],
		});
		expect(session.getActiveToolNames()).toEqual(["read", "propose"]);
		// The execution prompt carries the submission contract.
		expect(executionPrompt).toContain("use `propose` with the plan slug to submit the implementation for review");

		// The proposal slot now routes to the implementation review: a mutated
		// plan file is rejected with plan-mismatch guidance.
		await Bun.write(planPathFor(session, planFilePath), "# Auth\n\nMutated after approval.");
		const handler = session.peekPlanProposalHandler();
		if (!handler) throw new Error("Expected impl review proposal handler");
		const result = await handler("auth", { signal: new AbortController().signal, toolCallId: "t1" });
		expect(result.details).toEqual({ outcome: "plan_mismatch" });
	});

	it("parallel approval does not begin an implementation review", async () => {
		const planFilePath = "local://parallel-plan.md";
		await Bun.write(planPathFor(session, planFilePath), "# Plan\n\nDo the thing.");
		await session.setActiveToolsByName(["read"]);
		mode.planModeEnabled = true;
		mode.planModePlanFilePath = planFilePath;
		vi.spyOn(mode, "showPlanReview").mockResolvedValue("execute");
		vi.spyOn(session, "prompt").mockResolvedValue(undefined as never);

		await mode.handlePlanApproval({ planFilePath, planExists: true, title: "plan" });

		expect(session.getImplReviewState()).toBeUndefined();
		expect(session.getActiveToolNames()).toEqual(["read"]);
	});

	it("a disabled plan.implReview keeps debate approval review-free", async () => {
		cfgPlanImplReview.set(session.settings, false);
		const { executionPrompt } = await approveDebatePlan("local://toggle-plan.md", "# Toggle\n\nReviewed bytes.");

		expect(session.getImplReviewState()).toBeUndefined();
		expect(session.getActiveToolNames()).toEqual(["read"]);
		expect(executionPrompt).not.toContain("`propose`");
	});

	it("cold restore rehydrates a nonterminal review with propose and restoreTools", async () => {
		await session.setActiveToolsByName(["read"]);
		session.sessionManager.appendModeChange(
			"impl_review",
			serializeImplReviewState({
				planFilePath: "local://auth-plan.md",
				planHash: "plan-hash",
				planTitle: "auth",
				phase: "implementing",
				round: 0,
			}),
		);

		await mode.init({ suppressWelcomeIntro: true });

		expect(session.getImplReviewState()).toMatchObject({
			planHash: "plan-hash",
			phase: "implementing",
			restoreTools: ["read"],
		});
		expect(session.getActiveToolNames()).toEqual(["read", "propose"]);
		expect(session.peekPlanProposalHandler()).toBeDefined();
	});

	it("cold restore appends none for an invalid impl_review entry", async () => {
		session.sessionManager.appendModeChange("impl_review", { bogus: true });

		await mode.init({ suppressWelcomeIntro: true });

		expect(session.getImplReviewState()).toBeUndefined();
		expect(session.sessionManager.buildSessionContext().mode).toBe("none");
	});

	it("entering plan mode supersedes a pending review and restores the toolset", async () => {
		session.beginImplReview("local://auth-plan.md", {
			planHash: "plan-hash",
			planTitle: "auth",
			restoreTools: ["read"],
		});
		await session.setActiveToolsByName(["read"]);
		expect(session.getActiveToolNames()).toEqual(["read", "propose"]);

		await mode.handlePlanModeCommand();

		expect(session.getImplReviewState()).toBeUndefined();
		expect(mode.planModeEnabled).toBe(true);
	});

	it("session switch restores the outgoing toolset without touching the target", async () => {
		// Target session: plain, persisted to disk.
		const { session: targetSession, mode: targetMode, term: targetTerm } = openFixture();
		let targetFile: string;
		try {
			await targetMode.init({ suppressWelcomeIntro: true });
			await targetSession.sessionManager.ensureOnDisk();
			const file = targetSession.sessionFile;
			if (!file) throw new Error("Expected persisted session file");
			targetFile = file;
		} finally {
			targetMode.stop();
			await targetMode.shell.stop();
			targetTerm.dispose();
			await targetSession.dispose();
		}

		await mode.init({ suppressWelcomeIntro: true });
		session.beginImplReview("local://auth-plan.md", {
			planHash: "plan-hash",
			planTitle: "auth",
			restoreTools: ["read"],
		});
		await session.setActiveToolsByName(["read"]);
		expect(session.getActiveToolNames()).toEqual(["read", "propose"]);

		expect(await session.switchSession(targetFile)).toBe(true);

		expect(session.getImplReviewState()).toBeUndefined();
		expect(session.peekPlanProposalHandler()).toBeUndefined();
		expect(session.getActiveToolNames()).not.toContain("propose");
		// The target session carries no impl_review entry from the source.
		expect(session.sessionManager.buildSessionContext().mode).not.toBe("impl_review");
	});
});
