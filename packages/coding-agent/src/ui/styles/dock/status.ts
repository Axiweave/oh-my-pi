/** Activity line: a compact todo summary above the full-width working row or idle trailer. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext, roleOf } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { StatusHudModel } from "../../dock/status";
import { termOf } from "../messages/fill";
import { todoCompactLine } from "./todo";

function paintActivity(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ status: StatusHudModel }>(node).status;
	if (!model) return EMPTY_BLOCK;
	const status = node.children().find(child => roleOf(child) === "omp.hud.status");
	const block = status && model.current() ? cx.paint(status, cx.width) : EMPTY_BLOCK;
	const todo = model.todo;
	const view = todo?.compact() ? todo.window() : undefined;
	if (block.rows.length && !view) return block;
	const rows = [""];
	if (view) rows.push(todoCompactLine(cx.theme, view, cx.width));
	if (block.rows.length) {
		rows.push(...block.rows.slice(1));
	} else {
		const trailer = model.idleTrailer();
		if (trailer)
			rows.push(`${" ".repeat(Math.max(0, cx.width - visibleWidth(trailer)))}${truncate(trailer, cx.width)}`);
	}
	return rows.length > 1 ? { rows } : EMPTY_BLOCK;
}

defineRolePainter("row", "omp.hud.activity", paintActivity);
