import { beforeAll, describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { StatusFacts } from "../src/ui/status/facts";
import { formatLoopInterval } from "../src/ui/status/segments";
import { statusSegs } from "../src/ui/status/status-line";
import { ensureTheme } from "../src/ui/theme/service";
import { statusFacts, statusText } from "./helpers/session-status-line";
import { bar } from "./helpers/ucodingagen13";

beforeAll(ensureTheme);
const settings = bar(["mode"]);
const now = Date.parse("2026-07-17T10:06:00Z");
const nextRunAt = now + 900_000;
const clock = new Date(nextRunAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function expectLoop(loop: StatusFacts["loop"], label: string): void {
	const facts = statusFacts({ now, loop });
	const [mode] = statusSegs(settings, facts);
	const paused = loop?.state === "paused";
	const { symbols } = currentTheme();
	const icon = (paused && symbols.icon("pause")) || symbols.icon("loop");
	expect(statusText(settings, facts).trim()).toBe(`${icon} ${label}`.trim());
	expect(mode?.spans.map(s => s.t).join("")).toBe(label);
	expect(mode?.tone === "warning").toBe(paused);
}

describe("status line loop mode segment", () => {
	it("shows a waiting loop's prompt hint and remaining iterations", () => {
		expectLoop(
			{ state: "waiting", limit: { kind: "iterations", initial: 10, remaining: 10 } },
			"Loop: next prompt repeats 10/10",
		);
	});

	it("shows the live remaining duration", () => {
		expectLoop(
			{ state: "running", limit: { kind: "duration", deadlineMs: now + 90_000, durationMs: 90_000 } },
			"Loop running 1m30s left",
		);
	});

	it("places cadence and next run before the limit and condition", () => {
		const base = {
			state: "running",
			limit: { kind: "iterations", initial: 3, remaining: 2 },
			condition: { command: "gh pr checks", until: true },
		} as const;
		expectLoop(base, "Loop running 2/3 until: gh pr checks");
		expectLoop(
			{ ...base, intervalMs: 900_000, nextRunAt },
			`Loop running every 15m next ${clock} 2/3 until: gh pr checks`,
		);
	});

	it("shows a paused loop without a next run time", () => {
		expectLoop({ state: "paused" }, "Loop paused");
		expectLoop({ state: "paused", intervalMs: 3_600_000, nextRunAt }, "Loop paused every 1h");
	});

	it("bounds a long condition command", () => {
		const facts = statusFacts({
			loop: { state: "running", condition: { command: `bun test ${"x".repeat(200)}`, until: false } },
		});
		const text = statusText(settings, facts).trim();
		expect(text).toContain("Loop running while: bun test x");
		expect(text.length).toBeLessThan(60);
	});

	it("formats intervals as compact text that reads back to the same duration", () => {
		const units: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000 };
		let state = 0x5eed_1007;
		for (let i = 0; i < 400; i++) {
			state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
			const ms = (1 + (state % (48 * 3600))) * 1000;
			const text = formatLoopInterval(ms);
			let readBack = 0;
			for (const [, count, unit] of text.matchAll(/(\d+)([hms])/g)) readBack += Number(count) * units[unit];
			expect(text).toMatch(/^(\d+h)?(\d+m)?(\d+s)?$/);
			expect(readBack).toBe(ms);
		}
	});
});
