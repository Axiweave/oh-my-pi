import { describe, expect, it } from "bun:test";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createModeTerminal } from "./helpers/mode-terminal";

const markers = Array.from({ length: 80 }, (_, i) => `MARK${String(i).padStart(3, "0")}`);
const paragraphs = markers.map(
	marker => `${marker} padded filler so this paragraph wraps across several rows of a narrow viewport.`,
);
const renderedMarkers = (text: string): string[] | null => text.match(/MARK\d{3}/g);

describe("inline streaming scrollback", () => {
	it.each([false, true])(
		"keeps prior shell history on startup and writes mutable rows once (pin=%s)",
		async pinned => {
			const terminal = createModeTerminal({ columns: 40, rows: 10 });
			const { shell } = terminal.frame;
			const previous = Array.from({ length: 12 }, (_, i) => `SHELL_${i}`);
			terminal.engine.write(`${previous.join("\r\n")}\r\n`);
			const original = terminal.scrollback();
			try {
				await terminal.frame.start({
					resizeScrollback: "preserve",
					clearHistory: true,
					pinComposerBottom: pinned,
					streamingScrollback: true,
				});
				shell.transcript.append(() => jsx("rows", { lines: markers }));
				await shell.nextFrame();
				expect(terminal.memory.output.join("")).not.toContain("\x1b[3J");
				expect(terminal.scrollback().slice(0, original.length)).toEqual(original);
				expect(renderedMarkers(terminal.text())).toEqual(markers);
			} finally {
				await shell.stop();
				terminal.dispose();
			}
		},
	);

	it.each([false, true])("retires every finished paragraph while streaming (full=%s)", async enabled => {
		const terminal = createModeTerminal({ columns: 40, rows: 12 });
		const { shell } = terminal.frame;
		const text = signal("");
		shell.transcript.append(() => jsx("md", { text, stream: true }));
		try {
			await shell.start({
				theme: currentTheme,
				native: false,
				driver: terminal.memory.options,
				frameInterval: 0,
				streamingScrollback: () => enabled,
			});
			for (const paragraph of paragraphs) {
				text.set(text() ? `${text()}\n\n${paragraph}` : paragraph);
				await shell.nextFrame();
			}
			expect(renderedMarkers(terminal.text())).toEqual(markers);
			expect(terminal.scrollback().join("\n")).toContain("MARK000");
			expect(terminal.screen().join("\n")).toContain("MARK079");
			const before = terminal.text();
			await shell.nextFrame();
			expect(terminal.text()).toBe(before);
		} finally {
			await shell.stop();
			terminal.dispose();
		}
	});

	it("replaces earlier mutable blocks and unfinished Markdown, then closes a fence without duplication", async () => {
		const terminal = createModeTerminal({ columns: 40, rows: 12 });
		const { shell } = terminal.frame;
		const tool = signal(["TOOLV1 alpha", "TOOLV1 beta"]);
		const text = signal(`PARASTART ${"word ".repeat(300)}PARAEND`);
		shell.transcript.append(() => jsx("rows", { lines: tool }));
		const reply = shell.transcript.append(() => jsx("md", { text, stream: true }));
		try {
			await shell.start({
				theme: currentTheme,
				native: false,
				driver: terminal.memory.options,
				streamingScrollback: () => true,
			});
			expect(terminal.scrollback().join("\n")).toContain("PARASTART");
			text.set(`${text()}\n\n\`\`\`text\n${markers.join("\n")}`);
			await shell.nextFrame();
			expect(terminal.scrollback().join("\n")).toContain("MARK000");
			tool.set(["TOOLV2 gamma", "TOOLV2 delta", "TOOLV2 epsilon"]);
			await shell.nextFrame();
			expect(terminal.text()).not.toContain("TOOLV1");
			expect(terminal.text().match(/TOOLV2/g)).toHaveLength(3);
			text.set(text().replace("PARASTART", "CORRECTED"));
			await shell.nextFrame();
			expect(terminal.text()).not.toContain("PARASTART");
			expect(terminal.text().match(/CORRECTED/g)).toHaveLength(1);
			text.set(`${text()}\n\`\`\`\n\nFINALTAIL`);
			shell.transcript.settle(reply);
			await shell.nextFrame();
			expect(renderedMarkers(terminal.text())).toEqual(markers);
			expect(terminal.text().match(/FINALTAIL/g)).toHaveLength(1);
		} finally {
			await shell.stop();
			terminal.dispose();
		}
	});

	it.each(["append", "rebuild", "preserve"] as const)(
		"keeps the draft out of scrollback through %s resizes and mode changes",
		async resizeScrollback => {
			const terminal = createModeTerminal({ columns: 40, rows: 12 });
			const { shell, composer } = terminal.frame;
			const streamingScrollback = signal(true);
			shell.transcript.append(() => jsx("md", { text: paragraphs.join("\n\n"), stream: true }));
			shell.setHome(composer.field);
			try {
				await shell.start({
					theme: currentTheme,
					native: false,
					driver: { ...terminal.memory.options, resizeScrollback, resizeSettleMs: 5 },
					streamingScrollback,
				});
				terminal.type("DRAFTMARKER");
				for (const [columns, rows, enabled] of [
					[30, 14, true],
					[40, 12, true],
					[40, 12, false],
					[40, 12, true],
				] as const) {
					streamingScrollback.set(enabled);
					terminal.resize(columns, rows);
					await terminal.settle();
					expect(renderedMarkers(terminal.text())).toEqual(markers);
					expect(terminal.scrollback().join("\n")).not.toContain("DRAFTMARKER");
					expect(
						terminal
							.screen()
							.join("\n")
							.match(/DRAFTMARKER/g),
					).toHaveLength(1);
				}
			} finally {
				await shell.stop();
				terminal.dispose();
			}
		},
	);

	it.each([20, 60])("appends only the unretired tail on shutdown during a resize to %s columns", async columns => {
		const terminal = createModeTerminal({ columns: 40, rows: 12 });
		const { shell } = terminal.frame;
		const lines = signal(markers.map(marker => `${marker} ${"x".repeat(24)}`));
		shell.transcript.append(() => jsx("rows", { lines }));
		try {
			await shell.start({
				theme: currentTheme,
				native: false,
				driver: terminal.memory.options,
				streamingScrollback: () => true,
			});
			lines.set([...lines(), "FINAL_PENDING"]);
			terminal.resize(columns, 12);
			const start = terminal.memory.output.length;
			await shell.stop();
			const flush = terminal.memory.output.slice(start).join("");
			expect(flush).not.toContain("\x1b[3J");
			expect(flush).not.toContain("MARK000");
			expect(flush).toContain("FINAL_PENDING");
			const text = terminal.text().replace(/\s/g, "");
			for (const row of lines()) expect(text).toContain(row.replaceAll(" ", ""));
		} finally {
			await shell.stop();
			terminal.dispose();
		}
	});
});
