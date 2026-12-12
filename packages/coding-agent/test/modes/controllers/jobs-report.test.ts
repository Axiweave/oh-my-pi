import { describe, expect, it, vi } from "bun:test";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { reportTextView } from "../../../src/modes/controllers/command-views";
import { printRows } from "../../../src/ui/print-rows";

const WIDTH = 60;

function jobsHarness(running: AsyncJobSnapshotItem[], options: { columns?: number; reportRows?: number } = {}) {
	const columns = options.columns ?? WIDTH;
	const overlays: { close(): void }[] = [];
	let report: (() => JSXNode) | undefined;
	const ctx = {
		shell: {
			native: () => false,
			size: () => ({ columns, rows: 200 }),
			dock: { slot: () => ({ set: (factory: () => JSXNode) => (report = factory) }) },
			dismissDock: () => {
				report = undefined;
			},
			overlays: {
				show: () => {
					const handle = { close: vi.fn() };
					overlays.push(handle);
					return handle;
				},
			},
		},
		keybindings: { keysFor: () => ["escape"] },
		commandReportRows: () => options.reportRows ?? 200,
		toolOutputExpanded: false,
		setToolsExpanded: (expanded: boolean) => {
			ctx.toolOutputExpanded = expanded;
			controller.refreshJobsReport();
		},
		toggleToolOutputExpansion: () => ctx.setToolsExpanded(!ctx.toolOutputExpanded),
		viewSession: {
			getAsyncJobTree: () => ({ running, recent: [], agents: [] }),
			requestJobCaptions: () => {},
		},
	};
	const controller = new CommandController(ctx as unknown as InteractiveModeContext);
	const rows = () => {
		if (!report) throw new Error("Expected the report above the editor");
		return printRows(report, columns)
			.map(line => Bun.stripANSI(line))
			.filter(line => line.startsWith("│"))
			.map(line => line.slice(2, -2).trimEnd());
	};
	return { controller, ctx, rows, overlays, docked: () => !!report };
}

async function renderFullJobs(running: AsyncJobSnapshotItem[]): Promise<string[]> {
	const { controller, rows } = jobsHarness(running);
	await controller.handleJobsCommand({ full: true });
	return rows();
}

describe("CommandController /jobs full", () => {
	it("keeps every line of a multi-line or wrapped command indented under its job row", async () => {
		const longLine = `python /tmp/x.py ${"--flag ".repeat(12)}END`;
		const command = `cat <<'EOF' > /tmp/x.py\nimport sys\nEOF\n${longLine}`;
		const startTime = Date.now();
		const lines = await renderFullJobs([
			{ id: "bash-1", type: "bash", status: "running", label: "cat <<'EOF'...", command, startTime },
			{ id: "bash-2", type: "bash", status: "running", label: "sleep 5", startTime },
		]);

		const first = lines.findIndex(line => line.includes("bash-1"));
		const second = lines.findIndex(line => line.includes("bash-2"));
		const commandLines = lines.slice(first + 1, second);
		// Job rows start the report body; command lines sit two columns deeper.
		expect(lines[first]).toMatch(/^\S/);
		expect(commandLines.length).toBeGreaterThan(4);
		for (const line of commandLines) expect(line).toMatch(/^ {2}\S/);
		expect(commandLines.map(line => line.trim()).join(" ")).toContain("import sys EOF python /tmp/x.py --flag");
		expect(commandLines.at(-1)).toEndWith("END");
		expect(lines[second + 1]).toBe("  sleep 5");
	});
});

describe("CommandController /jobs expand toggle", () => {
	const jobWith = (lines: number): AsyncJobSnapshotItem => {
		const command = lines
			? Array.from({ length: lines }, (_, i) => `step-${i} --opt=${"x".repeat(i % 7)} tail${i}`).join("\n")
			: undefined;
		return {
			id: "bash-1",
			type: "bash",
			status: "completed",
			label: command ? `${command.split("\n")[0]}...` : "sleep 5",
			command,
			startTime: 1_000,
			endTime: 6_000,
		};
	};

	for (const lines of [0, 1, 20]) {
		for (const columns of [40, 60, 120]) {
			it(`shows the whole command and round-trips (lines=${lines}, columns=${columns})`, async () => {
				const job = jobWith(lines);
				const { ctx, controller, rows } = jobsHarness([job], { columns });
				await controller.handleJobsCommand();
				const short = rows();
				ctx.toggleToolOutputExpansion();
				const full = rows();
				expect(full.join("").replace(/\s+/g, "")).toContain((job.command ?? "sleep 5").replace(/\s+/g, ""));
				expect(full.join("\n")).not.toContain("…");
				if (lines > 1) expect(short.join("\n")).not.toContain("tail1");
				ctx.toggleToolOutputExpansion();
				expect(rows()).toEqual(short);
			});
		}
	}

	it("moves a tall report from the dock to full screen and back", async () => {
		const { ctx, controller, overlays, docked } = jobsHarness([jobWith(20)], { reportRows: 12 });
		await controller.handleJobsCommand();
		expect(docked()).toBe(true);
		expect(overlays).toHaveLength(0);
		ctx.toggleToolOutputExpansion();
		expect(docked()).toBe(false);
		expect(overlays).toHaveLength(1);
		expect(controller.jobsReportOpen).toBe(true);
		ctx.toggleToolOutputExpansion();
		expect(docked()).toBe(true);
		expect(overlays[0]!.close).toHaveBeenCalledTimes(1);
	});

	it("leaves another report alone once it replaces the jobs report", async () => {
		const { ctx, controller, rows } = jobsHarness([jobWith(3)]);
		await controller.handleJobsCommand();
		controller.showCommandReport({ title: "Other", body: () => reportTextView("other body") });
		const other = rows();
		expect(controller.jobsReportOpen).toBe(false);
		ctx.toggleToolOutputExpansion();
		expect(rows()).toEqual(other);
	});

	it.each([false, true])("opens expanded when already expanded or when /jobs full is requested (%s)", async full => {
		const { ctx, controller, rows } = jobsHarness([jobWith(3)]);
		ctx.toolOutputExpanded = !full;
		await controller.handleJobsCommand({ full });
		expect(ctx.toolOutputExpanded).toBe(true);
		expect(rows().join("\n")).toContain("tail2");
		ctx.toggleToolOutputExpansion();
		expect(rows().join("\n")).not.toContain("tail2");
	});
});
