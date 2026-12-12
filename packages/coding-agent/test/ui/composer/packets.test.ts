import { describe, expect, it, vi } from "bun:test";
import { CombinedAutocompleteProvider } from "../../../src/autocomplete/autocomplete";
import { KEYBINDINGS, type Keybinding } from "../../../src/config/keybindings/app-keybindings";
import { KeybindingsManager } from "../../../src/config/keybindings/keybindings";
import { type AutocompleteSuggestions, Composer } from "../../../src/ui/composer";
import { typeKeys } from "../../helpers/tcodingagen30-composer";
import { settle } from "./harness";

function packet(command: string): string {
	return `\x1b_pi:${command}\x1b\\`;
}

describe("host draft edits", () => {
	it.each([
		["", "prompt;skill:a", "/skill:a "],
		["", "prompt;plan", "/plan "],
		["", "keyword;ultrathink", "ultrathink "],
		["-> ", "prompt;skill:a", "-> \n/skill:a "],
		["->", "prompt;compact", "->\n/compact "],
		["=>", "prompt;compact", "=>\n/compact "],
		["->", "keyword;workflowz", "->\nworkflowz "],
		["-> /old body", "prompt;new", "-> /new body"],
		["->\n/old junk", "prompt;review", "->\n/review junk"],
		["->\nfix the bug", "prompt;compact", "->\n/compact fix the bug"],
		["-> /skill:x go", "prompt;plan", "-> /plan /skill:x go"],
		["/queue", "prompt;skill:z", "/queue /skill:z "],
		["/plan body", "keyword;workflowz", "/plan workflowz body"],
		["-> /plan body", "keyword;workflowz", "-> /plan workflowz body"],
		["-> fix the bug", "keyword;orchestrate", "-> orchestrate fix the bug"],
		["->\nfix the bug", "keyword;ultrathink", "->\nultrathink fix the bug"],
		["body", "keyword;bad word", "body"],
		["body", "prompt;bad/name", "body"],
	])("edits %j with %s once and parks the caret after an empty body", (draft, command, expected) => {
		const editor = new Composer({ text: draft });
		editor.handlePacket(packet(command), false);
		expect(editor.text()).toBe(draft);
		editor.handlePacket(packet(command), true);
		editor.handlePacket(packet(command), true);
		expect(editor.text()).toBe(expected);
		expect(editor.cursor()).toBe(expected.length);
	});

	it("keeps the wrapper when a prompt replaces the wrapped command", () => {
		const editor = new Composer({ text: "/skill:x fix it" });
		editor.setCursor(editor.text().length - 2);
		editor.handlePacket(packet("prompt;queue"), true);
		editor.handlePacket(packet("prompt;queue"), true);
		expect(editor.text()).toBe("/queue /skill:x fix it");
		editor.handlePacket(packet("prompt;skill:y"), true);
		editor.insertText("X");
		expect(editor.text()).toBe("/queue /skill:y fix Xit");
	});

	it.each(["body", "-> fix the bug"])("leaves a caret parked at the start of %j alone", text => {
		const editor = new Composer({ text });
		editor.setCursor(0);
		editor.handlePacket(packet("prompt;compact"), true);
		expect(editor.cursor()).toBe(0);
	});

	it("keeps the cursor in the queue body and preserves unrelated atoms", () => {
		const editor = new Composer({ text: "-> fix the bug" });
		editor.insertTextAttachment("a large paste");
		const chip = editor.chips()[0]!;
		editor.setCursor(12);
		editor.handlePacket(packet("prompt;compact"), true);
		editor.handlePacket(packet("keyword;ultrathink"), true);
		editor.insertText("X");
		expect(editor.expandedText()).toBe("-> /compact ultrathink fix the bXuga large paste ");
		expect(editor.chips()[0]?.id).toBe(chip.id);
	});

	it("round trips a queue header without moving the body caret", () => {
		for (const text of ["", "x", "fix the bug", "a\nb\n", "1. one\n2. two", "-x", "=y"]) {
			const editor = new Composer({ text });
			editor.toggleQueuePrefix();
			expect(editor.text()).toBe(`->\n${text}`);
			editor.toggleQueuePrefix();
			editor.insertText("X");
			expect(editor.text()).toBe(`${text}X`);
		}
	});

	it.each([
		["->", ""],
		["=>", ""],
		["->\n", ""],
		["-> fix it", "fix it"],
		["->fix it", "fix it"],
		["=>\nfix\nit", "fix\nit"],
		["->  \nfix", "fix"],
	])("removes %j's queue header", (text, body) => {
		const editor = new Composer({ text });
		editor.toggleQueuePrefix();
		editor.insertText("X");
		expect(editor.text()).toBe(`${body}X`);
	});
});

it.each(["", "-> ", "->\n"])("recognizes commands after %j and refreshes on provider and draft edits", header => {
	const editor = new Composer({ text: `${header}/old fix /skill:trace` });
	const commands = ["old", "speckit.plan", "skill:trace"].map(name => ({ name, description: name }));
	const check = (tokens: string[]) => {
		const ranges = tokens.map(token => {
			const from = editor.text().indexOf(token);
			return { from, to: from + token.length, s: "accent" };
		});
		expect(editor.field.props()).toMatchObject({ term: { decor: ranges } });
	};
	check([]);
	editor.setAutocomplete(new CombinedAutocompleteProvider(commands, "/tmp"));
	check(["/old", "/skill:trace"]);
	editor.handlePacket(packet("prompt;speckit.plan"), true);
	check(["/speckit.plan", "/skill:trace"]);
	editor.handlePacket(packet("keyword;ultrathink"), true);
	check(["/speckit.plan", "/skill:trace"]);
	editor.handlePacket(packet("prompt;unknown"), true);
	check(["/skill:trace"]);
	editor.setAutocomplete(undefined);
	check([]);
});

it("cancels a pending hidden completion before Escape reaches the interrupt handler", async () => {
	const refresh = Promise.withResolvers<AutocompleteSuggestions | null>();
	const started = Promise.withResolvers<void>();
	const editor = new Composer({
		autocomplete: {
			getSuggestions(_lines, _line, col, signal) {
				if (col === 1) return { items: [{ value: "@alpha.ts" }], prefix: "@" };
				started.resolve();
				signal?.addEventListener("abort", () => refresh.resolve(null));
				return refresh.promise;
			},
			applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
		},
	});
	const interrupt = vi.fn(() => true);
	editor.addKeyHandler(key => key.id === "escape" && interrupt());
	typeKeys(editor, "@");
	await settle();
	expect(editor.completing()).toBe(true);
	typeKeys(editor, "z");
	await started.promise;
	expect(editor.completing()).toBe(false);
	typeKeys(editor, "\x1b");
	expect(interrupt).toHaveBeenCalledTimes(1);
	expect(await refresh.promise).toBeNull();
	expect(editor.completing()).toBe(false);
	expect(editor.text()).toBe("@z");
});

it("keeps the cyber chord exclusive and the queue and profile defaults available", () => {
	const keys = KeybindingsManager.inMemory();
	const owners = (Object.keys(KEYBINDINGS) as Keybinding[]).filter(action =>
		keys.keysFor(action).includes("alt+shift+x"),
	);
	expect(owners).toEqual(["app.model.toggleCyber"]);
	expect(keys.keysFor("app.message.toggleQueue")).toEqual(["alt+q", "alt+shift+q"]);
	expect(keys.keysFor("app.model.cycleProfileForward")).toEqual(["alt+shift+m"]);
	for (const id of ["app.model.cycleProfileBackward", "app.prewalk.toggle", "app.speckitAuto.toggle"] as const)
		expect(keys.keysFor(id)).toEqual([]);
});
