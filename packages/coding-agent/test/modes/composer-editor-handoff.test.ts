import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { initTheme } from "../../src/ui/theme/service";
import { takeEditorOrigin } from "../../src/utils/external-editor";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";

describe("composer editor-origin markers", () => {
	let term: ModeTerminal;
	let received: string[];

	beforeAll(() => initTheme());
	beforeEach(async () => {
		term = createModeTerminal();
		await term.start();
		received = [];
		term.frame.composer.addKeyHandler(key => {
			received.push(key.id);
			return false;
		});
	});
	afterEach(async () => {
		takeEditorOrigin();
		await term.frame.shell.stop();
		term.dispose();
	});

	it.each([
		["open", "\x07", "ctrl+g"],
		["open", "\x1b[103;5u", "ctrl+g"],
		["submit", "\r", "enter"],
	])("consumes editor-%s and arms the nonce for %j", (action, raw, id) => {
		let originAtKey: string | undefined;
		term.frame.composer.addKeyHandler(() => {
			originAtKey = takeEditorOrigin();
			return true;
		});
		term.feed(`\x1b_pi:editor-${action};abc\x1b\\${raw}`);
		expect(received).toEqual([id]);
		expect(originAtKey).toBe("abc");
		expect(takeEditorOrigin()).toBeUndefined();
	});

	it.each([
		["\x1b_pi:editor-open;abc\x1b\\x\x07", ["x", "ctrl+g"]],
		["\x1b_pi:editor-open;abc\x1b\\\x07y", ["ctrl+g", "y"]],
		["\x07", ["ctrl+g"]],
	] as const)("does not leak a nonce to a later key: %j", (raw, keys) => {
		term.feed(raw);
		expect(received).toEqual([...keys]);
		expect(takeEditorOrigin()).toBeUndefined();
	});

	it("consumes prompt packets and routes actions without changing the draft", () => {
		const editor = term.frame.composer;
		const names: string[] = [];
		term.feed("\x1b_pi:prompt;help\x1b\\");
		expect(editor.text()).toBe("/help ");
		editor.onAction = name => names.push(name);
		term.feed("\x1b_pi:action;fork-spawn\x1b\\");
		editor.onAction = undefined;
		term.feed("\x1b_pi:action;fork-spawn\x1b\\");
		expect(names).toEqual(["fork-spawn"]);
		expect(received).toEqual([]);
		expect(editor.text()).toBe("/help ");
	});
});
