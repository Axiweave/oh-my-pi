import { beforeAll, describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SpeckitAutoStatus } from "../src/ui/status/facts";
import { statusSegs } from "../src/ui/status/status-line";
import { ensureTheme } from "../src/ui/theme/service";
import { statusFacts, statusText } from "./helpers/session-status-line";
import { bar } from "./helpers/ucodingagen13";

beforeAll(ensureTheme);
const settings = bar(["mode"]);
const states: SpeckitAutoStatus["state"][] = ["waiting", "running", "next", "user", "needs-you", "paused"];

describe("status line speckit-auto mode segment", () => {
	it("shows the phase and a distinct state with a warning for paused runs", () => {
		const labels = new Set<string>();
		const { symbols } = currentTheme();
		for (const state of states) {
			const facts = statusFacts({ speckitAuto: { phase: "implement", state, reason: "converge needs a decision" } });
			const text = statusText(settings, facts).trim();
			const [mode] = statusSegs(settings, facts);
			expect(text).toBe(`${symbols.icon("speckitAuto")} ${mode?.spans.map(s => s.t).join("")}`);
			expect(text).toContain("Speckit · impl");
			expect(text.split(symbols.icon("pause")).length - 1).toBe(state === "paused" ? 1 : 0);
			expect(mode?.tone === "warning").toBe(state === "paused");
			if (state === "needs-you") expect(text).toContain("stuck: converge needs a decision");
			labels.add(text);
		}
		expect(labels.size).toBe(states.length);
	});

	it("takes the mode slot before loop mode without hiding Prewalk", () => {
		const facts = statusFacts({ speckitAuto: { state: "waiting" }, prewalk: true, loop: { state: "running" } });
		expect(statusText(settings, facts)).toMatch(/Speckit · on .*Prewalk/);
		expect(
			statusSegs(settings, facts)[0]
				?.spans.map(s => s.t)
				.join(""),
		).toBe("Speckit · on Prewalk");
		const tasks = statusFacts({ speckitAuto: { state: "running", phase: "plan", stopAfter: "tasks" } });
		expect(statusText(settings, tasks)).toContain("Speckit→tasks · plan");
		expect(statusText(settings, statusFacts({ prewalk: true }))).not.toContain("Speckit");
		expect(statusSegs(settings, statusFacts())).toEqual([]);
	});
});
