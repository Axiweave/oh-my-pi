import { expect, it } from "bun:test";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import { createModeTerminal } from "./helpers/mode-terminal";

it.each([false, true])("keeps one retired welcome and one editor across resizes (pin=%p)", async pinComposerBottom => {
	const terminal = createModeTerminal({ columns: 80, rows: 12, version: "test-界-tail" });
	const { frame } = terminal;
	const { shell } = frame;
	frame.setQuiet(false);
	frame.composer.setText("UNIQUE_DRAFT");
	const rows = Array.from({ length: 25 }, (_, index) => `ENTRY_${index}`);
	shell.transcript.settle(shell.transcript.append(() => jsx("rows", { lines: rows })));
	const live = signal<string[]>([]);
	shell.transcript.append(() => jsx("rows", { lines: live }));
	try {
		await frame.start({ resizeScrollback: "preserve", pinComposerBottom, driver: { resizeSettleMs: 1 } });
		await terminal.settle();
		expect(terminal.scrollback().join("\n")).toContain("test-界-tail");
		for (const columns of [100, 64, 80]) {
			live.set([`Thinking at ${columns}`]);
			terminal.resize(columns, 12);
			await terminal.settle();
			expect(terminal.text().match(/test-界-tail/g)).toHaveLength(1);
			expect(terminal.text().match(/UNIQUE_DRAFT/g)).toHaveLength(1);
			expect(terminal.screen().join("\n")).toContain("UNIQUE_DRAFT");
			expect(terminal.screen().join("\n")).toContain(`Thinking at ${columns}`);
		}
	} finally {
		await shell.stop();
		terminal.dispose();
	}
});
