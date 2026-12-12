/**
 * The optimistic user row painted at submit must be swapped for the canonical
 * row, never left behind next to it, even when a frame retires settled blocks
 * into native scrollback before the canonical `message_start` arrives.
 *
 * Speckit-auto submits `/speckit.plan` through `startPendingSubmission`; the
 * canonical message is the expanded template, so EventController replaces the
 * raw row. A committed row cannot be removed, which left a plain
 * `/speckit.plan` row above the collapsed command card.
 */
import { describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { useModeHarness } from "./helpers/tcodingagen19";

const REPLY = "PLAN_REPLY";

describe("InteractiveMode optimistic user row", () => {
	const h = useModeHarness({
		terminal: { columns: 100, rows: 24 },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "anthropic-test-key"),
		agent: {
			getApiKey: () => "k",
			streamFn: createMockModel({ handler: { content: [REPLY] } }).stream,
		},
		session: () => ({
			settings: Settings.isolated({ "display.streamingScrollback": true }),
			slashCommands: [
				{
					name: "speckit.plan",
					description: "plan",
					content: Array.from({ length: 40 }, (_, i) => `Template line ${i}`).join("\n"),
					source: "test",
				},
			],
		}),
	});

	it.each([
		["an expanded file command (speckit-auto /speckit.plan)", "/speckit.plan"],
		["a same-text prompt", "Say hello"],
	] as const)("shows one user row for %s after the canonical message_start", async (_, text) => {
		const { mode, session, term } = h;
		await mode.init({ suppressWelcomeIntro: true });
		mode.fileSlashCommands = new Set(["speckit.plan"]);
		await submitInteractiveInput(mode, session, mode.startPendingSubmission({ text }));
		await term.waitFor(() => term.text().includes(REPLY));
		const rows = term
			.text()
			.split("\n")
			.map(row => row.trim());
		expect(rows.filter(row => row === text)).toHaveLength(1);
	});
});
