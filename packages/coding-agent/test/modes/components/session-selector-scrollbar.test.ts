import { expect, it } from "bun:test";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";

it.each([2, 50])("shows the scrollbar only on overflow (%i sessions)", count => {
	const sessions = Array.from({ length: count }, (_, i) => sessionEntry(String(i), `Session ${i}`, "2025-01-01"));
	const picker = mountSessionSelector({ sessions }, { columns: 80, rows: 30 });
	try {
		expect(picker.screen().includes("█")).toBe(count === 50);
	} finally {
		picker.term.dispose();
	}
});
