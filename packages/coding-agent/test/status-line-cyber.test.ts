import { beforeAll, describe, expect, it } from "bun:test";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ensureTheme } from "../src/ui/theme/service";
import { statusFacts, statusText } from "./helpers/session-status-line";
import { bar } from "./helpers/ucodingagen13";

beforeAll(ensureTheme);

describe("cyber status-line segment", () => {
	it("stays hidden while cyber mode is off", () => {
		expect(statusText(bar(["cyber"]), statusFacts({ cyberMode: false })).trim()).toBe("");
	});

	it.each(["unicode", "nerd", "ascii"] as const)("uses the %s allowlist mark", symbolPreset => {
		const previous = currentTheme();
		try {
			const theme = loadThemeSync("dark", { symbolPreset });
			setCurrentTheme(theme);
			const mark = theme.symbols.icon("cyber");
			expect(mark.replace("\uFE0F", "")).toBe(symbolPreset === "ascii" ? "[C]" : "⚔");
			expect(statusText(bar(["cyber"]), statusFacts({ cyberMode: true })).trim()).toBe(`${mark} Cyber`);
		} finally {
			setCurrentTheme(previous);
		}
	});
});
