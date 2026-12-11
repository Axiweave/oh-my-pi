import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

// Regression for a nested createAgentSession() call sharing the same live
// Settings as an already-running parent (mirrors agents-hub.ts's architect
// session, which passes `settings: this.#settings` straight through), and
// for the companion /new-style explicit session switch that must still fall
// back to the configured startup profile.
describe("createAgentSession() with a Settings instance shared by a live parent session", () => {
	let registryDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	const sonnet45 = getBundledModel("anthropic", "claude-sonnet-4-5");
	const sonnet46 = getBundledModel("anthropic", "claude-sonnet-4-6");
	const haiku = getBundledModel("anthropic", "claude-haiku-4-5");
	if (!sonnet45 || !sonnet46 || !haiku) throw new Error("Expected bundled Anthropic models to exist");

	beforeAll(async () => {
		registryDir = path.join(os.tmpdir(), `pi-nested-session-settings-${Snowflake.next()}`);
		fs.mkdirSync(registryDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(registryDir, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(registryDir, "models.yml"));
	});

	afterAll(async () => {
		for (const session of sessions) await session.dispose();
		authStorage.close();
		if (fs.existsSync(registryDir)) removeSyncWithRetries(registryDir);
	});

	function selector(model: { provider: string; id: string }): string {
		return `${model.provider}/${model.id}`;
	}

	async function newSession(
		settings: Settings,
		sessionManager?: SessionManager,
		model: typeof sonnet45 | null = sonnet45,
	) {
		const { session } = await createAgentSession({
			cwd: registryDir,
			agentDir: registryDir,
			modelRegistry,
			sessionManager: sessionManager ?? SessionManager.inMemory(registryDir),
			settings,
			model: model ?? undefined,
			disableExtensionDiscovery: true,
			hasUI: false,
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: ["__none__"],
			customTools: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		sessions.push(session);
		return session;
	}

	it("does not let a nested session reinstalling the startup profile revert the parent's explicit switch", async () => {
		const settings = Settings.isolated({
			modelProfile: "startup",
			modelProfiles: {
				startup: { default: selector(sonnet45), plan: selector(sonnet45) },
				strong: { default: selector(sonnet46), plan: selector(sonnet46) },
			},
		});

		const parent = await newSession(settings);
		expect(parent.activeModelProfile).toBe("startup");
		expect(parent.settings.getModelRole("plan")).toBe(selector(sonnet45));

		await parent.applyModelProfile("strong");
		expect(parent.activeModelProfile).toBe("strong");
		expect(parent.settings.getModelRole("plan")).toBe(selector(sonnet46));

		// Nested creation on the exact same live Settings instance, as
		// agents-hub.ts's architect session does.
		const nested = await newSession(settings);

		expect(parent.activeModelProfile).toBe("strong");
		expect(parent.settings.getModelRole("plan")).toBe(selector(sonnet46));
		expect(settings.getModelRole("plan")).toBe(selector(sonnet46));

		// Must not misreport "startup" either — its role layer is whatever the
		// parent already installed, under a name it never itself applied.
		expect(nested.activeModelProfile).toBeUndefined();
	});

	it("still installs the startup profile for a freshly created Settings instance", async () => {
		const settings = Settings.isolated({
			modelProfile: "fast",
			modelProfiles: { fast: { default: selector(haiku) } },
		});

		const session = await newSession(settings);
		expect(session.activeModelProfile).toBe("fast");
		expect(session.settings.getModelRole("default")).toBe(selector(haiku));
	});

	it("falls back to the configured startup profile when switching to an untagged session, preserving CLI overrides", async () => {
		const settings = Settings.isolated({
			modelProfile: "startup",
			modelProfiles: {
				startup: { default: selector(sonnet45), plan: selector(sonnet45) },
				strong: { default: selector(sonnet46), plan: selector(sonnet46) },
			},
		});
		// Mirrors `--smol`: a CLI override installed before any profile switch.
		settings.overrideModelRoles({ smol: selector(haiku) });

		const sessionManager = SessionManager.create(registryDir, path.join(registryDir, "switch-source"));
		const session = await newSession(settings, sessionManager);
		expect(session.activeModelProfile).toBe("startup");

		await session.applyModelProfile("strong");
		expect(session.activeModelProfile).toBe("strong");
		expect(session.settings.getModelRole("plan")).toBe(selector(sonnet46));

		// An empty, untagged session follows startup settings rather than the outgoing profile.
		const targetManager = SessionManager.create(registryDir, path.join(registryDir, "switch-target"));
		await targetManager.flush();
		const targetFile = targetManager.getSessionFile();
		if (!targetFile) throw new Error("Expected target session file to be created");

		expect(await session.switchSession(targetFile)).toBe(true);

		expect(session.activeModelProfile).toBe("startup");
		expect(session.settings.getModelRole("plan")).toBe(selector(sonnet45));
		expect(session.settings.getModelRole("smol")).toBe(selector(haiku));
	});

	// Invariant: a session launched on a startup profile (config or `--model-profile`) keeps that bundle
	// in every child it spawns or forks, and each CLI role flag still beats the bundle on the role it names.
	describe("a /fork or /spawn child of a session that never switched profiles", () => {
		const profiles = { fast: { default: selector(haiku), plan: selector(haiku), smol: selector(haiku) } };
		const overrides: Array<[string, Record<string, string>]> = [
			["no flag", {}],
			["--model", { default: selector(sonnet45) }],
			["--smol", { smol: selector(sonnet46) }],
			["--model and --smol", { default: selector(sonnet45), smol: selector(sonnet46) }],
		];

		async function startupParentFile(dirName: string): Promise<string> {
			const manager = SessionManager.create(registryDir, path.join(registryDir, dirName));
			await newSession(Settings.isolated({ modelProfile: "fast", modelProfiles: profiles }), manager);
			manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected source session file");
			return file;
		}

		function childSettings(modelProfile: string, flags: Record<string, string>): Settings {
			const settings = Settings.isolated({ modelProfile, modelProfiles: profiles });
			if (Object.keys(flags).length > 0) settings.overrideModelRoles(flags);
			return settings;
		}

		function expectBundleUnderFlags(session: AgentSession, flags: Record<string, string>): void {
			expect(session.activeModelProfile).toBe("fast");
			for (const role of ["default", "plan", "smol"]) {
				expect(session.settings.getModelRole(role)).toBe(flags[role] ?? profiles.fast[role as "default"]);
			}
		}

		for (const [label, flags] of overrides) {
			it(`fork mode keeps the bundle beneath ${label}`, async () => {
				const source = await startupParentFile(`fork-source-${label}`);
				const fork = await SessionManager.forkFrom(source, registryDir, path.join(registryDir, `fork-${label}`));
				expectBundleUnderFlags(await newSession(childSettings("fast", flags), fork), flags);
			});

			it(`fresh mode keeps the bundle beneath ${label}`, async () => {
				expectBundleUnderFlags(await newSession(childSettings("fast", flags)), flags);
			});
		}

		it("restores the bundle from the transcript when the launch passes an empty --model-profile", async () => {
			// A grandchild of a pre-fix child got `--model-profile=`; the transcript alone must carry the bundle.
			const source = await startupParentFile("fork-source-empty-flag");
			const fork = await SessionManager.forkFrom(source, registryDir, path.join(registryDir, "fork-empty-flag"));
			expectBundleUnderFlags(await newSession(childSettings("", {}), fork), {});
		});
	});

	it("resumes a `--model-profile fast --model X` launch on its profile and offers the profile's default", async () => {
		const profiles = { fast: { default: selector(haiku), plan: selector(haiku) } };
		const launch = Settings.isolated({ modelProfile: "fast", modelProfiles: profiles });
		launch.overrideModelRoles({ default: selector(sonnet45) });
		const manager = SessionManager.create(registryDir, path.join(registryDir, "resume-cli-profile"));
		await newSession(launch, manager);
		manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected session file");

		// Plain `omp --resume`: neither flag, and the config names no startup profile.
		const resumed = await newSession(
			Settings.isolated({ modelProfiles: profiles }),
			await SessionManager.open(file, path.join(registryDir, "resume-cli-profile")),
			null,
		);

		expect(resumed.activeModelProfile).toBe("fast");
		expect(resumed.model?.id).toBe(sonnet45.id);
		expect(resumed.settings.getModelRole("plan")).toBe(selector(haiku));
		expect(resumed.takeStaleModelProfile()).toMatchObject({
			profile: "fast",
			role: "default",
			model: { id: haiku.id },
		});
	});
});
