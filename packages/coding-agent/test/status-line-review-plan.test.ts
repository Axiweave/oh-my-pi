import { beforeAll, describe, expect, it } from "bun:test";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ensureTheme } from "../src/ui/theme/service";
import { statusFacts, statusText } from "./helpers/session-status-line";
import { bar } from "./helpers/ucodingagen13";

beforeAll(ensureTheme);

describe("review_plan status-line segment", () => {
	it("stays hidden when reviews do not use the plan model", () => {
		for (const reviewPlanActive of [undefined, false]) {
			expect(statusText(bar(["review_plan"]), statusFacts({ reviewPlanActive })).trim()).toBe("");
		}
	});

	it.each(["unicode", "nerd", "ascii"] as const)("uses the %s review mark", symbolPreset => {
		const previous = currentTheme();
		try {
			setCurrentTheme(loadThemeSync("dark", { symbolPreset }));
			const mark = symbolPreset === "ascii" ? "[RP]" : "⇄";
			expect(statusText(bar(["review_plan"]), statusFacts({ reviewPlanActive: true })).trim()).toBe(
				`${mark} Review:Plan`,
			);
		} finally {
			setCurrentTheme(previous);
		}
	});
});
