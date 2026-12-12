import { describe, expect, it } from "bun:test";
import {
	decodeStreamedToolArgs,
	streamingStringKeysForTool,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/tool-args-reveal";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { writePresenter } from "../src/ui/tools/write";
import { ToolCall } from "../src/ui/transcript/tool-block";
import { plainToolRows } from "./ui/tools/screens";

describe("streamed write args decode", () => {
	it("shows content grown past the last throttled parse when rebuilt mid-stream", () => {
		// Provider-parsed args lag the raw buffer during a transcript rebuild.
		const staleContent = "line before throttle";
		const seenByProvider = `{"path":"/tmp/foo.ts","content":"${staleContent}`;
		const partialJson = `${seenByProvider}\\nGROWN_TAIL_SENTINEL`;
		const staleProviderArgs = { path: "/tmp/foo.ts", content: staleContent };

		const renderArgs = decodeStreamedToolArgs(partialJson, {
			rawInput: false,
			fullArgs: staleProviderArgs,
			streamingStringKeys: streamingStringKeysForTool("write", false),
		});

		expect(renderArgs).toMatchObject({
			path: staleProviderArgs.path,
			content: `${staleContent}\nGROWN_TAIL_SENTINEL`,
			__partialJson: partialJson,
		});
	});
});

describe("collapsed write preview height is stable", () => {
	/** Rendered row counts for every streaming prefix, plus the finished render. */
	function heights(lines: readonly string[], width: number, viewport = 30) {
		const env = { ...staticEnvironment(loadThemeSync("dark")), viewportRows: () => viewport };
		const call = new ToolCall({ id: "write-1", name: "write", presenter: writePresenter });
		const path = "/tmp/height.md";
		const streaming = lines.map((_, i) => {
			call.updateArgs({ path, content: lines.slice(0, i + 1).join("\n") });
			return plainToolRows(call, env, width).length;
		});
		call.setExecutionStarted();
		call.updateResult({ content: [{ type: "text", text: "wrote" }], details: { resolvedPath: path } }, false);
		const finished = plainToolRows(call, env, width).length;
		return { streaming, finished };
	}

	// A fixed logical-line cap made the box height track *which* lines happened to
	// be in the window: mixing short lines with lines that wrap re-quantized the
	// rendered row count on nearly every tick, so the frame flickered as content
	// scrolled through it (and jumped again on completion).
	it("keeps one height once wrapping content overflows the window", () => {
		const lines = Array.from({ length: 60 }, (_, i) =>
			i % 2 === 0
				? `- short ${i}`
				: `**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/readme-outline.md ${i}`,
		);
		const { streaming, finished } = heights(lines, 80);
		const peak = Math.max(...streaming);
		const settled = streaming.slice(streaming.indexOf(peak));
		expect(settled.every(rowCount => rowCount === peak)).toBe(true);
		expect(finished).toBe(peak);
	});

	// A single logical line taller than the whole budget is admitted by the "at
	// least one line" rule; the tail slicer and the head slicer cut it at
	// different points, so streaming and finished disagreed on height.
	it("bounds a single line taller than the whole window", () => {
		const { streaming, finished } = heights(["x".repeat(4000), "short", "tail"], 80);
		const settled = streaming.slice(1);
		expect(settled.every(rowCount => rowCount === settled[0])).toBe(true);
		expect(finished).toBe(settled[0]);
	});

	// The window is budgeted in on-screen rows, so a shorter viewport must yield a
	// shorter box - and still a constant one.
	it("tracks the viewport row budget", () => {
		const lines = Array.from({ length: 40 }, (_, i) => `- line ${i}`);
		const short = heights(lines, 80, 24);
		const tall = heights(lines, 80, 50);
		expect(Math.max(...short.streaming)).toBeLessThan(Math.max(...tall.streaming));
		expect(short.finished).toBe(Math.max(...short.streaming));
		expect(tall.finished).toBe(Math.max(...tall.streaming));
	});

	// A budget that fits only the file-ending newline once left the tail window
	// empty, and the renderer bailed out - collapsing the frame to its borders.
	it("never collapses to a bare frame when the window fits only the trailing newline", () => {
		const { streaming, finished } = heights([`${"z".repeat(600)}\n`], 40);
		expect(streaming[0]).toBeGreaterThan(3);
		expect(finished).toBe(streaming[0]!);
	});

	it("keeps line numbers and hanging wraps through append, replacement, and expansion", () => {
		const call = new ToolCall({ id: "write-2", name: "write", presenter: writePresenter });
		const env = staticEnvironment(loadThemeSync("dark"));
		for (const prefix of ["old", "new"]) {
			for (const count of [13, 25, 40]) {
				const content = Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\r\n");
				call.updateArgs({ path: "a.txt", content: `${content}\r\n` });
				const rows = plainToolRows(call, env, 50);
				expect(rows.join("\n")).toContain(`${count} ${prefix} ${count}`);
				expect(rows.join("\n")).not.toContain(`${count + 1} `);
			}
		}
		call.updateArgs({ path: "a.txt", content: `first\n${"z".repeat(80)}` });
		const wraps = plainToolRows(call, env, 40).filter(row => row.includes("zz"));
		expect(wraps.length).toBeGreaterThan(1);
		expect(new Set(wraps.map(row => row.indexOf("z"))).size).toBe(1);
		call.updateArgs({ path: "a.txt", content: `first\n${"abc\n".repeat(50)}last` });
		expect(plainToolRows(call, env).join("\n")).not.toContain("first");
		call.setExpanded(true);
		const full = plainToolRows(call, env).join("\n");
		expect(full.indexOf("first")).toBeGreaterThan(-1);
		expect(full.indexOf("last")).toBeGreaterThan(full.indexOf("first"));
	});
});
