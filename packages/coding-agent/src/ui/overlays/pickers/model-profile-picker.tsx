/** @jsxImportSource @oh-my-pi/pi-tui */
import { computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { editLine, type LineState } from "../settings/line-edit";
import { SelectSheet } from "./select-sheet";

/** The controller excludes the active profile. Tab cycles an empty search and completes a partial name. */
export function ModelProfilePicker(props: {
	readonly choices: readonly string[];
	readonly activeProfile: string | undefined;
	onSelect(name: string): void;
	onCancel(): void;
}): JSXNode {
	const line = signal<LineState>({ text: "", cursor: 0 });
	const items = computed(() => {
		const query = line().text.trim();
		let names = props.choices;
		if (query) {
			const pattern = new RegExp(query.split(/\s+/).map(RegExp.escape).join(".*"), "is");
			names = names.filter(name => pattern.test(name)).sort((a, b) => a.localeCompare(b));
		}
		return names.map(name => ({ id: name, label: name }));
	});
	const selected = signal<string | null>(items()[0]?.id ?? null);
	const onKey = (key: KeyEvent): boolean => {
		const current = line();
		if (key.id === "tab" || key.id === "shift+tab") {
			const id = selected();
			if (id === null) return true;
			const choices = items();
			const backward = key.id === "shift+tab";
			if (!current.text) {
				const at = choices.findIndex(item => item.id === id);
				selected.set(choices[(at + (backward ? -1 : 1) + choices.length) % choices.length]!.id);
			} else if (!backward && id !== current.text) {
				if (choices.length === 1) props.onSelect(id);
				else line.set({ text: id, cursor: id.length });
			}
			return true;
		}
		const next = editLine(current, key);
		if (!next) return false;
		line.set(next);
		if (next.text !== current.text) selected.set(items()[0]?.id ?? null);
		return true;
	};
	return (
		<col onKey={onKey}>
			<SelectSheet
				title={`Model Profile (${props.activeProfile ?? "none"})`}
				query={() => line().text}
				cursor={() => line().cursor}
				selected={selected}
				items={items}
				term={() => ({
					maxRows: 20,
					head: ["Search profiles:"],
					empty: line().text ? "No matching model profiles" : "No other model profiles",
				})}
				onPick={props.onSelect}
				onCancel={props.onCancel}
			/>
		</col>
	);
}
