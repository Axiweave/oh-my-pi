/**
 * A kept-alive subagent that handed off through prewalk and then parked must revive on
 * the handoff target, not on the model it was spawned with, and must not re-arm the
 * consumed handoff.
 */
import { expect, it, vi } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockPrewalkModels, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "HandedOff";
const MOCK_API_SOURCE = "test/parked-subagent-prewalk-revive";
const workspace = useMockWorkspace("omp-prewalk-revive-", MOCK_API_SOURCE, { headless: true });

it.each([false, true])(
	"revives a parked subagent on its prewalk handoff target, keeping its todo list and not re-arming (route-only=%s)",
	async routeOnly => {
		const cwd = workspace.join("home", "work");
		const artifactsDir = workspace.join("artifacts");

		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		if (routeOnly) {
			authStorage.keys.setRuntime("openrouter", "test-key");
			vi.spyOn(globalThis, "fetch").mockRejectedValue(
				new Error("Unexpected network request in routed prewalk fixture"),
			);
		}
		const { requests, sourceSelector, targetSelector, targetModel } = mockPrewalkModels(
			modelRegistry,
			cwd,
			routeOnly,
			"explicit",
		);

		try {
			const result = await runSubprocess({
				outputSchema: {},
				cwd,
				artifactsDir,
				agent: {
					name: "task",
					description: "test",
					systemPrompt: "test",
					tools: ["read", "write", "todo"],
					source: "bundled",
				},
				task: "write out.txt",
				index: 0,
				id: AGENT_ID,
				modelOverride: `${sourceSelector}:medium`,
				authStorage,
				modelRegistry,
				settings: quietWorkerSettings({
					"task.agentPrewalk": { task: `${targetSelector}:${routeOnly ? "medium" : "high"}` },
					modelRoles: { default: sourceSelector },
				}),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect(result.exitCode, JSON.stringify(result)).toBe(0);

			const handle = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!handle) throw new Error("Expected a kept-alive subagent session");
			const live = localSession(handle);
			expect(live.model?.id).toBe(targetModel);
			expect(live.configuredThinkingLevel()).toBe(routeOnly ? Effort.Medium : Effort.High);
			if (routeOnly) {
				expect(requests.map(model => model.compat)).toMatchObject([
					{ openRouterRouting: { only: ["cerebras"] } },
					{ openRouterRouting: { only: ["cerebras"] } },
					{ openRouterRouting: { only: ["sambanova"] } },
				]);
				expect(
					live.sessionManager.getSessionLocalModelChange(),
					JSON.stringify(live.sessionManager.getBranch().filter(entry => entry.type === "model_change")),
				).toMatchObject({
					model: targetSelector,
					role: "prewalk",
				});
			}

			await AgentLifecycleManager.global().park(AGENT_ID);
			const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));

			expect(revived.model?.id).toBe(targetModel);
			expect(revived.configuredThinkingLevel()).toBe(routeOnly ? Effort.Medium : Effort.High);
			if (routeOnly) {
				expect(revived.model?.compat).toMatchObject({ openRouterRouting: { only: ["sambanova"] } });
				expect(revived.sessionManager.getSessionLocalModelChange()).toMatchObject({
					model: targetSelector,
					role: "prewalk",
				});
			}
			expect(revived.getPrewalkState()).toBeUndefined();
			expect(revived.getActiveToolNames()).toContain("todo");
		} finally {
			authStorage.close();
		}
	},
	30_000,
);
