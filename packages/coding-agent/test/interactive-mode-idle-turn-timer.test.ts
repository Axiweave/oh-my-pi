import { describe, expect, it, vi } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { StatusHud } from "../src/ui/dock";
import { renderRows } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode idle turn timer under the pi brand preset", () => {
	const h = useModeHarness();

	it("keeps the last turn's time on the idle row while pi owns the running timer", () => {
		const { mode } = h;
		expect(mode.statusLine.showsWorkingBrand()).toBe(true);
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const idleRow = () => renderRows(() => StatusHud({ model: mode.hud.status })).join("\n");
		try {
			mode.statusLine.markActivityStart();
			now.mockReturnValue(4_000);
			expect(idleRow()).not.toContain("3s");
			expect(mode.hud.status.idleTimerMs()).toBeUndefined();

			now.mockReturnValue(13_000);
			mode.statusLine.markActivityEnd();
			now.mockReturnValue(60_000);
			expect(idleRow()).toContain("12s");
			const dock = mode.shell.surface.dock().map(node => describeTree(node, staticEnvironment(currentTheme()), 120));
			expect(JSON.stringify(dock)).toContain('"stopped":12000');

			mode.statusLine.markActivityStart();
			now.mockReturnValue(65_000);
			mode.statusLine.markActivityEnd();
			expect(idleRow()).toContain("5s");
			expect(idleRow()).not.toContain("12s");
			mode.statusLine.resetActiveTime();
			expect(mode.hud.status.idleTimerMs()).toBeUndefined();
		} finally {
			now.mockRestore();
		}
	});
});
