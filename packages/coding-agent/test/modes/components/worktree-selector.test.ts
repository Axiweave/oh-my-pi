import { expect, test } from "bun:test";
import { WorktreeSelector } from "../../../src/ui/overlays/pickers/worktree-selector";
import { mountOverlay } from "../../helpers/overlay-terminal";

function mount(paths: string[], columns = 80) {
	const selected: (string | undefined)[] = [];
	const term = mountOverlay(
		() =>
			WorktreeSelector({
				items: paths.map(path => ({ path, label: "Detached HEAD" })),
				matches: (item, query) => item.path.toLowerCase().includes(query.toLowerCase()),
				done: value => selected.push(value),
			}),
		{ columns },
	);
	term.render();
	return { term, selected };
}

test("filters beyond the first page without committing before Enter", () => {
	const { term, selected } = mount(Array.from({ length: 20 }, (_, index) => `/tmp/worktree ${index}`));
	try {
		term.type("WoRkTrEe 19");
		expect(selected).toEqual([]);
		term.press("enter");
		expect(selected).toEqual(["/tmp/worktree 19"]);
	} finally {
		term.dispose();
	}
});

test("paths that differ by ambiguous whitespace and control characters render distinctly", () => {
	const paths = [" one", "  one", "", " ", "\u00a0two", "\u2002two", " two", "·two", "\x1b", "\\x1b"];
	const rendered = paths.map(suffix => {
		const { term } = mount([`/tmp/worktree${suffix}`]);
		try {
			return term.screen().join("\n");
		} finally {
			term.dispose();
		}
	});
	expect(new Set(rendered).size).toBe(paths.length);
});

test("same-label worktrees show both destination paths at 40 columns", () => {
	const { term, selected } = mount(["/tmp/prefix/checkout-alpha", "/tmp/prefix/checkout-beta"], 40);
	try {
		const screen = term.screen().join("\n");
		expect(screen).toContain("checkout-alpha");
		expect(screen).toContain("checkout-beta");
		term.press("escape");
		expect(selected).toEqual([undefined]);
	} finally {
		term.dispose();
	}
});
