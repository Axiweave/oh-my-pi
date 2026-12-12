import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveCyberAllowlist } from "@oh-my-pi/pi-coding-agent/config/cyber-mode";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelString } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BlockAccumulator, SpeechEnhancer } from "@oh-my-pi/pi-coding-agent/tts/speech-enhancer";

const authStorages: AuthStorage[] = [];
const modelConfigDirs: string[] = [];

async function createRegistry(settings: Settings, models: Model[]): Promise<ModelRegistry> {
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	for (const model of models) {
		authStorage.keys.setRuntime(model.provider, model.provider === "local" ? "local-inference" : "test-key");
	}
	const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-speech-enhancer-"));
	modelConfigDirs.push(configDir);
	const registry = new ModelRegistry(authStorage, path.join(configDir, "models.yml"), { settings });
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	return registry;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	for (const configDir of modelConfigDirs.splice(0)) fs.rmSync(configDir, { recursive: true, force: true });
});

const priorityHit = getBundledModel("anthropic", "claude-haiku-4-5");
const otherModel = getBundledModel("openai", "gpt-5");
if (!priorityHit || !otherModel) throw new Error("Expected bundled test models to exist");

/** Catalog order decides which model `@tiny`'s fall-through resolves to. */
const catalog = [priorityHit, otherModel];

function enhancerFor(
	settings: Settings,
	reportCyberRoleWithoutModel?: (role: string, excludedSelector: string) => void,
): SpeechEnhancer {
	const registry = {
		getAvailable: () => catalog,
		getApiKey: async () => "test-key",
		resolver: () => async () => "test-key",
	};
	return new SpeechEnhancer({ settings, registry, sessionId: "session-1", reportCyberRoleWithoutModel } as never);
}

function protectedSettings(allowlisted: typeof catalog): Settings {
	const settings = Settings.isolated({ cyberModels: allowlisted.map(model => formatModelString(model)) });
	const allowlist = resolveCyberAllowlist(settings, catalog);
	if (!allowlist) throw new Error("expected the declared allowlist to resolve");
	settings.applyCyberRoles("protector", allowlist);
	return settings;
}

describe("SpeechEnhancer cyber mode protection", () => {
	it("dispatches no completion to the excluded model the tiny alias resolves to", async () => {
		// `modelRoles.tiny` and `modelRoles.smol` are unset, so `@tiny` falls through
		// to the static smol priority chain and lands on `claude-haiku-4-5`, which
		// this allowlist excludes. Returning null leaves the vocalizer its
		// mechanical fallback; dispatching would send speech text to the provider
		// the operator asked it to avoid.
		const completeSimpleMock = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "Spoken text" }],
		} as never);

		const rewritten = await enhancerFor(protectedSettings([otherModel])).rewrite("**Spoken text**");

		expect(rewritten).toBeNull();
		expect(completeSimpleMock).not.toHaveBeenCalled();
	});

	it("still rewrites when the allowlist covers the tiny alias target", async () => {
		const completeSimpleMock = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "Spoken text" }],
		} as never);
		const reports: Array<[string, string]> = [];

		const rewritten = await enhancerFor(protectedSettings([priorityHit]), (role, excluded) =>
			reports.push([role, excluded]),
		).rewrite("**Spoken text**");

		expect(rewritten).toBe("Spoken text");
		expect(formatModelString(completeSimpleMock.mock.calls[0]?.[0] as never)).toBe(formatModelString(priorityHit));
		// The filter changed nothing here, so there is nothing to report (FR-011).
		expect(reports).toEqual([]);
	});

	it("names the tiny role and the excluded model it could not use", async () => {
		// FR-011/SC-003: the tiny role's selection changed, and the caller only sees
		// `null` plus its own mechanical fallback, so the reason has to be told.
		// Dedup belongs to the session's transcript-scoped set, so every excluded
		// resolution reports and the session decides what is new.
		vi.spyOn(ai, "completeSimple").mockResolvedValue({ stopReason: "stop", content: [] } as never);
		const reports: Array<[string, string]> = [];
		const enhancer = enhancerFor(protectedSettings([otherModel]), (role, excluded) => reports.push([role, excluded]));

		expect(await enhancer.rewrite("**Spoken text**")).toBeNull();
		expect(await enhancer.rewrite("**More text**")).toBeNull();

		expect(reports).toEqual([
			["tiny", formatModelString(priorityHit)],
			["tiny", formatModelString(priorityHit)],
		]);
	});

	it("leaves the rewrite unfiltered when no protection is installed", async () => {
		// Same catalog as the first case with cyber mode off: the alias still lands
		// on the priority hit, which is what makes the gating above its only cause.
		const completeSimpleMock = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "Spoken text" }],
		} as never);

		const rewritten = await enhancerFor(Settings.isolated({})).rewrite("**Spoken text**");

		expect(rewritten).toBe("Spoken text");
		expect(formatModelString(completeSimpleMock.mock.calls[0]?.[0] as never)).toBe(formatModelString(priorityHit));
	});
});

describe("SpeechEnhancer rewriting", () => {
	/** Rewrite `**text**` with `tiny` as the tiny role among `available`; returns the result and the completeSimple call. */
	async function rewrite(tiny: Model, available: Model[], text: string) {
		const settings = Settings.isolated({ modelRoles: { tiny: `${tiny.provider}/${tiny.id}` } });
		const registry = await createRegistry(settings, available);
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue({ stopReason: "stop", content: [{ type: "text", text }] } as never);
		const rewritten = await new SpeechEnhancer({ settings, registry, sessionId: "session" }).rewrite(`**${text}**`);
		expect(rewritten).toBe(text);
		return complete.mock.calls[0]!;
	}

	it("uses a reasoning-safe rewrite budget when the catalog disables reasoning", async () => {
		const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, reasoning: false };
		const [, , options] = await rewrite(model, [model], "Spoken text");
		expect(options).toMatchObject({ disableReasoning: true, maxTokens: 1536 });
	});

	it("selects an available local-inference tiny model", async () => {
		const localModel = getBundledModel("local", "lfm2.5-230m")!;
		const [model] = await rewrite(
			localModel,
			[localModel, getBundledModel("anthropic", "claude-haiku-4-5")!],
			"Local spoken text",
		);
		expect(model).toBe(localModel);
	});
});

/** Push each delta in order; returns blocks completed by pushes plus the flush tail. */
function feed(...deltas: string[]): { blocks: string[]; tail: string | null } {
	const acc = new BlockAccumulator();
	const blocks = deltas.flatMap(delta => acc.push(delta));
	return { blocks, tail: acc.flush() };
}

describe("BlockAccumulator", () => {
	it.each([
		[
			"blank-line paragraphs in order",
			"First paragraph.\n\nSecond paragraph.\n\n",
			["First paragraph.", "Second paragraph."],
		],
		[
			"a ``` fence with an internal blank line as one block",
			"Intro text.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nOutro text.\n\n",
			["Intro text.", "```ts\nconst a = 1;\n\nconst b = 2;\n```", "Outro text."],
		],
		[
			"a ~~~ fence as one block",
			"~~~\nfirst line\n\nsecond line\n~~~\n\nAfter.\n\n",
			["~~~\nfirst line\n\nsecond line\n~~~", "After."],
		],
		[
			"a ``` line inside an open ~~~ fence without closing it",
			"~~~\n```\nstill code\n\nstill code too\n~~~\n\nAfter.\n\n",
			["~~~\n```\nstill code\n\nstill code too\n~~~", "After."],
		],
	])("emits %s", (_label, input, blocks) => {
		expect(feed(input)).toEqual({ blocks, tail: null });
	});

	it("keeps single-newline lines (a multi-line list) in one block until flush", () => {
		expect(feed("- item one\n- item two\n- item three\n")).toEqual({
			blocks: [],
			tail: "- item one\n- item two\n- item three",
		});
	});

	it("one-character deltas yield the same blocks and flush tail as a single push", () => {
		const input = "Intro text.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nOutro text.\nTrailing partial";
		expect(feed(...input.split(""))).toEqual(feed(input));
	});

	it("flushPartial returns null mid-fence and preserves fence state for the eventual close", () => {
		const acc = new BlockAccumulator();
		expect(acc.push("```ts\nconst x = 1;\nconst y")).toEqual([]);
		expect(acc.flushPartial()).toBeNull();
		expect(acc.push(" = 2;\n```\n\n")).toEqual(["```ts\nconst x = 1;\nconst y = 2;\n```"]);
	});

	it("flushPartial drains a pending line outside a fence, and later pushes continue cleanly", () => {
		const acc = new BlockAccumulator();
		expect(acc.push("Stalled sentence with no newline")).toEqual([]);
		expect(acc.flushPartial()).toBe("Stalled sentence with no newline");
		expect(acc.push("Fresh paragraph after the stall.\n\n")).toEqual(["Fresh paragraph after the stall."]);
		expect(acc.flush()).toBeNull();
	});

	it("flush drops an unterminated fence from its opening line but keeps preceding prose", () => {
		expect(feed("Prose before the code:\n```ts\nconst broken = ")).toEqual({
			blocks: [],
			tail: "Prose before the code:",
		});
	});
});
