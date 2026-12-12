import { expect, it } from "bun:test";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";

it("shows a status badge for an interrupted, aborted, failed or pending session only", () => {
	const states = ["interrupted", "aborted", "error", "pending", "unknown", "complete", undefined] as const;
	const sessions = states.map((status, i) => sessionEntry(String(i), `Title ${i}`, "2025-01-01", { status }));
	const picker = mountSessionSelector({ sessions });
	try {
		const rows = picker.screen().split("\n");
		for (const [i, status] of states.entries()) {
			const row = rows.find(line => line.includes(`Title ${i}`));
			expect(row).toBeDefined();
			if (status && status !== "unknown" && status !== "complete") expect(row).toContain(` ${status}`);
			else expect(row).not.toMatch(/unknown|complete|interrupted|aborted|error|pending/);
		}
	} finally {
		picker.term.dispose();
	}
});
