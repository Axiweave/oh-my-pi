import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { TaskTool, taskSchema } from "@oh-my-pi/pi-coding-agent/task";
import { getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession } from "../helpers/Ucodingagen10";

let taskSchemaSessionIndex = 0;

function createSession(settings?: Record<string, unknown>) {
	return taskSession(
		{ "task.isolation.enabled": false, "task.batch": false, ...settings },
		{
			cwd: `/tmp/task-schema-${taskSchemaSessionIndex++}`,
		},
	);
}

function toolFor(settings?: Record<string, unknown>) {
	mockDiscovery([]);
	return TaskTool.create(createSession(settings));
}

// Contract: the single-spawn schema (`task.batch: false`; the exported
// `taskSchema` instance) carries no batch fields while accepting a caller
// `outputSchema` and its validation mode. The batch shape (`tasks[]` + shared
// `context`) is gated by the `task.batch` setting (default on, covered by
// test/task/task-batch.test.ts).

describe("task schema (single-spawn)", () => {
	it.each([false, true])("advertises only the source task.steps selects (batch=%s)", batchEnabled => {
		// Enabled first: the disabled schema must not reuse the enabled one from the cache.
		for (const steps of [true, false]) {
			const schema = getTaskSchema({ batchEnabled, isolationEnabled: false, structured: false, steps });
			const item = steps
				? { steps: ["Add the parser.", "Wire it in."], solutionSpace: "one defined change" }
				: { task: "Add the parser.", solutionSpace: "one defined change" };
			const parsed = schema(batchEnabled ? { context: "shared context", tasks: [item] } : item);
			if (parsed instanceof type.errors) throw new Error(parsed.summary);
			expect(parsed).toMatchObject(batchEnabled ? { tasks: [item] } : item);
			const wire = schema.toJsonSchema();
			const tasks = isRecord(wire.properties) ? wire.properties.tasks : undefined;
			const itemWire = batchEnabled && isRecord(tasks) ? tasks.items : wire;
			if (!isRecord(itemWire)) throw new Error("Expected an object schema for task input");
			expect(itemWire.required).toContain(steps ? "steps" : "task");
			expect(itemWire.properties).not.toHaveProperty(steps ? "task" : "steps");
		}
	});

	it("removes eval tool names from the wire shape when eval.tools.enabled is off", () => {
		const schema = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
			evalToolsEnabled: false,
		});
		const parsed = schema({
			agent: "scout",
			task: "Map the auth module.",
			solutionSpace: "c",
			tools: ["word_count"],
		});
		expect(parsed instanceof type.errors).toBe(false);
		if (parsed && typeof parsed === "object" && !(parsed instanceof type.errors)) {
			expect("tools" in parsed).toBe(false);
		}
	});

	it("retains caller outputSchema, schemaMode, and eval tool names while stripping stale keys", () => {
		const outputSchema = { type: "object", properties: { answer: { type: "string" } } };
		const parsed = taskSchema({
			agent: "scout",
			task: "Map the auth module.",
			solutionSpace: "c",
			outputSchema,
			schemaMode: "strict",
			tools: ["word_count"],
			context: "shared background",
			tasks: [{ name: "A", task: "..." }],
			schema: '{"properties":{}}',
		});
		expect(parsed instanceof type.errors).toBe(false);
		if (!(parsed instanceof type.errors)) {
			expect(parsed.outputSchema).toEqual(outputSchema);
			expect(parsed.schemaMode).toBe("strict");
			expect(parsed.tools).toEqual(["word_count"]);
			expect("tasks" in parsed).toBe(false);
			expect("context" in parsed).toBe(false);
			expect("schema" in parsed).toBe(false);
		}
	});
});

describe("per-call model schema boundaries", () => {
	for (const isolationEnabled of [false, true]) {
		for (const effortEnabled of [false, true]) {
			it(`rejects batch-container model (isolation=${isolationEnabled}, effort=${effortEnabled})`, () => {
				const schema = getTaskSchema({ isolationEnabled, effortEnabled, batchEnabled: true });
				const result = schema({
					context: "Shared context",
					model: "p/requested",
					tasks: [{ task: "Do work", solutionSpace: "c" }],
				});
				expect(result instanceof type.errors).toBe(true);
			});
		}
	}

	it("accepts ordered model arrays on both flat calls and batch items", () => {
		const models = ["p/preferred:high", "p/alternative"];
		const flat = taskSchema({ task: "Do work", solutionSpace: "c", model: models });
		expect(flat instanceof type.errors).toBe(false);
		if (flat instanceof type.errors) throw new Error(flat.summary);
		expect(flat.model).toEqual(models);
		const batch = getTaskSchema({ isolationEnabled: false, batchEnabled: true })({
			context: "Shared context",
			tasks: [{ task: "Do work", solutionSpace: "c", model: models }],
		});
		expect(batch instanceof type.errors).toBe(false);
		expect(batch).toMatchObject({ tasks: [{ model: models }] });
	});
});

describe("five-level task effort", () => {
	for (const batchEnabled of [false, true]) {
		it(`accepts the five-level ladder and rejects old effort names (batch=${batchEnabled})`, () => {
			const schema = getTaskSchema({ isolationEnabled: false, effortEnabled: true, batchEnabled });
			for (const effort of ["low", "medium", "high", "xhigh", "max", "lo", "med", "hi"]) {
				const item = { task: "Do work", solutionSpace: "c", effort };
				const parsed = schema(batchEnabled ? { context: "Shared context", tasks: [item] } : item);
				const invalid = ["lo", "med", "hi"].includes(effort);
				expect(parsed instanceof type.errors).toBe(invalid);
				if (!invalid) {
					expect(parsed).toMatchObject(batchEnabled ? { tasks: [{ effort }] } : { effort });
				}
			}
		});
	}
});

describe("task spawn validation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function executeText(params: unknown, agents: AgentDefinition[] = []): Promise<string> {
		mockDiscovery(agents);
		const tool = await TaskTool.create(createSession());
		const result = await tool.execute("tool-call", params);
		return result.content.find(part => part.type === "text")?.text ?? "";
	}

	it("defaults a missing agent to `task`", async () => {
		// With no `agent`, execute() normalizes to the `task` default, so the
		// failure is unknown-agent (none discovered), not missing-agent.
		const text = await executeText({ task: "..." });
		expect(text).toContain('Unknown agent "task"');
	});

	it("rejects a missing task", async () => {
		const text = await executeText({ agent: "scout" });
		expect(text).toContain("Missing `task`");
	});

	it.each([
		{
			label: "both task and steps",
			params: { agent: "scout", task: "Map auth.", steps: ["Map auth."] },
			refusal: "takes `task` or `steps`, not both",
		},
		{ label: "empty steps", params: { agent: "scout", steps: [] }, refusal: "invalid `steps`" },
		{ label: "a blank step", params: { agent: "scout", steps: ["Map auth.", "  "] }, refusal: "invalid `steps`" },
	])("refuses $label", async ({ params, refusal }) => {
		expect(await executeText({ ...params, solutionSpace: "c" })).toContain(refusal);
	});

	it("advertises per-call selectors and the enabled effort ladder", async () => {
		const tool = await toolFor({ "task.enableEffort": true });
		expect(tool.description).toContain("selector or ordered array");
		for (const level of ["low", "medium", "high", "xhigh", "max"]) {
			expect(tool.description).toContain(`\`${level}\`:`);
		}
	});
	it.each([
		["permissive (default)", undefined, "default permissive"],
		["strict", "strict", "default strict"],
	] as const)("tells the model that subagents of a %s session inherit its schemaMode", async (_label, mode, line) => {
		mockDiscovery([]);
		const session = createSession({ "task.structured": true });
		session.outputSchemaMode = mode;
		expect((await TaskTool.create(session)).description).toContain(line);
	});
});
