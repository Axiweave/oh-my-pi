import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AuthStorage, type RoutingMode, SqliteAuthCredentialStore, type UsageReport } from "@oh-my-pi/pi-ai";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	authSettingsApplied,
	createAuthStorageSettingsSync,
	describeAuthBrokerStartupError,
	loadEffectiveAuthAccountPolicyConfig,
} from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { TempDir } from "@oh-my-pi/pi-utils";

import {
	cfgAuthAccountPolicies,
	cfgAuthBrokerUrl,
	cfgAuthRouting,
	cfgAuthUnpausedProviders,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { saveEnv, type TestBroker, startTestBroker } from "./helpers/t-coding-agen-41";

const PROVIDER = "live-broker-test";
const TOKEN = "live-broker-bearer";
const BROKER_ENV = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
] as const;

const ROUTED_PROVIDER = "live-routing-provider";

/** One 7-day window, `usedFraction` used. */
function weeklyUsage(accountId: string, usedFraction: number): UsageReport {
	const used = usedFraction * 100;
	return {
		provider: ROUTED_PROVIDER,
		fetchedAt: Date.now(),
		metadata: { accountId },
		limits: [
			{
				id: `${ROUTED_PROVIDER}:7d`,
				label: "7 Day",
				scope: { provider: ROUTED_PROVIDER, windowId: "7d", shared: true },
				window: { id: "7d", label: "7 Day", durationMs: 7 * 24 * 60 * 60_000, resetsAt: Date.now() + 60 * 60_000 },
				amount: {
					unit: "percent",
					used,
					limit: 100,
					remaining: 100 - used,
					usedFraction,
					remainingFraction: 1 - usedFraction,
				},
				status: "ok",
			},
		],
	};
}

/**
 * Account A (priority 100) is 95% used, inside the 10% global reserve; B (priority 10) is 10% used.
 * `smart` holds A in reserve and picks B; `order` ignores the global reserve and picks A.
 */
async function openRoutedStorage(dir: string, settings: Settings): Promise<AuthStorage> {
	const usedByAccount: Record<string, number> = { "account-a": 0.95, "account-b": 0.1 };
	const storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "routed.db")), {
		...(await loadEffectiveAuthAccountPolicyConfig({ settings })),
		usageProviderResolver: provider =>
			provider === ROUTED_PROVIDER
				? {
						id: ROUTED_PROVIDER,
						async fetchUsage({ credential }) {
							const accountId = credential.accountId;
							return accountId ? weeklyUsage(accountId, usedByAccount[accountId] ?? 0) : null;
						},
					}
				: undefined,
	});
	await storage.credentials.set(
		ROUTED_PROVIDER,
		["a", "b"].map(suffix => ({
			type: "oauth" as const,
			access: `access-${suffix}`,
			refresh: `refresh-${suffix}`,
			expires: Date.now() + 60 * 60_000,
			accountId: `account-${suffix}`,
		})),
	);
	return storage;
}

describe("auth broker settings take effect live", () => {
	let tempDir: TempDir;
	const brokers: TestBroker[] = [];
	const cleanups: Array<() => void> = [];
	let restoreEnv: () => void;

	async function startBroker(apiKey: string): Promise<TestBroker> {
		const broker = await startTestBroker(tempDir.join(`${apiKey}.db`), TOKEN, store =>
			store.saveApiKey(PROVIDER, apiKey),
		);
		brokers.push(broker);
		return broker;
	}

	/** Opens discovery's auth storage, closed after the test. */
	async function discover(agentDir: string, options: { settings: Settings; retryUnreachableBroker?: boolean }) {
		const storage = await discoverAuthStorage(agentDir, options);
		cleanups.push(() => storage.close());
		return storage;
	}

	async function routedFixture({ defaultRouting = false, disabled = false } = {}) {
		const agentDir = tempDir.join("agent");
		const configPath = path.join(agentDir, "config.yml");
		await Bun.write(
			configPath,
			[
				"auth:",
				"  accountPolicies:",
				`    - { provider: ${ROUTED_PROVIDER}, account: { accountId: account-a }, priority: 100${disabled ? ", disabled: true" : ""} }`,
				`    - { provider: ${ROUTED_PROVIDER}, account: { accountId: account-b }, priority: 10 }`,
				defaultRouting ? "" : `  routing: { ${ROUTED_PROVIDER}: { mode: order } }`,
				"",
			].join("\n"),
		);
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const authStorage = await openRoutedStorage(tempDir.path(), settings);
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(
			() => authStorage.close(),
			() => sync.stop(),
		);
		return { settings, authStorage, sync, configPath };
	}

	beforeEach(() => {
		// A settings instance an earlier file left driving effects would own the pause set.
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-auth-broker-live-");
		restoreEnv = saveEnv(BROKER_ENV);
		for (const key of BROKER_ENV) delete process.env[key];
		// No snapshot cache: every connection must hit its broker.
		process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		vi.restoreAllMocks();
		setUnpausedProviders([]);
		for (const broker of brokers.splice(0)) await broker[Symbol.asyncDispose]();
		restoreEnv();
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		tempDir.removeSync();
	});

	it("resolves credentials from the new broker after auth.broker.url changes", async () => {
		const brokerA = await startBroker("key-from-a");
		const brokerB = await startBroker("key-from-b");
		const agentDir = tempDir.join("agent");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			`auth:\n  broker:\n    url: ${brokerA.url}\n    token: ${TOKEN}\n`,
		);
		const overlay = tempDir.join("operator.yml");
		await Bun.write(overlay, "auth: { broker: { url: 'http://127.0.0.1:1' } }\n");
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir, configFiles: [overlay] });
		const authStorage = await discover(agentDir, { settings });
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(() => sync.stop());
		expect(await authStorage.keys.get(PROVIDER)).toBe("key-from-a");

		cfgAuthBrokerUrl.set(settings, brokerB.url);
		// The coalesced listener delivers the change on the next microtask.
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(PROVIDER)).toBe("key-from-b");
	});

	it("selects with the new routing mode after auth.routing changes", async () => {
		const { settings, authStorage, sync } = await routedFixture({ defaultRouting: true });
		expect(await authStorage.keys.get(ROUTED_PROVIDER, "before-change")).toBe("access-b");

		cfgAuthRouting.set(settings, { [ROUTED_PROVIDER]: { mode: "order" } });
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(ROUTED_PROVIDER, "after-change")).toBe("access-a");
	});

	it("keeps the previous routing when a new routing mode is invalid", async () => {
		const { settings, authStorage, sync } = await routedFixture();
		expect(await authStorage.keys.get(ROUTED_PROVIDER, "before-change")).toBe("access-a");

		expect(() => cfgAuthRouting.set(settings, { [ROUTED_PROVIDER]: { mode: "fastest" as RoutingMode } })).toThrow(
			`auth.routing.${ROUTED_PROVIDER}.mode must be one of smart, order, rotate, weight, usage, pace`,
		);
		await Promise.resolve();
		await sync.settled();

		expect(authStorage.routing.config(ROUTED_PROVIDER).mode).toBe("order");
		expect(await authStorage.keys.get(ROUTED_PROVIDER, "after-change")).toBe("access-a");
	});

	it("rejects a bad live auth.accountPolicies value naming the field, and keeps the previous policies", async () => {
		// Contract (FR-020, SC-007): a bad value is a configuration error naming the
		// setting, like a bad auth.routing value, and the previous policies stay.
		// Seeded: which of 1-3 policies is bad, and which field breaks it (boundary
		// and over-limit values).
		const SEED = Number(process.env.ROUTING_SEED ?? 20_260_511);
		let state = SEED >>> 0;
		const next = (n: number) => {
			state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
			// The low bits of this generator cycle quickly; draw from the high ones.
			return (state >>> 16) % n;
		};
		const breaks: Record<string, [patch: Record<string, unknown>, field: string]> = {
			"weight 0": [{ weight: 0 }, "weight"],
			"weight 1001": [{ weight: 1001 }, "weight"],
			"weight 1.5": [{ weight: 1.5 }, "weight"],
			"capPct 0": [{ capPct: 0 }, "capPct"],
			"capPct 101": [{ capPct: 101 }, "capPct"],
			"window cap 0": [{ windowCapPct: { "7d": 0 } }, "windowCapPct.7d"],
			"window cap 101": [{ windowCapPct: { "7d": 101 } }, "windowCapPct.7d"],
			"priority NaN": [{ priority: Number.NaN }, "priority"],
			"empty account": [{ account: {} }, "account"],
			"short key suffix": [{ account: { keySuffix: "abc" } }, "account.keySuffix"],
			"empty provider": [{ provider: "" }, "provider"],
			"disabled yes": [{ disabled: "yes" }, "disabled"],
		};
		const { settings, authStorage, sync } = await routedFixture();
		const previous = cfgAuthAccountPolicies.get(settings);

		for (let run = 0; run < 24; run++) {
			const names = Object.keys(breaks);
			const name = names[next(names.length)];
			const [patch, field] = breaks[name];
			// Each edit would put account-b first, so a policy that slipped through shows in selection.
			const policies = [
				{ provider: ROUTED_PROVIDER, account: { accountId: "account-b" }, priority: 100 },
				{ provider: ROUTED_PROVIDER, account: { accountId: "account-a" }, priority: 10 },
				{ provider: ROUTED_PROVIDER, account: { email: "c@example.com" } },
			].slice(0, 1 + next(3));
			const bad = next(policies.length);
			policies[bad] = { ...policies[bad], ...patch } as (typeof policies)[number];
			const context = `ROUTING_SEED=${SEED} run=${run} ${name} at [${bad}] of ${policies.length}`;

			expect(() => cfgAuthAccountPolicies.set(settings, policies), context).toThrow(
				`auth.accountPolicies[${bad}].${field}`,
			);
			await Promise.resolve();
			await sync.settled();

			expect(cfgAuthAccountPolicies.get(settings), context).toEqual(previous);
			expect(await authStorage.keys.get(ROUTED_PROVIDER, `after-${run}`), context).toBe("access-a");
		}
	});

	it("stops selecting an account as soon as a live auth.accountPolicies change disables it", async () => {
		const { settings, authStorage, sync } = await routedFixture();
		expect(await authStorage.keys.get(ROUTED_PROVIDER, "before-change")).toBe("access-a");

		cfgAuthAccountPolicies.set(settings, [
			{ provider: ROUTED_PROVIDER, account: { accountId: "account-a" }, priority: 100, disabled: true },
			{ provider: ROUTED_PROVIDER, account: { accountId: "account-b" }, priority: 10 },
		]);
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(ROUTED_PROVIDER, "after-change")).toBe("access-b");
	});

	it("refuses a non-boolean live disabled mark and keeps the account disabled", async () => {
		const { settings, authStorage, sync } = await routedFixture({ disabled: true });
		const previous = cfgAuthAccountPolicies.get(settings);
		expect(await authStorage.keys.get(ROUTED_PROVIDER, "before-change")).toBe("access-b");

		expect(() =>
			cfgAuthAccountPolicies.set(settings, [
				{ ...previous[0]!, disabled: "yes" as unknown as boolean },
				previous[1]!,
			]),
		).toThrow("auth.accountPolicies[0].disabled must be a boolean");
		await Promise.resolve();
		await sync.settled();

		expect(cfgAuthAccountPolicies.get(settings)).toEqual(previous);
		expect(await authStorage.keys.get(ROUTED_PROVIDER, "after-change")).toBe("access-b");
	});

	it("reports a cap on a provider without usage reports on /reload-config, and keeps the previous policies", async () => {
		// Contract (FR-020): the usage check needs the live auth storage, so it runs
		// after the reload; `authSettingsApplied` (awaited by /reload-config) reports it.
		const { settings, authStorage, configPath } = await routedFixture();

		// Swaps the priorities and adds a cap on a provider with no usage reports.
		const refusedMessage = "auth.accountPolicies[2].capPct requires a usage provider for no-usage-provider";
		const policyLines = [
			"auth:",
			"  accountPolicies:",
			`    - { provider: ${ROUTED_PROVIDER}, account: { accountId: account-a }, priority: 10 }`,
			`    - { provider: ${ROUTED_PROVIDER}, account: { accountId: account-b }, priority: 100 }`,
		];
		const routingLine = `  routing: { ${ROUTED_PROVIDER}: { mode: order } }`;
		await Bun.write(
			configPath,
			[
				...policyLines,
				"    - { provider: no-usage-provider, account: { accountId: account-c }, capPct: 50 }",
				routingLine,
				"",
			].join("\n"),
		);
		await settings.reloadFromDisk();

		await expect(authSettingsApplied(settings)).rejects.toThrow(refusedMessage);
		expect(await authStorage.keys.get(ROUTED_PROVIDER, "after-change")).toBe("access-a");
		// Reloading the same bad file changes no setting, and still reports the refusal.
		await settings.reloadFromDisk();
		await expect(authSettingsApplied(settings)).rejects.toThrow(refusedMessage);

		// A good file applies (account-b first now) and clears the report.
		await Bun.write(configPath, [...policyLines, routingLine, ""].join("\n"));
		await settings.reloadFromDisk();
		await expect(authSettingsApplied(settings)).resolves.toBeUndefined();
		expect(await authStorage.keys.get(ROUTED_PROVIDER, "after-fix")).toBe("access-b");
	});

	it("reuses the read-only main config without accepting mutable settings layers", async () => {
		const broker = await startBroker("key-from-global");
		const cwd = tempDir.path();
		const agentDir = tempDir.join("agent");
		const mainConfig = path.join(agentDir, "config.yaml");
		const wrongUrl = "http://127.0.0.1:1";
		await Bun.write(
			mainConfig,
			`"auth.broker.url": ${wrongUrl}\n"auth.broker.token": ${TOKEN}\nauth:\n  broker:\n    url: ${broker.url}\n`,
		);
		await Bun.write(tempDir.join(".omp", "config.yml"), `auth: { broker: { url: '${wrongUrl}' } }\n`);
		const root = await Settings.loadReadOnly({ cwd, agentDir, overrides: { "auth.broker.url": wrongUrl } });
		const settings = root.overlay();
		cfgAuthBrokerUrl.set(root, wrongUrl);
		cfgAuthBrokerUrl.set(settings, wrongUrl);
		// An auth-side re-read would reject the file instead of using the loaded global layer.
		await Bun.write(mainConfig, "auth: [");

		const storage = await discover(agentDir, { settings, retryUnreachableBroker: false });
		expect(await storage.keys.get(PROVIDER)).toBe("key-from-global");
	});

	it.each(["in-memory", "different agent directory"])(
		"reads the target main config when Settings is %s",
		async kind => {
			const broker = await startBroker("key-from-target");
			const target = tempDir.join("target");
			await Bun.write(
				path.join(target, "config.yml"),
				`auth: { broker: { url: '${broker.url}', token: '${TOKEN}' } }\n`,
			);
			const wrongUrl = "http://127.0.0.1:1";
			const cwd = tempDir.path();
			let settings: Settings;
			if (kind === "in-memory") {
				settings = Settings.isolated({ "auth.broker.url": wrongUrl });
			} else {
				const other = tempDir.join("other");
				await Bun.write(
					path.join(other, "config.yml"),
					`auth: { broker: { url: '${wrongUrl}', token: '${TOKEN}' } }\n`,
				);
				settings = await Settings.loadReadOnly({ cwd, agentDir: other });
			}

			const storage = await discover(target, { settings, retryUnreachableBroker: false });
			expect(await storage.keys.get(PROVIDER)).toBe("key-from-target");
		},
	);

	it("reports the actual rejected broker without rereading config or opening a local fallback", async () => {
		const broker = await startBroker("key-not-served");
		const agentDir = tempDir.join("agent");
		const mainConfig = path.join(agentDir, "config.yml");
		await Bun.write(mainConfig, `auth: { broker: { url: '${broker.url}', token: wrong } }\n`);
		const settings = await Settings.loadReadOnly({ cwd: tempDir.path(), agentDir });
		let rejected: unknown;
		try {
			const storage = await discoverAuthStorage(agentDir, { settings, retryUnreachableBroker: false });
			storage.close();
		} catch (error) {
			rejected = error;
		}
		expect(rejected).toBeInstanceOf(AuthBrokerError);
		expect(await Bun.file(path.join(agentDir, "agent.db")).exists()).toBe(false);
		await Bun.write(mainConfig, "auth: [");
		expect(await describeAuthBrokerStartupError(rejected)).toContain(String(broker.url));
	});

	it("loads a paused provider's stored login once auth.unpausedProviders lists it", async () => {
		const paused = "live-paused-test";
		vi.spyOn(compatAuth, "providerDisabledReason").mockImplementation(provider =>
			provider === paused ? "paused for this test" : undefined,
		);
		const agentDir = tempDir.join("agent");
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const authStorage = await discover(agentDir, { settings });
		const sync = createAuthStorageSettingsSync(settings, authStorage);
		cleanups.push(() => sync.stop());
		await authStorage.credentials.set(paused, { type: "api_key", key: "stored-key" });
		expect(await authStorage.keys.get(paused)).toBeUndefined();

		cfgAuthUnpausedProviders.set(settings, [paused]);
		await Promise.resolve();
		await sync.settled();

		expect(await authStorage.keys.get(paused)).toBe("stored-key");
	});

	it.each([
		{ layer: "global config", file: ["agent", "config.yml"], expected: "stored-key" },
		{ layer: "project config (a repository cannot unpause)", file: [".omp", "config.yml"], expected: undefined },
	])("discovery with $layer listing a paused provider", async ({ file, expected }) => {
		const paused = "discovery-paused-test";
		vi.spyOn(compatAuth, "providerDisabledReason").mockImplementation(provider =>
			provider === paused ? "paused for this test" : undefined,
		);
		const agentDir = tempDir.join("agent");
		const seed = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(agentDir, "agent.db")));
		await seed.credentials.set(paused, { type: "api_key", key: "stored-key" });
		seed.close();
		await Bun.write(path.join(tempDir.path(), ...file), `auth:\n  unpausedProviders:\n    - ${paused}\n`);
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		// Both layers are read: only where the list comes from differs.
		expect(cfgAuthUnpausedProviders.get(settings)).toEqual([paused]);

		const authStorage = await discover(agentDir, { settings });

		expect(await authStorage.keys.get(paused)).toBe(expected);
	});
});
