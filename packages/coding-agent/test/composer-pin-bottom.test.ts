import { describe, expect, it } from "bun:test";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createModeTerminal } from "./helpers/mode-terminal";

describe("inline composer pin", () => {
	it.each([false, true])("fills only the slack between transcript and composer (pin=%s)", async pinned => {
		const terminal = createModeTerminal({ columns: 40, rows: 8 });
		const { shell } = terminal.frame;
		const live = signal(["one", "two"]);
		shell.transcript.append(() => jsx("rows", { lines: live }));
		shell.dock.slot("editorGap").clear();
		shell.dock.slot("composer").set(() => jsx("rows", { lines: ["EDITOR"] }));
		try {
			await shell.start({
				theme: currentTheme,
				native: false,
				driver: terminal.memory.options,
				pinComposerBottom: () => pinned,
			});
			expect(terminal.screen()).toEqual(["one", "two", ...(pinned ? Array(5).fill("") : []), "EDITOR"]);
			live.set(["one", "two", "three", "four", "five", "six", "seven"]);
			await shell.nextFrame();
			expect(terminal.screen()).toEqual([...live(), "EDITOR"]);
			live.set(["summary"]);
			shell.host!.replayHistory();
			await shell.nextFrame();
			expect(terminal.screen()).toEqual(["summary", ...(pinned ? Array(6).fill("") : []), "EDITOR"]);
		} finally {
			await shell.stop();
			terminal.dispose();
		}
	});

	it.each([false, true])(
		"keeps every displaced command and tool row while the HUD and reply grow (pin=%s)",
		async pinned => {
			const terminal = createModeTerminal({ columns: 90, rows: 24 });
			const { shell } = terminal.frame;
			const committed = Array.from({ length: 40 }, (_, i) => `COMMITTED_${i}`);
			const tool = ["COMMAND", "READ", ...Array.from({ length: 8 }, (_, i) => `BASH_OUTPUT_${i}`)];
			const live = signal<string[]>([]);
			const chrome = signal(["EDITOR"]);
			shell.dock.slot("editorGap").clear();
			shell.dock.slot("composer").set(() => jsx("rows", { lines: chrome }));
			shell.transcript.settle(shell.transcript.append(() => jsx("rows", { lines: committed })));
			try {
				await shell.start({
					theme: currentTheme,
					native: false,
					driver: terminal.memory.options,
					pinComposerBottom: () => pinned,
				});
				shell.transcript.settle(shell.transcript.append(() => jsx("rows", { lines: tool })));
				shell.transcript.append(() => jsx("rows", { lines: live }));
				chrome.set(["TODO", "TASK_1", "TASK_2", "TASK_3", "WORKING", "EDITOR"]);
				for (const count of [1, 5, 12, 16, 3, 0]) {
					live.set(Array.from({ length: count }, (_, i) => `LIVE_${i}`));
					await shell.nextFrame();
					expect(terminal.text().split("\n").filter(Boolean)).toEqual([
						...committed,
						...tool,
						...live(),
						...chrome(),
					]);
					expect(terminal.scrollback().some(row => /^(LIVE_|TODO|EDITOR|WORKING)/.test(row))).toBe(false);
					if (pinned) expect(terminal.engine.line(23).trimEnd()).toBe("EDITOR");
				}
				chrome.set(["EDITOR", "STATUS"]);
				await shell.nextFrame();
				const base = terminal.engine.scrollbackLength;
				for (const draft of ["a", "ab", "abc", ""]) {
					chrome.set([`EDITOR ${draft}`, "STATUS"]);
					await shell.nextFrame();
					expect(terminal.engine.scrollbackLength).toBe(base);
					expect(terminal.screen().slice(-2)).toEqual([`EDITOR ${draft}`.trimEnd(), "STATUS"]);
				}
			} finally {
				await shell.stop();
				terminal.dispose();
			}
		},
	);

	it("clips under a temporary report until completeScrollback starts billing it", async () => {
		const terminal = createModeTerminal({ columns: 40, rows: 8 });
		const { shell } = terminal.frame;
		const completeScrollback = signal(false);
		const lines = Array.from({ length: 7 }, (_, i) => `ROW_${i}`);
		const block = shell.transcript.append(() => jsx("rows", { lines }));
		shell.transcript.settle(block);
		shell.dock.slot("editorGap").clear();
		shell.dock.slot("composer").set(() => jsx("rows", { lines: ["EDITOR"] }));
		try {
			await shell.start({ theme: currentTheme, native: false, driver: terminal.memory.options, completeScrollback });
			const before = terminal.screen();
			const report = shell.dock.slot("report");
			const panel = () => jsx("rows", { lines: ["REPORT", "CLOSE"] });
			report.set(panel);
			await shell.nextFrame();
			expect(terminal.screen()).toEqual([...lines.slice(2), "REPORT", "CLOSE", "EDITOR"]);
			expect(shell.transcript.retired(block)).toBe(false);
			report.clear();
			await shell.nextFrame();
			expect(terminal.screen()).toEqual(before);
			report.set(panel);
			completeScrollback.set(true);
			await shell.nextFrame();
			expect(shell.transcript.retired(block)).toBe(true);
			expect(
				terminal
					.text()
					.split("\n")
					.filter(row => row.startsWith("ROW_")),
			).toEqual(lines);
		} finally {
			await shell.stop();
			terminal.dispose();
		}
	});
});
