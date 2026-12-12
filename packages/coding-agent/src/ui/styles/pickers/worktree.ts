/** Stacked worktree rows keep same-label checkouts distinct even at 40 columns. */
import type { Hit } from "@oh-my-pi/pi-tui/term/paint";
import {
	actionHintFor,
	boxedSheet,
	definePickerLook,
	pickerPage,
	pointer,
	queryRow,
	scrollWindow,
} from "@oh-my-pi/pi-tui/term/painters/picker";
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";

definePickerLook("omp.worktrees", (node, { theme, width, height }) => {
	const props = node.props() as TspPickerProps;
	const items = props.items ?? [];
	const inner = Math.max(1, width - 4);
	const body = [queryRow(theme, props.query ?? "", inner)];
	const hits: Hit[] = [];
	const selected = items.findIndex(item => item.id === props.selected);
	const count = Math.min(pickerPage(node), Math.max(1, Math.floor(((height ?? 24) - 4) / 2)));
	const { start, end } = scrollWindow(items.length, selected, count);
	for (const item of items.slice(start, end)) {
		const active = item.id === props.selected;
		const row = body.length + 1;
		const label = `${pointer(theme, active)}${item.label}`;
		body.push(truncate(active ? theme.style("accent", label) : label, inner));
		for (const line of wrap(String(item.detail), Math.max(1, inner - 2))) {
			body.push(`  ${theme.style(active ? "accent" : "dim", line)}`);
		}
		hits.push({ node, item: item.id, row, col: 2, width: inner, height: body.length + 1 - row });
	}
	if (!items.length) body.push(String(props.empty));
	body.push(actionHintFor(theme, props.actions));
	return boxedSheet(node, theme, width, "Move to Worktree", body, hits);
});
