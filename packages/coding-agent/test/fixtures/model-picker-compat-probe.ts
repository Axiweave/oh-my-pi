import assert from "node:assert/strict";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { installLegacyPiSpecifierShim } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { firstOfKind } from "../../src/modes/controllers/selector-views";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal } from "../helpers/mode-terminal";

initTheme();
const model = buildModel({
	id: "compat-picker-model",
	name: "Compatibility Picker Model",
	provider: "test",
	api: "ollama-chat",
	baseUrl: "https://example.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 1024,
});
const terminal = createModeTerminal({ columns: 160, rows: 40 });
const { shell, composer } = terminal.frame;
const session = {
	model,
	configuredThinkingLevel: () => undefined,
	autoResolvedThinkingLevel: () => undefined,
	effectiveServiceTier: () => undefined,
	getContextUsage: () => ({ tokens: 0 }),
	getRoleModelCycle: () => undefined,
	modelRegistry: {
		refreshIfStale: async () => false,
		getError: () => undefined,
		getAvailable: () => [model],
		getAll: () => [model],
	},
	scopedModels: [],
};
const ctx = {
	settings: Settings.isolated({}),
	session,
	viewSession: session,
	keybindings: { keysFor: () => ["alt+p"] },
	shell,
} as unknown as InteractiveModeContext;
const controller = new SelectorController(ctx);

try {
	await terminal.start();
	// Bun.plugin registrations are process-global. Install the real shim before opening the picker.
	installLegacyPiSpecifierShim();
	controller.showModelSelector({ temporaryOnly: true });
	const overlay = shell.overlays.top();
	assert.ok(overlay, "the picker must open with the compatibility shim installed");
	await shell.nextFrame();
	assert.match(terminal.screen().join("\n"), /test\/compat-picker-model/);
	const picker = firstOfKind(overlay.node, "picker");
	assert.equal(picker.kind, "picker");
	assert.equal(shell.focused(), picker);
	terminal.press("escape");
	await terminal.settle();
	assert.equal(shell.overlays.top(), undefined, "Escape must dismiss the picker");
	assert.equal(shell.focused(), composer.field, "Escape must return keyboard focus to the editor");
} finally {
	await shell.stop();
	terminal.dispose();
}
process.stdout.write("picker opened and dismissed\n");
