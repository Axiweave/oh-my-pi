import { afterEach, describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { disposeStatusLines, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();
afterEach(disposeStatusLines);

describe("model_profile status-line segment", () => {
	function render(activeModelProfile?: string) {
		const session = statusSession({
			activeModelProfile,
			settings: { getModelProfiles: () => ({ fable: { default: "anthropic/claude-fable-5" }, base: {} }) },
		});
		return lineText(statusLine(session, bar(["model_profile"]))).trim();
	}

	it("names the installed modelProfiles bundle", () => {
		const text = render("fable");
		expect(text).toBe(`${currentTheme().symbols.icon("package")} fable`.trim());
	});

	it.each([undefined, "unknown", "base"])("hides %s when no profile roles are installed", name => {
		expect(render(name)).toBe("");
	});
});
