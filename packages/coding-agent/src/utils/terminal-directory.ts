import * as os from "node:os";
import type { TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { hasMultiplexerSession } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { wrapTmuxPassthrough } from "@oh-my-pi/pi-tui/driver/mux/tmux";
import { getProjectDir, isTerminalHeadless, logger, onProjectDirChanged } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { cfgTerminalReportCwd } from "../modes/settings";

/** Report the active directory while the interactive terminal owns its output. */
export function startTerminalDirectoryReporting(
	settings: Settings,
	driver: Pick<TerminalDriver, "writeRaw">,
): () => void {
	const report = (cwd: string): void => {
		if (!cfgTerminalReportCwd.get(settings) || isTerminalHeadless() || !process.stdout.isTTY) return;
		try {
			const normalizedPath = process.platform === "win32" ? cwd.replaceAll("\\", "/") : cwd;
			const encodedPath = encodeURI(normalizedPath).replaceAll("#", "%23").replaceAll("?", "%3F");
			const uri = `file://${encodeURIComponent(os.hostname())}${normalizedPath.startsWith("/") ? "" : "/"}${encodedPath}`;
			const sequence = `\x1b]7;${uri}\x1b\\`;
			driver.writeRaw(hasMultiplexerSession("tmux", Bun.env) ? wrapTmuxPassthrough(sequence) : sequence);
		} catch (error) {
			logger.warn("Could not report the working directory to the terminal.", { error: String(error) });
		}
	};

	report(getProjectDir());
	const unsubscribeDirectory = onProjectDirChanged(report);
	const unsubscribeSettings = settings.onEffectiveChange([cfgTerminalReportCwd], () => {
		if (cfgTerminalReportCwd.get(settings)) report(getProjectDir());
	});
	return () => {
		unsubscribeDirectory();
		unsubscribeSettings();
	};
}
