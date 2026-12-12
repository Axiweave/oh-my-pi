import { afterEach, describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { statusSegs } from "../src/ui/status/status-line";
import { disposeStatusLines, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();
afterEach(disposeStatusLines);

describe("status line master mode segment", () => {
	it("tracks toggles and shows Master after any exclusive mode and Prewalk", () => {
		const line = statusLine(statusSession(), bar(["mode"]));
		const text = () => lineText(line).trim();
		const native = () =>
			statusSegs(line.settings(), line.facts())
				.flatMap(seg => seg.spans.map(s => s.t))
				.join("");
		expect(text()).toBe("");
		line.setModes({ master: true });
		const master = `${currentTheme().symbols.icon("agents")} Master`.trim();
		expect(text()).toBe(master);
		expect(native()).toBe("Master");
		line.setModes({ goal: { enabled: true, paused: false } });
		expect(text()).toContain(`Goal ${master}`);
		expect(native()).toBe("Goal Master");
		line.setModes({ goal: undefined, loop: { state: "waiting" } });
		expect(text()).toContain(`Loop: next prompt repeats ${master}`);
		expect(native()).toBe("Loop: next prompt repeats Master");
		line.setSession(statusSession({ getPrewalkState: () => ({}) }));
		expect(native()).toBe("Loop: next prompt repeats Prewalk Master");
		line.setModes({ master: false });
		expect(text()).not.toContain("Master");
		expect(native()).not.toContain("Master");
	});
});
