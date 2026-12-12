import { findLeadingSlashCommandStart } from "../../autocomplete/tokens";
import { queueShorthandBodyStart } from "../../modes/view-model/prompt/queue-input";
import type { AutocompleteProvider } from "./autocomplete";
import type { ComposerDecoration } from "./composer";

export type SendMode = "queue" | "guide" | "stop" | "notice";

/** An unpadded base64url UTF-8 message. Reject empty text and partial bytes. */
export function decodeSendPacket(value: string): { mode: SendMode; text: string } | undefined {
	const match = /^(queue|guide|stop|notice)\.([A-Za-z0-9_-]+)$/.exec(value);
	if (!match || match[2]!.length % 4 === 1) return undefined;
	try {
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		const text = decoder.decode(Buffer.from(match[2]!, "base64url"));
		return text ? { mode: match[1] as SendMode, text } : undefined;
	} catch {
		return undefined;
	}
}

const WRAPPERS: Record<string, true> = { queue: true, plan: true, debate: true, vibe: true };

export interface HostEdit {
	from: number;
	to: number;
	insert: string;
	cursor: number;
}

/** All offsets refer to the atom document projection. Never rewrite the untouched body. */
export function toggleQueueEdit(text: string, cursor: number): HostEdit {
	const { line, anchor } = queueShorthandBodyStart(text);
	if (!line && !anchor) return { from: 0, to: 0, insert: "->\n", cursor: cursor + 3 };
	const to = line ? text.indexOf("\n") + 1 || text.length : anchor;
	return { from: 0, to, insert: "", cursor: Math.max(0, cursor - to) };
}

/** A prompt replaces the first command inside a wrapper. A keyword follows the first command. */
export function leadingEdit(text: string, cursor: number, name: string, prompt: boolean): HostEdit | undefined {
	if (!prompt && text.split(/\s+/u).includes(name)) return undefined;
	const { line, anchor } = queueShorthandBodyStart(text);
	const lines = text.split("\n");
	const offset = line ? lines[0]!.length + 1 : 0;
	if (line === lines.length) {
		const insert = `\n${prompt ? "/" : ""}${name} `;
		return { from: text.length, to: text.length, insert, cursor: text.length + insert.length };
	}
	const target = lines[line]!;
	const nest = prompt && WRAPPERS[name] === true;
	let at = anchor;
	if (prompt && !nest) {
		const wrapper = /^\s*\/([^\s/]+)(?:\s+|$)/u.exec(target.slice(at));
		if (wrapper && WRAPPERS[wrapper[1]!] === true) at += wrapper[0].length;
	}
	const slash = findLeadingSlashCommandStart(target.slice(at));
	const start = at + (slash ?? 0);
	const space = target.slice(start).search(/\s/u);
	const end = slash === null ? at : space < 0 ? target.length : start + space;
	if (nest && target.slice(start, end) === `/${name}`) return undefined;
	const from = prompt ? start : end;
	const to = nest ? start : end;
	const lead = from > 0 && !/\s/u.test(target[from - 1]!) ? " " : "";
	const trail = prompt ? slash === null || nest || to === target.length : !/\s/u.test(target[to] ?? "");
	const insert = `${lead}${prompt ? "/" : ""}${name}${trail ? " " : ""}`;
	if (target.slice(from, to) === insert) return undefined;
	// At column zero in a nonempty draft, a new command goes after the parked caret.
	const parked = prompt && slash === null && (target.slice(at).trim() !== "" || line < lines.length - 1);
	if (cursor > offset + from || (cursor === offset + from && !parked)) {
		cursor = Math.max(cursor, offset + to) + insert.length - (to - from);
	}
	return { from: offset + from, to: offset + to, insert, cursor };
}

/** The provider returns line columns. The terminal and native painters take draft offsets. */
export function commandDecorations(text: string, provider: AutocompleteProvider | undefined): ComposerDecoration[] {
	if (!provider?.getRecognizedCommandRanges || !text.includes("/")) return [];
	const body = queueShorthandBodyStart(text);
	const ranges: ComposerDecoration[] = [];
	let offset = 0;
	for (const [i, line] of text.split("\n").entries()) {
		const anchor = i === body.line ? body.anchor : 0;
		for (const [from, to] of provider.getRecognizedCommandRanges(line.slice(anchor), i === body.line)) {
			ranges.push({ from: offset + anchor + from, to: offset + anchor + to, s: "accent" });
		}
		offset += line.length + 1;
	}
	return ranges;
}
