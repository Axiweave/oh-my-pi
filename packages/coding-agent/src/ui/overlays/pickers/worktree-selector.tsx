/** @jsxImportSource @oh-my-pi/pi-tui */
import { computed, type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { formatWorktreePathForDisplay } from "../../../modes/view-model/overlays/worktree-selector";
import type { WorktreeDestination } from "../../../session/session-worktree";
import "../../styles/pickers/worktree";
import { editLine, type LineState } from "../settings/line-edit";
import { confirmKbd } from "../../keys/hints";
import { closeAction, pickerAction, PICKER_KEY } from "./select-sheet";

/** Keep paths out of picker ids. The display form escapes ambiguous whitespace but selection returns the exact root. */
export function WorktreeSelector(props: {
	readonly items: readonly WorktreeDestination[];
	matches(item: WorktreeDestination, query: string): boolean;
	done(path: string | undefined): void;
}): JSXNode {
	const line = signal<LineState>({ text: "", cursor: 0 });
	const destinations = props.items.map(({ label, path }, index) => ({
		id: String(index),
		label,
		detail: formatWorktreePathForDisplay(path),
	}));
	const items = computed(() => {
		const query = line().text;
		return query.trim() ? destinations.filter((_, index) => props.matches(props.items[index]!, query)) : destinations;
	});
	const selected = signal<string | null>(items()[0]?.id ?? null);
	const pick = (id: string | null): void => {
		if (id !== null && items().some(item => item.id === id)) props.done(props.items[Number(id)]!.path);
	};
	// A custom overlay focuses its root, so the picker itself must own the keys.
	return (
		<picker
			key={PICKER_KEY}
			title="Move to Worktree"
			query={() => line().text}
			cursor={() => line().cursor}
			items={items}
			selected={selected}
			empty={destinations.length ? "No matching worktrees" : "No other worktrees found"}
			term={{ look: "omp.worktrees" }}
			actions={[pickerAction("confirm", "Move", confirmKbd(), { primary: true }), closeAction()]}
			onKey={key => {
				const current = line();
				const next = editLine(current, key);
				if (!next) return false;
				line.set(next);
				if (next.text !== current.text) selected.set(items()[0]?.id ?? null);
				return true;
			}}
			onSelect={id => {
				if (items().some(item => item.id === id)) selected.set(id);
			}}
			onActivate={pick}
			onAction={act => {
				if (act === "confirm") pick(selected());
				else if (act === "close") props.done(undefined);
			}}
		/>
	);
}
