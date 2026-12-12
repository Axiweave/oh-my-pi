/** Escape ambiguous whitespace and controls without changing the selected path. */
export function formatWorktreePathForDisplay(rawPath: string): string {
	return JSON.stringify(rawPath)
		.slice(1, -1)
		.replace(/^ +| +$| {2,}|[^\S ]|[\u007f-\u009f]/gu, run => {
			let escaped = "";
			for (const character of run) {
				escaped += `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
			}
			return escaped;
		});
}
