import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

let tempDir: TempDir | null = null;

async function freshStorage(): Promise<HistoryStorage> {
	tempDir = TempDir.createSync("omp-history-search-");
	HistoryStorage.close();
	return HistoryStorage.open(tempDir.join("history.db"));
}

async function seed(storage: HistoryStorage, prompts: string[]): Promise<void> {
	const writes = prompts.map(prompt => storage.add(prompt, "/tmp/test"));
	vi.advanceTimersByTime(100);
	await Promise.all(writes);
}

beforeEach(() => {
	HistoryStorage.close();
	vi.useFakeTimers();
});

afterEach(async () => {
	HistoryStorage.close();
	vi.useRealTimers();
	if (tempDir) {
		await Bun.sleep(0);
		await tempDir.remove().catch(() => {});
		tempDir = null;
	}
});

describe("HistoryStorage.search", () => {
	it("removes deleted prompts from search and permits reinserting them", async () => {
		const storage = await freshStorage();
		await seed(storage, ["commit one", "commit two"]);
		const deleted = storage.search("commit one", 10)[0]!;
		storage.delete(deleted.id);
		expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["commit two"]);
		expect(storage.search("commit", 10).map(entry => entry.prompt)).toEqual(["commit two"]);
		await seed(storage, ["commit one"]);
		expect(storage.search("commit", 10).map(entry => entry.prompt)).toEqual(["commit one", "commit two"]);
	});

	it.each([
		[
			"tokenizes punctuation",
			"git-commit",
			["run git commit --amend now", "noise"],
			["run git commit --amend now"],
			10,
		],
		[
			"matches the parts of a punctuated term together",
			"a/b",
			["see a/b path", "alpha and beta note"],
			["see a/b path"],
			10,
		],
		["rejects separately occurring parts", "git-commit", ["commit to git"], [], 10],
		["matches infix case-insensitively", "MIT", ["Recommit The Patch", "noise"], ["Recommit The Patch"], 10],
		[
			"ANDs every infix token",
			"mit amend",
			["commit and amend", "commit only", "amend only"],
			["commit and amend"],
			10,
		],
		[
			"merges FTS and infix results by recency",
			"commit",
			["commit the changes", "precommit hook fix"],
			["precommit hook fix", "commit the changes"],
			10,
		],
		[
			"limits globally sorted results",
			"commit",
			["commit one", "commit two", "precommit three", "precommit four"],
			["precommit four", "precommit three"],
			2,
		],
		["rejects queries without tokens", "---", ["whatever"], [], 10],
		["matches a short token", "go", ["go run main", "node script"], ["go run main"], 10],
		[
			"ANDs a short token and an infix",
			"go mit",
			["go commit changes", "go run main", "commit changes"],
			["go commit changes"],
			10,
		],
	] as const)("%s", async (_name, query, prompts, matches, limit) => {
		const storage = await freshStorage();
		await seed(storage, [...prompts]);
		expect(storage.search(query, limit).map(row => row.prompt)).toEqual([...matches]);
	});

	describe("project scope", () => {
		it("returns only prompts associated with the normalized current folder", async () => {
			const storage = await freshStorage();
			void storage.add("current folder prompt", "/projects/current/./");
			void storage.add("other folder prompt", "/projects/other");
			void storage.add("prompt without a folder");
			await storage.flush();

			expect(storage.getRecent(10, { cwd: "/projects/current" })).toEqual([
				expect.objectContaining({
					prompt: "current folder prompt",
					cwd: "/projects/current",
				}),
			]);
		});

		it("keeps prefix and token-AND substring matching inside one folder", async () => {
			const storage = await freshStorage();
			void storage.add("commit and amend current", "/projects/current");
			void storage.add("commit only current", "/projects/current");
			void storage.add("commit and amend other", "/projects/other");
			await storage.flush();

			expect(storage.search("com", 10, { cwd: "/projects/current" }).map(entry => entry.prompt)).toEqual([
				"commit only current",
				"commit and amend current",
			]);
			expect(storage.search("mit amend", 10, { cwd: "/projects/current" }).map(entry => entry.prompt)).toEqual([
				"commit and amend current",
			]);
		});

		it("uses location recency and retains shared prompts in every folder", async () => {
			const storage = await freshStorage();
			void storage.add("shared prompt", "/projects/a/./", "a-session");
			void storage.add("other local prompt", "/projects/a", "other-session");
			void storage.add("shared prompt", "/projects/b", "b-session");
			await storage.flush();
			if (!tempDir) throw new Error("temporary history directory is unavailable");
			const db = new Database(tempDir.join("history.db"));
			try {
				const update = db.prepare("UPDATE history_locations SET created_at = ? WHERE prompt = ? AND cwd = ?");
				update.run(30, "shared prompt", "/projects/a");
				update.run(20, "other local prompt", "/projects/a");
				update.run(40, "shared prompt", "/projects/b");
			} finally {
				db.close();
			}

			expect(storage.getRecent(1, { cwd: "/projects/a/../a" })).toEqual([
				expect.objectContaining({
					prompt: "shared prompt",
					created_at: 30,
					cwd: "/projects/a",
					sessionId: "a-session",
				}),
			]);
			expect(storage.getRecent(10, { cwd: "/projects/b" }).map(entry => entry.prompt)).toEqual(["shared prompt"]);

			const globalShared = storage.getRecent(10).filter(entry => entry.prompt === "shared prompt");
			expect(globalShared).toHaveLength(1);
			expect(globalShared[0]).toMatchObject({
				cwd: "/projects/b",
				sessionId: "b-session",
			});
		});

		it("filters the latest session within a project without losing shared prompts", async () => {
			const storage = await freshStorage();
			void storage.add("commit shared patch", "/projects/a", "a-session");
			void storage.add("commit other patch", "/projects/a", "other-session");
			void storage.add("commit shared patch", "/projects/b", "b-session");
			await storage.flush();

			const filter = { cwd: "/projects/a/./", sessionId: "a-session" };
			expect(storage.getRecent(10, filter).map(entry => entry.prompt)).toEqual(["commit shared patch"]);
			expect(storage.search("com", 10, filter).map(entry => entry.prompt)).toEqual(["commit shared patch"]);
			expect(storage.search("mit patch", 10, filter).map(entry => entry.prompt)).toEqual(["commit shared patch"]);
			expect(storage.getRecent(10, { sessionId: "a-session" })).toEqual([]);
			expect(storage.search("mit patch", 10, { sessionId: "b-session" }).map(entry => entry.prompt)).toEqual([
				"commit shared patch",
			]);
			expect(storage.getRecent(10, { cwd: "/projects/b", sessionId: "a-session" })).toEqual([]);
		});
	});
});
