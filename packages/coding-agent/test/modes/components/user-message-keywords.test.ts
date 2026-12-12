import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMagicKeywordsEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { imageLinksForMessage } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellGrid } from "@oh-my-pi/pi-tui/testing/cells";
import { terminalIdentity } from "@oh-my-pi/pi-tui/driver/session";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { formatAtomChip, legacyTextToRichText } from "../../../src/atoms";
import { fileUriForTerminal } from "../../../src/utils/file-links";
import { enabledMagicKeywords } from "../../../src/ui/composer/magic-keywords";
import { printRows } from "../../../src/ui/print-rows";
import "../../../src/ui/styles/messages";
import { UserMessage, type UserMessageModel } from "../../../src/ui/transcript/messages/user-message";
import { useTruecolorTheme } from "../../helpers/tcodingagen30-composer";

const restoreTheme = currentTheme();

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	cfgMagicKeywordsEnabled.set(Settings.instance, true);
});

afterAll(() => {
	setCurrentTheme(restoreTheme);
	resetSettingsForTest();
});

/** The sent bubble's rows at 80 columns, styled; the keywords the settings enable glow. */
function bubbleRaw(model: Omit<UserMessageModel, "richText"> & { text: string }): string {
	const { text, ...options } = model;
	const glowing = {
		richText: legacyTextToRichText(text),
		magicKeywords: () => enabledMagicKeywords(Settings.instance),
		...options,
	};
	return printRows(() => UserMessage({ model: glowing }), 80).join("\n");
}

/** The sent bubble's rows at 80 columns, ANSI stripped. */
function bubbleText(model: Parameters<typeof bubbleRaw>[0]): string {
	return Bun.stripANSI(bubbleRaw(model));
}

describe("user message magic-keyword highlighting", () => {
	it("gradient-paints a magic keyword in the sent message bubble", () => {
		const raw = bubbleRaw({ text: "please orchestrate the rollout" });
		// Visible text is preserved.
		expect(Bun.stripANSI(raw)).toContain("please orchestrate the rollout");
		// The keyword is gradient-painted per character: the word no longer survives
		// as a contiguous run in the styled rows.
		expect(raw).not.toContain("orchestrate");
	});

	it.each(["ship the `orchestrate` helper", "intro\n```\norchestrate\n```"])(
		"does not paint a keyword inside code: %p",
		text => {
			expect(bubbleRaw({ text })).toContain("orchestrate");
		},
	);
});

describe("user message bubble", () => {
	it("renders structured secret atoms without reparsing literal legacy markers", () => {
		const secret = { type: "secret", id: "", ref: "opaque-token" } as const;
		const raw = printRows(
			() => UserMessage({ model: { richText: ["Keep [Image #7] literal and use ", secret] } }),
			80,
		).join("\n");
		expect(Bun.stripANSI(raw)).toContain(`Keep [Image #7] literal and use ${formatAtomChip(secret).label}`);
		expect(raw).not.toContain("opaque-token");
	});

	describe("with a truecolor theme, so chip and prose colors are distinct cells", () => {
		useTruecolorTheme();
		it("links a mid-prompt skill chip without lexing its SKILL.md path", () => {
			const skillPath = "/home/user@host.example/.omp/agent/skills/typescript/SKILL.md";
			const rows = printRows(
				() =>
					UserMessage({
						model: {
							richText: ["see ", { type: "skill", name: "typescript", path: skillPath }, " for example"],
						},
					}),
				80,
				{ hyperlinks: true },
			);
			const raw = rows.join("\n");
			const chip = formatAtomChip({ type: "skill", name: "typescript", path: skillPath });
			expect(Bun.stripANSI(raw)).toContain(`see ${chip.label} for example`);
			const uri = fileUriForTerminal(skillPath, { line: 1 }, terminalIdentity().id)!;
			expect(raw).toContain(`\x1b]8;;${uri}\x07`);
			expect(raw).not.toContain("mailto:");
			const cells = cellGrid(rows).flat();
			const chipCells = cells.filter(cell => cell.link === uri);
			const prose = cells.find(cell => cell.ch === "s" && cell.link === "")!;
			expect(chipCells.length).toBeGreaterThan(0);
			expect(chipCells.every(cell => cell.fg === chipCells[0]!.fg)).toBe(true);
			expect(chipCells[0]!.fg).not.toBe(prose.fg);
			expect(chipCells[0]!.bg).not.toBe(prose.bg);
		});
	});

	it("collapses model tags to the model's visible label", () => {
		const text = bubbleText({ text: 'ask <model agent="m1" name="Claude (Fast)"/> then continue' });
		expect(text).toContain("Claude (Fast) then continue");
		expect(text).not.toContain("<model agent=");
	});

	it("collapses image markers to chips", () => {
		const text = bubbleText({ text: "please inspect [Image #1, 800x600] before continuing" });
		expect(text).toContain(`${formatAtomChip({ type: "image", n: 1 }).label} before continuing`);
		expect(text).not.toContain("[Image #1");
	});

	it("collapses mention URLs to the chips the composer drew, never leaving them raw", () => {
		const symbols = currentTheme().symbols;
		const text = bubbleText({
			text: "review git://branch/feat/auth and git://diff/main then ssh://prod-db/var/log",
		});
		expect(text).toContain(`${symbols.symbol("mention.branch")} feat/auth`);
		expect(text).toContain(`${symbols.symbol("mention.diff")} vs main`);
		expect(text).toContain(`${symbols.symbol("mention.ssh")} prod-db:var/log`);
		expect(text).not.toContain("git://branch/feat/auth");
		expect(text).not.toContain("ssh://prod-db/var/log");
	});

	it("draws chips in the symbol preset's glyphs, the ones the composer drew them with", () => {
		// A Nerd Font session (every Tern session is one) must not fall back to the unicode preset's emoji.
		const nerd = presetSymbols("nerd");
		setCurrentTheme(loadThemeSync("dark", { symbolPreset: "nerd" }));
		try {
			const text = bubbleText({
				text: 'ask <model agent="m1" name="Fast"/> about [Image #1, 800x600] and [Video #2]',
			});
			const image = formatAtomChip({ type: "image", n: 1 }, key => nerd[key as keyof typeof nerd]);
			const video = formatAtomChip({ type: "video", n: 2 }, key => nerd[key as keyof typeof nerd]);
			expect(text).toContain(`${nerd["mention.model"]} Fast about ${image.label} and ${video.label}`);
		} finally {
			setCurrentTheme(restoreTheme);
		}
	});
});

describe("image links on transcript rebuild", () => {
	it("materializes inline image data to a blob path when links are not precomputed", () => {
		const displayPath = path.resolve("/tmp/abc123.png");
		const sessionManager = {
			putBlobSync: () => ({
				hash: "abc123",
				path: path.resolve("/tmp/abc123"),
				displayPath,
				ref: "blob:sha256:abc123",
			}),
		};
		const links = imageLinksForMessage(
			[{ type: "image", data: Buffer.from("image-bytes").toString("base64"), mimeType: "image/png" }],
			sessionManager as unknown as Parameters<typeof imageLinksForMessage>[1],
		);
		expect(links).toEqual([displayPath]);
	});
});

describe("UserMessage OSC 133 prompt zone", () => {
	const OSC_A = "\x1b]133;A\x07";
	const OSC_B = "\x1b]133;B\x07";
	const OSC_C = "\x1b]133;C\x07";
	const OSC_D = "\x1b]133;D;0\x07";
	function paint(model: UserMessageModel, width = 80) {
		return createRoot(dispose => {
			try {
				const [node] = resolveChildren(UserMessage({ model }))();
				if (!node) throw new Error("Expected one user bubble");
				return paintNode(staticEnvironment(currentTheme()), node, width);
			} finally {
				dispose();
			}
		});
	}
	const seed = 0x133;

	it.each([8, 24, 80])("marks one input without changing its presentation at width=%s, seed=307", width => {
		// Conservation and bounds: markers preserve visible rows and exclude padding.
		const texts = [0, 1, width - 2, width - 1, 2 * width + 1].map(length =>
			Array.from({ length }, (_, i) => String.fromCharCode(97 + ((seed + i) % 26))).join(""),
		);
		texts.push(" \n \n ", "first line\nsecond line\nthird line", "中文 café\nnext line", "# Heading\n\nBody");
		for (const text of texts) {
			const detail = `seed=${seed}, width=${width}, text=${JSON.stringify(text)}`;
			const { rows, historyMark } = paint({ richText: [text] }, width);
			const plain = rows.map(row => Bun.stripANSI(row));
			const synthetic = paint({ richText: [text], synthetic: true }, width);
			expect(plain, detail).toEqual(synthetic.rows.map(row => Bun.stripANSI(row)));
			expect(synthetic.historyMark, detail).toBeUndefined();
			const first = plain.findIndex(row => row.trim().length > 0);
			const last = plain.findLastIndex(row => row.trim().length > 0);
			expect(rows.join(""), detail).not.toContain("\x1b]133;");
			if (first < 0) expect(historyMark, detail).toBeUndefined();
			else
				expect(historyMark, detail).toMatchObject({
					row: first,
					endRow: last,
					before: OSC_A,
					inside: OSC_B,
					after: OSC_C + OSC_D,
				});
		}
	});

	it("keeps reactions outside the input boundary, including synthetic bubbles", () => {
		for (const synthetic of [false, true]) {
			const { rows, historyMark } = paint({ richText: ["only line"], synthetic, reaction: "\u{1F44D}" });
			expect(rows[0]).toContain("\u{1F44D}");
			expect(rows[0]).not.toContain("\x1b]133;");
			expect(historyMark?.row).toBe(synthetic ? undefined : 1);
		}
	});

	it("keeps one prompt zone when a command body expands and collapses", () => {
		const model = { richText: ["body line\nmore body"], command: "/tmpl a b" };
		for (const expanded of [true, false]) {
			const { rows, historyMark } = paint({ ...model, expanded });
			const plain = rows.map(row => Bun.stripANSI(row));
			expect(plain[historyMark!.row]?.trim()).toBe(model.command);
			expect(historyMark!.row).toBe(historyMark!.endRow!);
			expect(plain.join("\n")).toContain("/tmpl a b · ");
			expect(plain.join("\n")).toContain("2 lines");
			expect(plain.join("\n").includes("body line")).toBe(expanded);
		}
		const normal = paint({ ...model, collapseCommandCards: false });
		expect(normal.rows.join("\n")).toContain("body line");
		expect(normal.rows.join("\n")).not.toContain(model.command);
	});
});
