import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import "../../../src/ui/styles/tools/edit";
import type { EditToolDetails } from "../../../src/tools/details/edit";
import type { ToolPresenter } from "../../../src/ui/tools/contract";
import { type EditArgs, editToolPresenter } from "../../../src/ui/tools/edit";
import { plainToolRows, toolScreenSuite } from "./screens";

// The screen capture fed the renderer a spinner frame until "spinner stopped", even after
// the args completed or while a result streamed; the transcript spins only while args stream.
const capturePresenter: ToolPresenter<EditArgs, EditToolDetails> = {
	...editToolPresenter,
	call(args, state) {
		const view = editToolPresenter.call!(args, state);
		return view && { ...view, term: { ...view.term, spinning: true } };
	},
	result(result, state, args) {
		const view = editToolPresenter.result!(result, state, args);
		return view && state.isPartial ? { ...view, term: { ...view.term, spinning: true } } : view;
	},
};

toolScreenSuite({ dir: "tools/edit", name: "edit", presenter: capturePresenter });

test("a streamed edit keeps the tail in the same number of rows as diff lines wrap", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({ id: "edit-preview", name: "edit", presenter: editToolPresenter });
	const heights = new Set<number>();
	for (const length of [5, 100, 1000]) {
		const previewDiff = `${"+  1|earlier\n".repeat(18)}+  2|${"z".repeat(length)}tail`;
		call.updateArgs({ path: "test.txt", previewDiff });
		const rows = plainToolRows(call, env, 48);
		expect(rows.join("\n")).toContain("tail");
		heights.add(rows.length);
	}
	expect(heights.size).toBe(1);
});
