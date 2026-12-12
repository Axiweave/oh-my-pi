/**
 * The working row's session accent follows the session mid-run, as the old loader re-read it per
 * frame: a rename recolors the running row, and turning `statusLine.sessionAccent` off drops it.
 */
import { describe, expect, it, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgComposerStyleFooterMode,
	cfgStatusLineSessionAccent,
	cfgTuiWorkingTimer,
	cfgTuiWorkingTimerMinSeconds,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { StatusHud } from "../src/ui/dock";
import { renderRows } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

function find(node: UiNode, role: string): UiNode | undefined {
	if (node.props().role === role) return node;
	for (const child of node.children()) {
		const found = find(child, role);
		if (found) return found;
	}
	return undefined;
}

describe("working row session accent", () => {
	const h = useModeHarness();

	const workingRow = () =>
		renderRows(() => StatusHud({ model: h.mode.hud.status }), 120).find(row => row.includes("Working")) ?? "";

	it("leaves two cells after the interrupt key when the brand owns the spinner", () => {
		const { mode } = h;
		mode.ensureWorkingRow();
		expect(mode.statusLine.showsWorkingBrand()).toBe(true);
		expect(workingRow().trimStart()).toMatch(/^.+  Working/);
	});

	it("uses the working spinner and docks a delayable timer when the fixed footer hides the brand", async () => {
		const { mode, session } = h;
		await session.sessionManager.setSessionName("Timer session", "user");
		cfgComposerStyleFooterMode.override(settings, "claude3");
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
		try {
			mode.syncComposerShape();
			expect(mode.statusLine.showsWorkingBrand()).toBe(false);
			mode.ensureWorkingRow();
			mode.statusLine.markActivityStart();
			now.mockReturnValue(1_000_000 + 3_690_000);
			const row = workingRow();
			expect(
				currentTheme().symbols.spinnerFrames.some(frame => row.trimStart().startsWith(`${frame}  Working`)),
			).toBe(true);
			expect(row.trimEnd()).toEndWith("1h1m30s");
			expect(Bun.stringWidth(row.trimEnd())).toBe(120);

			cfgTuiWorkingTimer.override(settings, false);
			expect(workingRow()).not.toContain("1h1m30s");
			cfgTuiWorkingTimer.clearOverride(settings);
			cfgTuiWorkingTimerMinSeconds.override(settings, 30);
			now.mockReturnValue(1_029_000);
			expect(workingRow()).not.toContain("29s");
			now.mockReturnValue(1_030_000);
			expect(workingRow()).toContain("30s");
		} finally {
			mode.statusLine.markActivityEnd();
			now.mockRestore();
			cfgTuiWorkingTimer.clearOverride(settings);
			cfgTuiWorkingTimerMinSeconds.clearOverride(settings);
			cfgComposerStyleFooterMode.clearOverride(settings);
			mode.syncComposerShape();
		}
	});

	/** The running row's terminal accent (its main hex), or undefined without one. */
	const accent = (): string | undefined => {
		const row = h.mode.shell.surface
			.dock()
			.map(node => find(node, "omp.working"))
			.find(node => node !== undefined);
		if (!row) throw new Error("expected the working row");
		return (row.props() as { term?: { accent?: { main: string } } }).term?.accent?.main;
	};

	it("recolors the running row when the session is renamed, and drops the accent when it is turned off", async () => {
		const { mode, session } = h;
		await mode.init({ suppressWelcomeIntro: true });
		await session.sessionManager.setSessionName("Audit the parser", "user");
		mode.ensureWorkingRow();
		const first = accent();
		expect(first).toMatch(/^#/);

		await session.sessionManager.setSessionName("Ship the renderer", "user");
		const renamed = accent();
		expect(renamed).toMatch(/^#/);
		expect(renamed).not.toBe(first);

		cfgStatusLineSessionAccent.set(settings, false);
		mode.statusLine.reloadSettings();
		expect(accent()).toBeUndefined();
		mode.clearWorking();
	});
});
