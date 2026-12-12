import { describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { statusFacts, statusText } from "./helpers/session-status-line";
import { bar } from "./helpers/ucodingagen13";

const settings = bar(["ide_selection"]);

describe("ide_selection status line segment", () => {
	it.each([
		[42, 42, "1 line selected"],
		[10, 13, "4 lines selected"],
	] as const)("counts both endpoints of %d through %d", (lineStart, lineEnd, label) => {
		const facts = statusFacts({ ideSelection: { lineStart, lineEnd, filePath: "/a/b/foo.el" } });
		const text = statusText(settings, facts).trim();
		expect(text).toBe(`${currentTheme().symbols.icon("file")} ${label}`.trim());
	});

	it("hides when neither the selection nor the editor supplies a file", () => {
		expect(statusText(settings, statusFacts()).trim()).toBe("");
		const ideSelection = { lineStart: 1, lineEnd: 2, filePath: "" };
		expect(statusText(settings, statusFacts({ ideSelection })).trim()).toBe("");
	});

	it("names the open file when the editor reports no selection", () => {
		const text = statusText(settings, statusFacts({ ideFile: "/a/b/foo.el" })).trim();
		expect(text).toBe(`${currentTheme().symbols.icon("file")} In foo.el`.trim());
	});
});
