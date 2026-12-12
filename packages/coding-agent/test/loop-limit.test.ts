import { describe, expect, test, vi } from "bun:test";
import {
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	isLoopDurationExpired,
	parseLoopArgs,
	type ParsedLoopArgs,
} from "@oh-my-pi/pi-coding-agent/modes/loop-limit";
import type { BuiltinSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

test.each([
	["10min", undefined, true],
	["10m fix the tests", "fix the tests", "fix the tests"],
] as const)("forwards the full /loop residual %s", async (residual, prompt, result) => {
	const handleLoopCommand = vi.fn(async (_args?: string) => prompt);
	const clearDraft = vi.fn();
	const runtime = { ctx: { handleLoopCommand, composer: { clearDraft } } } as unknown as BuiltinSlashCommandRuntime;
	expect(await executeBuiltinSlashCommand(`/loop ${residual}`, runtime)).toBe(result);
	expect(handleLoopCommand).toHaveBeenCalledWith(residual);
	if (prompt) expect(clearDraft).toHaveBeenCalledWith({ recall: false });
});

const duration = (durationMs: number) => ({ kind: "duration" as const, durationMs });
const iterations = (iterations: number) => ({ kind: "iterations" as const, iterations });
const condition = (command: string, until = true) => ({ command, until });

describe("loop parsing", () => {
	test.each([
		["   ", {}],
		["10", { limit: iterations(10) }],
		["10min", { limit: duration(600_000) }],
		["1h30m", { limit: duration(5_400_000) }],
		["5 fix the bug", { limit: iterations(5), prompt: "fix the bug" }],
		["keep going --until it works", { prompt: "keep going --until it works" }],
		[
			"20 --until 'bun test' fix the tests",
			{ limit: iterations(20), condition: condition("bun test"), prompt: "fix the tests" },
		],
		["--while 'test -f GO'", { condition: condition("test -f GO", false) }],
		["--until='bun test'", { condition: condition("bun test") }],
		["--until true keep going", { condition: condition("true"), prompt: "keep going" }],
		["--until '--foo'", { condition: condition("--foo") }],
		['10 minutes --until "a  b" go', { limit: duration(600_000), condition: condition("a  b"), prompt: "go" }],
		['10m --until "a  b" go', { limit: duration(600_000), condition: condition("a  b"), prompt: "go" }],
		[
			`--until "node -e \\"process.exit(0)\\"" fix it`,
			{ condition: condition('node -e "process.exit(0)"'), prompt: "fix it" },
		],
		["--until 'bun test'\nfix the tests", { condition: condition("bun test"), prompt: "fix the tests" }],
	] as const)("parses %s", (args, expected) => {
		expect(parseLoopArgs(args)).toEqual(expected);
	});

	test.each([
		["0", "Loop count must be a positive integer."],
		["-1", "Usage: /loop"],
		["10fortnights", "Loop duration unit must be seconds, minutes, or hours."],
		["--until --while 'bun test'", "needs a shell command"],
		["--until -f GO", "needs a shell command"],
		["--until", "needs a shell command"],
		["--until ''", "needs a shell command"],
		["--until 'bun test", "--until has an unterminated quote."],
		["--until 'a' --while 'b'", "Use only one of --while or --until."],
		["--untl 'bun test'", "Unknown /loop flag --untl"],
		["--until-ish 'bun test'", "Unknown /loop flag --until-ish"],
		["--until123 fix", "Unknown /loop flag --until123"],
		["--until, keep going", "Unknown /loop flag --until,"],
	] as const)("rejects %s", (args, error) => {
		expect(parseLoopArgs(args)).toContain(error);
	});
});

describe("loop limit runtime", () => {
	test("allows exactly the configured number of auto-submitted iterations", () => {
		const parsed = parseLoopArgs("3");
		if (typeof parsed === "string" || !parsed.limit) throw new Error("expected parsed limit");
		expect(parsed.limit).toEqual({ kind: "iterations" as const, iterations: 3 });

		const limit = createLoopLimitRuntime(parsed.limit);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(false);
		expect(limit).toEqual({ kind: "iterations", initial: 3, remaining: 0 });
	});

	test("stops duration-limited loops at the configured deadline", () => {
		const parsed = parseLoopArgs("10m");
		if (typeof parsed === "string" || !parsed.limit) throw new Error("expected parsed limit");
		expect(parsed.limit).toEqual({ kind: "duration" as const, durationMs: 600_000 });

		const limit = createLoopLimitRuntime(parsed.limit, 1_000);
		expect(consumeLoopLimitIteration(limit, 600_999)).toBe(true);
		expect(isLoopDurationExpired(limit, 600_999)).toBe(false);
		expect(consumeLoopLimitIteration(limit, 601_000)).toBe(false);
		expect(isLoopDurationExpired(limit, 601_000)).toBe(true);
	});
});

/** mulberry32: small seeded PRNG so a failing case replays from the printed seed. */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("every clause", () => {
	// The test's own unit table: every spelling the /loop grammar accepts.
	const UNIT_MS: Record<string, number> = {
		s: 1_000,
		sec: 1_000,
		secs: 1_000,
		second: 1_000,
		seconds: 1_000,
		m: 60_000,
		min: 60_000,
		mins: 60_000,
		minute: 60_000,
		minutes: 60_000,
		h: 3_600_000,
		hr: 3_600_000,
		hrs: 3_600_000,
		hour: 3_600_000,
		hours: 3_600_000,
	};
	const UNITS = Object.keys(UNIT_MS);
	const SEED = 0x0e_7e_12;

	test(`parses generated interval, limit, condition, and prompt combinations (seed ${SEED})`, () => {
		let state = SEED;
		const random = (n: number): number => {
			state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
			return state % n;
		};
		for (let i = 0; i < 500; i++) {
			const amount = 1 + random(999);
			const unit = UNITS[random(UNITS.length)];
			let intervalText: string;
			let intervalMs: number;
			switch (random(3)) {
				case 0:
					intervalText = `${amount}${unit}`;
					intervalMs = amount * UNIT_MS[unit];
					break;
				case 1:
					intervalText = `${amount} ${unit}`;
					intervalMs = amount * UNIT_MS[unit];
					break;
				default: {
					const second = 1 + random(59);
					const secondUnit = UNITS[random(UNITS.length)];
					intervalText = `${amount}${unit}${second}${secondUnit}`;
					intervalMs = amount * UNIT_MS[unit] + second * UNIT_MS[secondUnit];
				}
			}
			const limitAmount = 1 + random(50);
			const limitKind = random(3);
			const limitText = limitKind === 0 ? "" : limitKind === 1 ? `${limitAmount} ` : `${limitAmount}m `;
			const limit =
				limitKind === 0
					? undefined
					: limitKind === 1
						? { kind: "iterations" as const, iterations: limitAmount }
						: { kind: "duration" as const, durationMs: limitAmount * 60_000 };
			const withCondition = random(2) === 1;
			const later = random(2) === 1;
			const input = `${limitText}every ${later ? "+" : ""}${intervalText}${withCondition ? " --until 'x'" : ""} p`;

			expect({ input, parsed: parseLoopArgs(input) }).toEqual({
				input,
				parsed: {
					limit,
					intervalMs,
					later: later || undefined,
					condition: withCondition ? { command: "x", until: true } : undefined,
					prompt: "p",
				},
			});
		}
	});

	test.each([
		["every", "every needs a duration, for example /loop every 15m."],
		["every 15", "LOOP_USAGE"],
		["every 1.5h", "LOOP_USAGE"],
		["every 0m", "Loop duration must be positive."],
		["every 10x", "Loop duration unit must be seconds, minutes, or hours."],
		["every 15m every 5m", "Use only one every."],
	])("%p is an error", (input, error) => {
		const parsed = parseLoopArgs(input);
		if (error === "LOOP_USAGE") expect(parsed).toStartWith("Usage: /loop [count|duration] [every [+]<duration>]");
		else expect(parsed).toBe(error);
	});

	test("every followed by a word is prompt text", () => {
		expect(parseLoopArgs("every file has a test")).toEqual({ prompt: "every file has a test" });
	});

	test("only the first duration after every belongs to the interval", () => {
		expect(parseLoopArgs("every 15m 2h go")).toEqual({ intervalMs: 900_000, prompt: "2h go" });
	});

	test.each<[string, ParsedLoopArgs]>([
		["every +1h go", { intervalMs: 3_600_000, later: true, prompt: "go" }],
		[
			"3 every +90 seconds go",
			{ limit: { kind: "iterations", iterations: 3 }, intervalMs: 90_000, later: true, prompt: "go" },
		],
		["every 1h +2 go", { intervalMs: 3_600_000, prompt: "+2 go" }],
		["every + 1h", { prompt: "every + 1h" }],
		["every ++1h", { prompt: "every ++1h" }],
	])("every with + prefix: %p", (input, expected) => {
		expect(parseLoopArgs(input)).toEqual(expected);
	});

	test("property: a ; after any clause parses the same as a space", () => {
		const seed = 0x5e_9a_7e;
		const next = rng(seed);
		const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
		const LIMITS = [undefined, "1", "10", "30m", "2h", "1h30m", "90 minutes", "2 hours"];
		const EVERYS = [undefined, "every 15m", "every 1h30m", "every 45 seconds", "every 5 min"];
		const SEPARATORS = [";", "; ", " ;", " ; "];
		// The prompt's first word must not extend a clause: no flag, digit, unit word, or `every`.
		const FIRST_WORDS = ["show", "check", "a;b", "report.", "fix;"];
		const WORDS = ["every", "5m", "10", "minutes", "hours", "a;b", ";", "--x", "progress"];
		for (let i = 0; i < 500; i++) {
			const clauses = [pick(LIMITS), pick(EVERYS)].filter(clause => clause !== undefined);
			if (clauses.length === 0) continue;
			const words = [pick(FIRST_WORDS)];
			for (let n = Math.floor(next() * 4); n > 0; n--) words.push(pick(WORDS));
			const prompt = words.join(" ");
			const spaced = `${clauses.join(" ")} ${prompt}`;
			const separated = `${clauses.map(clause => clause + pick(SEPARATORS)).join(" ")}${prompt}`;
			const where = `seed=${seed} case=${i} input=${JSON.stringify(separated)}`;
			const parsed = parseLoopArgs(separated);
			if (typeof parsed === "string") throw new Error(`${where} error=${parsed}`);
			expect(parsed.prompt, where).toBe(prompt);
			expect(parseLoopArgs(spaced), where).toEqual(parsed);
		}
	});

	test.each<[string, ParsedLoopArgs | "LOOP_USAGE"]>([
		["every 15m;", { intervalMs: 900_000 }],
		["fix a; then b", { prompt: "fix a; then b" }],
		// A ; ends a spaced duration: the unit word after it is prompt text.
		["10; hours of X", { limit: { kind: "iterations", iterations: 10 }, prompt: "hours of X" }],
		["every 15; minutes X", "LOOP_USAGE"],
	])("separator boundary %p", (input, expected) => {
		const parsed = parseLoopArgs(input);
		if (expected === "LOOP_USAGE") expect(parsed).toStartWith("Usage: /loop");
		else expect(parsed).toEqual(expected);
	});

	test("the keyword is case-insensitive", () => {
		expect(parseLoopArgs("EVERY 15m")).toEqual({ intervalMs: 900_000 });
	});
});
