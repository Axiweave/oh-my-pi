import { expect, it } from "bun:test";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";

it.each(["escape", "enter"])("restores the same session header row after a delete question (%s)", async key => {
	const sessions = Array.from({ length: 50 }, (_, i) =>
		sessionEntry(
			String(i),
			`Session ${i} ${"long title ".repeat(10)}`,
			new Date(1_800_000_000_000 - i * 60000).toISOString(),
		),
	);
	const deleted: string[] = [];
	const picker = mountSessionSelector(
		{
			sessions,
			onDelete: async session => {
				deleted.push(session.id);
				return true;
			},
		},
		{ columns: 40, rows: 24 },
	);
	try {
		const header = () =>
			picker
				.screen()
				.split("\n")
				.findIndex(row => row.includes("Resume Session"));
		const before = header();
		expect(before).toBeGreaterThanOrEqual(0);
		picker.press("backspace");
		expect(picker.screen()).toContain("Delete session?");
		picker.press(key);
		await Promise.resolve();
		expect(header()).toBe(before);
		expect(deleted).toEqual(key === "enter" ? ["0"] : []);
		expect(picker.enter()?.id).toBe(key === "enter" ? "1" : "0");
	} finally {
		picker.term.dispose();
	}
});
