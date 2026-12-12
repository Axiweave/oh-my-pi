import { describe, expect, it, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgDisplayToolActivity } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";

describe("InputController tool output expansion", () => {
	it.each([
		["flips the reactive expansion flag", "detailed", true, "Tool output expansion: enabled"],
		["does not expand hidden tool activity and explains why", "hidden", false, expect.stringContaining("/settings")],
	])("%s", (_name, toolActivity, expanded, status) => {
		const showStatus = vi.fn();
		const ctx = {
			toolActivity,
			toolOutputExpanded: false,
			keybindings: KeybindingsManager.inMemory(),
			showStatus,
			refreshJobsReport: vi.fn(),
		} as unknown as InteractiveModeContext;
		new InputController(ctx).toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(expanded);
		expect(showStatus).toHaveBeenCalledWith(status);
	});

	it("still toggles while tool activity is hidden when a job view is open, rebuilding the jobs report", () => {
		const refreshJobsReport = vi.fn();
		const ctx = {
			toolActivity: "hidden",
			jobsViewOpen: true,
			toolOutputExpanded: false,
			showStatus: vi.fn(),
			refreshJobsReport,
		} as unknown as InteractiveModeContext;
		const controller = new InputController(ctx);

		controller.toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(true);
		expect(refreshJobsReport).toHaveBeenCalledTimes(1);

		controller.toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(false);
		expect(refreshJobsReport).toHaveBeenCalledTimes(2);
	});
});

describe("InputController tool activity cycle", () => {
	it("cycles detailed, concise and hidden, persisting each, rebuilding scrollback and folding tools", () => {
		const settings = Settings.isolated();
		const replayHistory = vi.fn();
		const showStatus = vi.fn();
		const ctx = {
			toolActivity: "detailed",
			settings,
			shell: { host: { replayHistory } },
			showStatus,
			refreshJobsReport: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new InputController(ctx);

		for (const [index, mode] of (["concise", "hidden", "detailed"] as const).entries()) {
			ctx.toolOutputExpanded = true;
			controller.cycleToolActivity();
			expect(ctx.toolActivity).toBe(mode);
			expect(cfgDisplayToolActivity.get(settings)).toBe(mode);
			expect(ctx.toolOutputExpanded).toBe(false);
			expect(replayHistory).toHaveBeenCalledTimes(index + 1);
			expect(showStatus).toHaveBeenLastCalledWith(`Tool activity: ${mode}`);
		}
	});
});
