import { afterEach, describe, expect, it } from "bun:test";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { ModelProfilePicker } from "../src/ui/overlays/pickers/model-profile-picker";
import { mountOverlay } from "./helpers/overlay-terminal";

const open: TestTerminal[] = [];
afterEach(() => {
	for (const term of open.splice(0)) term.dispose();
});

function mount(choices = ["sonnet", "sol-low", "sol", "luna"]) {
	const results: (string | undefined)[] = [];
	const term = mountOverlay(
		() =>
			ModelProfilePicker({
				activeProfile: "base",
				choices,
				onSelect: name => results.push(name),
				onCancel: () => results.push(undefined),
			}),
		{ columns: 60 },
	);
	open.push(term);
	return {
		term,
		results,
		screen() {
			term.render();
			return term.screen().join("\n");
		},
	};
}

describe("model profile picker", () => {
	it("shows the active profile in the title and cancels a filtered selection", () => {
		const { term, results, screen } = mount([
			...Array.from({ length: 17 }, (_, i) => `profile-${i}`),
			"work",
			"review",
		]);
		expect(screen()).toContain("Model Profile (base)");
		expect(screen()).toContain("Search profiles:");
		term.type("re");
		expect(screen()).toContain("review");
		expect(screen()).not.toContain("work");
		term.press("escape");
		expect(results).toEqual([undefined]);
	});

	it("matches literal terms in order without overlap, ignoring case and surrounding spaces", () => {
		for (const query of ["sol l", " SOL   L ", "sol-low", "low", "l sol", "sol sol", "sol ."]) {
			const { term, results } = mount();
			term.type(query);
			term.press("enter");
			expect(results).toEqual(["l sol", "sol sol", "sol ."].includes(query) ? [] : ["sol-low"]);
		}
	});

	it("cycles in both directions only on an empty query", () => {
		for (const [key, name] of [
			["tab", "sol-low"],
			["shift+tab", "luna"],
		] as const) {
			const { term, results } = mount(["sol", "sol-low", "luna"]);
			term.press(key);
			term.press("enter");
			expect(results).toEqual([name]);
		}
	});

	it("completes once, stops at an exact match, and accepts a unique partial match", () => {
		const { term, results, screen } = mount();
		term.type("so");
		term.press("tab");
		expect(screen()).toContain("sol-low");
		term.press("tab");
		term.press("shift+tab");
		expect(results).toEqual([]);
		term.press("enter");
		expect(results).toEqual(["sol"]);
		const second = mount();
		second.term.type("lu");
		second.term.press("tab");
		expect(second.results).toEqual(["luna"]);
	});

	it("restores matches after deletion and never accepts a stale selection", () => {
		const { term, results, screen } = mount();
		term.type("sol-x");
		expect(screen()).toContain("No matching model profiles");
		term.press("tab");
		term.press("enter");
		expect(results).toEqual([]);
		term.press("backspace");
		term.press("backspace");
		term.press("tab");
		term.type("-");
		term.press("tab");
		expect(results).toEqual(["sol-low"]);
	});

	it("shows a distinct empty message when only the active profile exists", () => {
		const { term, results, screen } = mount([]);
		expect(screen()).toContain("No other model profiles");
		term.type("missing");
		expect(screen()).toContain("No matching model profiles");
		term.press("enter");
		expect(results).toEqual([]);
	});
});
