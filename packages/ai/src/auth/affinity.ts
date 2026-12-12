import { logger } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { getEnvApiKey } from "../env-api-key";
import type {
	AuthCredential,
	OAuthCredential,
	SessionAccountDisabledEvent,
	SessionRestrictionLease,
	SessionsApi,
} from "./types";
import type { AuthCredentialStore } from "./store";
import type { CredentialPool } from "./pool";
import type { KeyOverrides } from "./cascade";
import type { AccountPolicies } from "./policy";
import { resolveCredentialIdentityKey } from "./sqlite-credential-store";

/** Prefix for persisted session-to-credential affinity. */
export const SESSION_STICKY_CACHE_PREFIX = "session:sticky:";
/** Prefix for the persisted account a strict session stays on. A provider reset keeps these rows. */
const SESSION_STRICT_CACHE_PREFIX = "session:strict:";
/** Persisted sticky rows live this long past their last use. */
const SESSION_STICKY_TTL_SEC = 30 * 24 * 60 * 60;
/**
 * Same-credential re-records rewrite the persisted row at most this often. The
 * in-memory sticky stays exact; only the copy other processes resume from lags.
 */
const SESSION_STICKY_PERSIST_INTERVAL_MS = 60_000;
/**
 * In-memory pins kept per provider. Long-lived gateways mint a session id per
 * conversation; evicted sessions resume from their persisted sticky row.
 */
const SESSION_AFFINITY_MAX_SESSIONS_PER_PROVIDER = 256;

/** What this process last wrote (or read) for one persisted sticky row. */
type PersistedSticky = {
	type: AuthCredential["type"];
	credentialId: number;
	explicit: boolean;
	pinGeneration?: string;
	lastUsedAtMs: number;
};

/** Account fields shared by `OAuthAccountIdentity`, `OAuthAccountSummary`, and `OAuthCredential`. */
interface CredentialPinIdentity {
	accountId?: string;
	email?: string;
	projectId?: string;
	orgId?: string;
}

/**
 * Stable identifier for a provider account within its billing scope. The
 * digest covers the full scope tuple — the same account in two orgs (Anthropic
 * multi-subscription) or projects (Gemini) is two distinct cache domains and
 * must produce two distinct pins. The digest input is a persisted contract
 * (session files' `credential_pin` entries); changing it orphans every recorded pin.
 *
 * Hashing avoids embedding raw emails/uuids in session files, but an unsalted
 * digest of a guessable email is still linkable — treat exported sessions
 * accordingly.
 *
 * Returns `undefined` when the identity carries no account key at all.
 */
export function credentialPinHash(provider: string, identity: CredentialPinIdentity): string | undefined {
	if (!identity.accountId && !identity.email) return undefined;
	const key = [
		provider,
		identity.accountId ?? "",
		identity.email ?? "",
		identity.orgId ?? "",
		identity.projectId ?? "",
	].join("\0");
	return new Bun.CryptoHasher("sha256").update(key).digest("hex");
}

/** A session's pinned credential (resolved index + durable row id). */
export type SessionCredential = {
	type: AuthCredential["type"];
	index: number;
	credentialId?: number;
	lastUsedAtMs?: number;
	/** Set only by the public user-facing pin API; automatic warm affinity leaves it absent. */
	explicit?: true;
	/** Identifies one explicit pin: a new pin mints it, re-recording the pinned credential keeps it. */
	readonly pinGeneration?: string;
	/** Set while only key checks have used this pin: the first request counts as a new selection. */
	unserved?: true;
};

/** The account a strict session stays on. No tokens. */
export type StrictAccount = {
	credentialId: number;
	/** The account's identity key (see `sessions.restrict`), so it matches when it signs in again. */
	identityKey?: string;
	label: string;
	/** The provider's credential ids when the account was found gone. */
	goneFrom?: string;
	/** {@link credentialPinHash} of the account, for a hold restored from a session file. */
	pinHash?: string;
	/** When the row expires: with the session pin's row. Set by `holdStrict`. */
	expiresAtSec?: number;
};

/** One installed restriction: the allowed OAuth identity keys and the lease that lifts it. */
type SessionRestriction = { readonly allowed: ReadonlySet<string>; readonly lease: SessionRestrictionLease };

/**
 * Provider → session id → installed restriction. Owned by `AuthStorage` so
 * restrictions outlive store replacement, which rebuilds every store-bound
 * module (pins included) around the same identities.
 */
export type SessionRestrictions = Map<string, Map<string, SessionRestriction>>;

/** Listeners of {@link SessionsApi.onAccountDisabled}. Owned by `AuthStorage`, so they outlive store replacement. */
export type AccountDisabledListeners = Set<(event: SessionAccountDisabledEvent) => void>;

/** Session → credential affinity (pins), persisted in the store cache. */
export class SessionAffinity implements SessionsApi {
	/** Tracks the last used credential per provider for a session (used for rate-limit switching). */
	#sessionLastCredential: Map<string, LRUCache<string, SessionCredential>> = new Map();
	/** Persisted sticky rows per provider, keyed by session id, so unchanged re-records skip the write. */
	#persistedSticky: Map<string, LRUCache<string, PersistedSticky>> = new Map();
	/** The account each strict session stays on, kept when its pin is dropped; `null` once read and absent. */
	#strictAccounts: Map<string, LRUCache<string, StrictAccount | null>> = new Map();
	#store: AuthCredentialStore;
	#pool: CredentialPool;
	#overrides: KeyOverrides;
	#restrictions: SessionRestrictions;
	#accountDisabledListeners: AccountDisabledListeners;
	#policies: AccountPolicies;

	constructor(
		store: AuthCredentialStore,
		pool: CredentialPool,
		overrides: KeyOverrides,
		restrictions: SessionRestrictions,
		accountDisabledListeners: AccountDisabledListeners,
		policies: AccountPolicies,
	) {
		this.#store = store;
		this.#pool = pool;
		this.#overrides = overrides;
		this.#restrictions = restrictions;
		this.#accountDisabledListeners = accountDisabledListeners;
		this.#policies = policies;
	}

	onAccountDisabled(listener: (event: SessionAccountDisabledEvent) => void): () => void {
		this.#accountDisabledListeners.add(listener);
		return () => {
			this.#accountDisabledListeners.delete(listener);
		};
	}

	/**
	 * Tell {@link onAccountDisabled} listeners that a session left its disabled explicit pin.
	 * A listener error is logged and never fails selection.
	 */
	emitAccountDisabled(event: SessionAccountDisabledEvent): void {
		for (const listener of this.#accountDisabledListeners) {
			try {
				listener(event);
			} catch (err) {
				logger.debug("Session account-disabled listener failed", { err });
			}
		}
	}

	restrict(provider: string, sessionId: string, identityKeys: readonly string[]): SessionRestrictionLease {
		if (!provider || !sessionId) throw new Error("sessions.restrict requires a provider and a session id");
		const lease = Symbol("sessions.restrict");
		const allowed = new Set(identityKeys);
		const sessions = this.#restrictions.get(provider) ?? new Map<string, SessionRestriction>();
		sessions.set(sessionId, { allowed, lease });
		this.#restrictions.set(provider, sessions);
		// A strict session does not fail for an account outside its pool.
		const held = this.strictAccount(provider, sessionId);
		if (held && !this.#holdInPool(provider, sessionId, held)) this.holdStrict(provider, sessionId, undefined);
		return lease;
	}

	/**
	 * Whether a strict hold's account is in `sessionId`'s pool (always, for an unrestricted
	 * session). A hold restored from a session file knows its account only by `pinHash`, so it is
	 * in the pool only while an allowed row has that hash; one whose account is gone is not.
	 */
	#holdInPool(provider: string, sessionId: string, held: StrictAccount): boolean {
		const allowed = this.#restrictions.get(provider)?.get(sessionId)?.allowed;
		if (allowed === undefined) return true;
		if (held.identityKey !== undefined) return allowed.has(held.identityKey);
		return (
			held.pinHash !== undefined &&
			this.#pool
				.credentials(provider)
				.some(
					credential =>
						credential.type === "oauth" &&
						this.allows(provider, sessionId, credential) &&
						credentialPinHash(provider, credential) === held.pinHash,
				)
		);
	}

	unrestrict(provider: string, sessionId: string, lease: SessionRestrictionLease): void {
		const sessions = this.#restrictions.get(provider);
		if (sessions?.get(sessionId)?.lease !== lease) return;
		sessions.delete(sessionId);
		if (sessions.size === 0) this.#restrictions.delete(provider);
	}

	/** True when {@link restrict} limits `sessionId` for `provider`. */
	isRestricted(provider: string, sessionId: string | undefined): boolean {
		return sessionId !== undefined && this.#restrictions.get(provider)?.has(sessionId) === true;
	}

	/**
	 * True when `credential` may serve `sessionId`: always for an unrestricted
	 * session, otherwise only an OAuth credential whose identity key is allowed.
	 */
	allows(provider: string, sessionId: string | undefined, credential: AuthCredential): boolean {
		const allowed = sessionId === undefined ? undefined : this.#restrictions.get(provider)?.get(sessionId)?.allowed;
		if (allowed === undefined) return true;
		if (credential.type !== "oauth") return false;
		const identityKey = resolveCredentialIdentityKey(provider, credential);
		return identityKey !== null && allowed.has(identityKey);
	}

	/** Whether the stored row at `index` may serve `sessionId` (see {@link allows}). */
	#permits(provider: string, sessionId: string, index: number): boolean {
		if (!this.isRestricted(provider, sessionId)) return true;
		const credential = this.#pool.credentials(provider)[index];
		return credential !== undefined && this.allows(provider, sessionId, credential);
	}

	permits(provider: string, sessionId: string, credentialId: number): boolean {
		if (!this.isRestricted(provider, sessionId)) return true;
		const entry = this.#pool.entries(provider).find(candidate => candidate.id === credentialId);
		return entry !== undefined && this.allows(provider, sessionId, entry.credential);
	}

	/** Bounded per-provider session map, created on first use. */
	static #sessionsFor<V>(maps: Map<string, LRUCache<string, V>>, provider: string): LRUCache<string, V> {
		let sessions = maps.get(provider);
		if (!sessions) {
			sessions = new LRUCache<string, V>({ max: SESSION_AFFINITY_MAX_SESSIONS_PER_PROVIDER });
			maps.set(provider, sessions);
		}
		return sessions;
	}

	/** Drop every pin for a provider, both in memory and in the persisted cache. */
	clearProvider(provider: string): void {
		this.#sessionLastCredential.delete(provider);
		this.#persistedSticky.delete(provider);
		const prefix = `${SESSION_STICKY_CACHE_PREFIX}${provider}:`;
		try {
			this.#store.deleteCachePrefix?.(prefix);
		} catch (err) {
			logger.debug("Failed to clear provider session sticky credentials from persistent store cache", { err });
		}
	}

	/** Drop only this in-memory session pin after OAuth selection falls through. */
	forget(provider: string, sessionId: string): void {
		this.#sessionLastCredential.get(provider)?.delete(sessionId);
	}

	/** The account a strict session stays on, from memory or its persisted row. */
	strictAccount(provider: string, sessionId: string): StrictAccount | undefined {
		const sessions = SessionAffinity.#sessionsFor(this.#strictAccounts, provider);
		const known = sessions.get(sessionId);
		if (known !== undefined) return known ?? undefined;
		let held: StrictAccount | null = null;
		try {
			const raw = this.#store.getCache(`${SESSION_STRICT_CACHE_PREFIX}${provider}:${sessionId}`);
			if (raw) held = JSON.parse(raw) as StrictAccount;
		} catch (err) {
			logger.debug("Failed to read strict session account from persistent store cache", { err });
		}
		sessions.set(sessionId, held);
		return held ?? undefined;
	}

	/**
	 * Keep the account a strict session stays on, or drop it with `undefined`. The row expires
	 * with the session's pin row, or keeps its own expiry once that pin is gone.
	 */
	holdStrict(provider: string, sessionId: string, account: StrictAccount | undefined): void {
		const pin = this.#persistedSticky.get(provider)?.get(sessionId);
		const held = account && {
			...account,
			expiresAtSec: pin
				? Math.floor(pin.lastUsedAtMs / 1000) + SESSION_STICKY_TTL_SEC
				: (account.expiresAtSec ?? Math.floor(Date.now() / 1000) + SESSION_STICKY_TTL_SEC),
		};
		SessionAffinity.#sessionsFor(this.#strictAccounts, provider).set(sessionId, held ?? null);
		try {
			this.#store.setCache(
				`${SESSION_STRICT_CACHE_PREFIX}${provider}:${sessionId}`,
				held ? JSON.stringify(held) : "",
				held?.expiresAtSec ?? 0,
			);
		} catch (err) {
			logger.debug("Failed to write strict session account to persistent store cache", { err });
		}
	}

	holdGone(provider: string, sessionId: string, pin: { hash: string; lastUsedAt: number }): void {
		const expiresAtSec = Math.floor(pin.lastUsedAt / 1000) + SESSION_STICKY_TTL_SEC;
		if (expiresAtSec <= Date.now() / 1000) return;
		// A pooled session does not fail for an account it cannot name, as in `restrict`. A broker
		// account pool is not skipped: its client cannot tell a hidden account from a removed one,
		// so it fails closed.
		if (this.isRestricted(provider, sessionId) || this.strictAccount(provider, sessionId)) return;
		this.holdStrict(provider, sessionId, {
			// No stored row has this id: the account comes back by `pinHash`, and any other change
			// in the provider's accounts ends the hold.
			credentialId: -1,
			pinHash: pin.hash,
			label: "the account this session used",
			goneFrom: this.credentialIds(provider),
			expiresAtSec,
		});
	}

	/** The provider's stored credential ids, sorted: a strict hold ends when they change. */
	credentialIds(provider: string): string {
		return this.#pool
			.entries(provider)
			.map(entry => entry.id)
			.sort((left, right) => left - right)
			.join();
	}

	/** Drop every strict session's account for a provider whose stays mode is no longer `strict`. */
	dropStrict(provider: string): void {
		this.#strictAccounts.delete(provider);
		try {
			this.#store.deleteCachePrefix?.(`${SESSION_STRICT_CACHE_PREFIX}${provider}:`);
		} catch (err) {
			logger.debug("Failed to clear strict session accounts from persistent store cache", { err });
		}
	}

	/**
	 * At startup, drop the persisted strict accounts of every provider not in `strictProviders`,
	 * including one whose `auth.routing` entry is gone, so no setting has to name it.
	 */
	dropStrictExcept(strictProviders: readonly string[]): void {
		try {
			for (const key of this.#store.cacheKeys?.(SESSION_STRICT_CACHE_PREFIX) ?? []) {
				const kept = strictProviders.some(provider => key.startsWith(`${SESSION_STRICT_CACHE_PREFIX}${provider}:`));
				if (!kept) this.#store.setCache(key, "", 0);
			}
		} catch (err) {
			logger.debug("Failed to clear strict session accounts from persistent store cache", { err });
		}
	}

	/**
	 * Records which credential was used for a session (for rate-limit switching).
	 * `lastUsedAtMs` backdates the sticky (session-file pin restores on resume);
	 * it defaults to now for live selections. Automatic re-recording of the same
	 * durable row preserves an explicit user pin. `served: false` (a key check)
	 * marks a new pin unserved; a check that re-records the same row keeps its mark.
	 *
	 * The in-memory sticky is always exact. The persisted row is rewritten only
	 * when the credential, its type, or explicitness changes, or when the stored
	 * last-use drifts by {@link SESSION_STICKY_PERSIST_INTERVAL_MS} — per-request
	 * rewrites were pure database churn.
	 */
	record(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
		index: number,
		lastUsedAtMs?: number,
		explicit = false,
		served = true,
	): void {
		if (!sessionId || !this.#permits(provider, sessionId, index)) return;
		const nowMs = lastUsedAtMs ?? Date.now();
		const credentialId = this.#pool.entries(provider)[index]?.id;
		const sessionMap = SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider);
		const previous = sessionMap.get(sessionId);
		const sameCredential =
			previous?.type === type &&
			(credentialId !== undefined ? previous.credentialId === credentialId : previous.index === index);
		const isExplicit = explicit || (sameCredential && previous?.explicit === true);
		const unserved = !served && (!sameCredential || previous?.unserved === true);
		const pinGeneration = explicit ? crypto.randomUUID() : isExplicit ? previous?.pinGeneration : undefined;
		const sessionCredential: SessionCredential = {
			type,
			index,
			credentialId,
			lastUsedAtMs: nowMs,
			...(isExplicit ? { explicit: true as const } : {}),
			...(unserved ? { unserved: true as const } : {}),
			...(pinGeneration === undefined ? {} : { pinGeneration }),
		};
		sessionMap.set(sessionId, sessionCredential);

		if (credentialId === undefined) return;
		const cacheKey = `${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
		const expiresAtSec = Math.floor(nowMs / 1000) + SESSION_STICKY_TTL_SEC;
		const persistedSessions = SessionAffinity.#sessionsFor(this.#persistedSticky, provider);
		const persisted = persistedSessions.get(sessionId);
		if (
			persisted &&
			persisted.type === type &&
			persisted.credentialId === credentialId &&
			persisted.explicit === isExplicit &&
			persisted.pinGeneration === pinGeneration &&
			Math.abs(nowMs - persisted.lastUsedAtMs) < SESSION_STICKY_PERSIST_INTERVAL_MS
		) {
			return;
		}
		try {
			this.#store.setCache(cacheKey, JSON.stringify(sessionCredential), expiresAtSec);
			persistedSessions.set(sessionId, {
				type,
				credentialId,
				explicit: isExplicit,
				pinGeneration,
				lastUsedAtMs: nowMs,
			});
			// A strict session's account is rewritten with its pin, so both rows expire together.
			const held = this.strictAccount(provider, sessionId);
			if (held) this.holdStrict(provider, sessionId, held);
		} catch (err) {
			persistedSessions.delete(sessionId);
			logger.debug("Failed to write session sticky credential to persistent store cache", { err });
		}
	}

	/**
	 * Records the credential an automatic selection chose, unless an explicit
	 * pin was installed after the selection read `basis` (the session's
	 * {@link get} result when it began). Selection awaits usage reports and
	 * refreshes, so a `/session pin` can land mid-flight; that pin wins.
	 */
	recordSelection(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
		index: number,
		basis: SessionCredential | undefined,
		served = true,
	): void {
		if (!sessionId) return;
		const current = this.get(provider, sessionId);
		const pinnedSince =
			current?.explicit === true && (basis?.explicit !== true || current.pinGeneration !== basis.pinGeneration);
		if (!pinnedSince) this.record(provider, sessionId, type, index, undefined, false, served);
	}

	/**
	 * Retrieves the last credential used by a session. A restricted session
	 * never sees a pin outside its allowlist — inherited, restored, or recorded
	 * before the restriction — so it re-ranks inside the allowlist instead.
	 */
	get(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		if (!sessionId) return undefined;
		const credential = this.#lookup(provider, sessionId);
		return credential && this.#permits(provider, sessionId, credential.index) ? credential : undefined;
	}

	/**
	 * The session's pin as its active account: like {@link get}, but an OAuth pin on an account
	 * that `auth.accountPolicies` disables counts as none, because the next request moves it.
	 * Only a `stays: strict` session on an automatic pin stays there (and fails), so it keeps it.
	 */
	activePin(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		const pin = this.get(provider, sessionId);
		if (pin?.type !== "oauth") return pin;
		const credential = this.#pool.credentials(provider)[pin.index];
		if (!credential || !this.#policies.isDisabled(provider, credential)) return pin;
		const held = this.#policies.routingFor(provider).stays === "strict" && pin.explicit !== true;
		return held ? pin : undefined;
	}

	/**
	 * `SessionsApi.sticky`: read-only display/attribution view of {@link get} —
	 * the stored credential row that most recently served the session,
	 * including API-key rows (which have no OAuth identity to attribute by).
	 *
	 * Returns `undefined` when an override would be served instead of stored
	 * rows: `KeyCascade` resolves runtime (`--api-key`) and config keys ahead
	 * of the pool, and an env key can take over once stored rows go unusable —
	 * its branch only forgets the in-memory pin, so a persisted row survives
	 * and must not be reported as the session's auth source.
	 */
	sticky(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		const pin = this.get(provider, sessionId);
		if (!pin) return undefined;
		const restricted = this.isRestricted(provider, sessionId);
		if (this.#overrides.suppressesOAuth(provider, restricted)) return undefined;
		if (!restricted && getEnvApiKey(provider)) return undefined;
		return pin;
	}

	#lookup(provider: string, sessionId: string): SessionCredential | undefined {
		const live = this.#sessionLastCredential.get(provider)?.get(sessionId);
		if (live) {
			// Another process can add or drop rows mid-session and the pool is an
			// index-ordered snapshot, so re-resolve the pin through its durable row
			// id: a compacted array must not point the session at a different
			// account, and a deleted account must not hand its slot to a sibling.
			if (live.credentialId === undefined) return live;
			const stored = this.#pool.entries(provider);
			const actualIndex = stored.findIndex(entry => entry.id === live.credentialId);
			if (actualIndex === -1 || stored[actualIndex]?.credential.type !== live.type) {
				this.#sessionLastCredential.get(provider)?.delete(sessionId);
				return undefined;
			}
			live.index = actualIndex;
			return live;
		}
		try {
			const cacheKey = `${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
			const raw = this.#store.getCache(cacheKey);
			if (raw) {
				const val = JSON.parse(raw) as SessionCredential;

				if (val.credentialId !== undefined) {
					const stored = this.#pool.entries(provider);
					const actualIndex = stored.findIndex(entry => entry.id === val.credentialId);
					if (actualIndex === -1 || stored[actualIndex]?.credential.type !== val.type) {
						this.#persistedSticky.get(provider)?.delete(sessionId);
						this.#store.setCache(cacheKey, "", 0);
						return undefined;
					}
					val.index = actualIndex;
				} else {
					// Fallback: drop unsafe index-only cache rows to prevent wrong-account routing
					this.#persistedSticky.get(provider)?.delete(sessionId);
					this.#store.setCache(cacheKey, "", 0);
					return undefined;
				}

				const sessionVal: SessionCredential = {
					type: val.type,
					index: val.index,
					credentialId: val.credentialId,
					lastUsedAtMs: val.lastUsedAtMs,
					...(val.explicit === true ? { explicit: true } : {}),
					...(val.pinGeneration === undefined ? {} : { pinGeneration: val.pinGeneration }),
				};
				if (typeof val.lastUsedAtMs === "number") {
					SessionAffinity.#sessionsFor(this.#persistedSticky, provider).set(sessionId, {
						type: val.type,
						credentialId: val.credentialId,
						explicit: val.explicit === true,
						pinGeneration: val.pinGeneration,
						lastUsedAtMs: val.lastUsedAtMs,
					});
				}
				SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider).set(sessionId, sessionVal);
				return sessionVal;
			}
		} catch (err) {
			logger.debug("Failed to read session sticky credential from persistent store cache", { err });
		}
		return undefined;
	}

	/** Clears the last credential used by a session for a provider. */
	clear(provider: string, sessionId: string | undefined): void {
		if (!sessionId) return;
		const sessionMap = this.#sessionLastCredential.get(provider);
		if (sessionMap) {
			sessionMap.delete(sessionId);
			if (sessionMap.size === 0) {
				this.#sessionLastCredential.delete(provider);
			}
		}
		const cacheKey = `${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
		this.#persistedSticky.get(provider)?.delete(sessionId);
		try {
			this.#store.setCache(cacheKey, "", 0);
		} catch (err) {
			logger.debug("Failed to clear session sticky credential from persistent store cache", { err });
		}
	}

	activeOAuth(provider: string, sessionId?: string): OAuthCredential | undefined {
		const allCredentials = this.#pool.credentials(provider);
		const oauthCredentials = allCredentials.filter(
			(c): c is OAuthCredential => c.type === "oauth" && this.allows(provider, sessionId, c),
		);
		if (oauthCredentials.length === 0) return undefined;

		// Runtime / config overrides bypass OAuth account_uuid attribution — the
		// caller is authenticating with an explicit key, not the broker's OAuth.
		// A restricted session skips a runtime key, and a config key fails it
		// closed (see `KeyCascade.get`).
		const restricted = this.isRestricted(provider, sessionId);
		if (this.#overrides.suppressesOAuth(provider, restricted)) return undefined;

		// Prefer the session-sticky credential when available.
		const sessionPref = this.activePin(provider, sessionId);
		// If the session has been routed to a stored API key, do not inject OAuth account_uuid.
		if (sessionPref !== undefined && sessionPref.type !== "oauth") return undefined;

		// When no session-sticky credential is recorded yet (first call before any getApiKey,
		// or all stored credentials are unavailable), the request falls through to the env-key
		// path in getApiKey(), which is not OAuth-authenticated, so account_uuid injection
		// would misattribute traffic. Only apply this guard when sessionPref is absent; a
		// recorded OAuth sticky (sessionPref.type === "oauth") must NOT be blocked even if an
		// env key also happens to exist.
		if (!restricted && !sessionPref && getEnvApiKey(provider)) return undefined;
		// Resolve the sticky index against the full credential list — the index is
		// recorded against the unfiltered provider array (by record /
		// CredentialSelector.tryOAuth), not the OAuth-only subset, so dereferencing it into the
		// filtered array would be off-by-N when any non-OAuth credential precedes the
		// OAuth ones (e.g. [api_key, oauth_A, oauth_B] stored order).
		const stickyCredential = sessionPref?.type === "oauth" ? allCredentials[sessionPref.index] : undefined;
		if (stickyCredential?.type === "oauth") return stickyCredential;
		// A disabled account never serves, so the unpinned fallback must not name it.
		return oauthCredentials.find(credential => !this.#policies.isDisabled(provider, credential));
	}

	/**
	 * Pin one stored OAuth account as this session's preferred credential.
	 *
	 * The durable credential id keeps the pin stable across credential refreshes,
	 * storage reordering, and process restarts. By default this is an explicit
	 * user pin: ranking and account reserve never evict it; hard unavailability
	 * and auth retry may still route around it.
	 *
	 * `options.restoredAtMs` instead restores an automatic affinity recorded by a
	 * persisted session, backdated to its last use, so it keeps the provider's
	 * warm-window semantics: a resume inside the prompt-cache TTL reuses the
	 * account, a stale resume re-ranks.
	 */
	pin(provider: string, sessionId: string, credentialId: number, options?: { restoredAtMs?: number }): boolean {
		if (!sessionId || this.#overrides.suppressesOAuth(provider, this.isRestricted(provider, sessionId))) {
			return false;
		}
		const stored = this.#pool.entries(provider);
		const index = stored.findIndex(entry => entry.id === credentialId);
		const target = stored[index];
		if (target?.credential.type !== "oauth" || !this.allows(provider, sessionId, target.credential)) return false;
		const restoredAtMs = options?.restoredAtMs;
		this.record(provider, sessionId, "oauth", index, restoredAtMs, restoredAtMs === undefined);
		return true;
	}

	/**
	 * Copy stored credential affinities from one live session to another.
	 *
	 * The target receives its own sticky entries, so request resolution, usage
	 * blocking, credential rotation, metadata, and persisted pins all continue
	 * through the target session id without retaining a live dependency on the
	 * source session. `include` limits the copy to the providers it accepts,
	 * given whether the source's affinity is an explicit user pin. The account a
	 * strict source stays on goes too (as an automatic affinity), so the target
	 * fails the same way once that account is gone; a restricted target gets it
	 * only while that account is in its pool (see `#holdInPool`).
	 */
	inherit(
		sourceSessionId: string,
		targetSessionId: string,
		include?: (provider: string, explicit: boolean) => boolean,
	): number {
		if (!sourceSessionId || !targetSessionId || sourceSessionId === targetSessionId) return 0;
		let inherited = 0;
		// A provider whose last account is gone may only have strict accounts left.
		for (const provider of new Set([...this.#pool.providers(), ...this.#strictAccounts.keys()])) {
			const held = this.strictAccount(provider, sourceSessionId);
			if (held && this.#holdInPool(provider, targetSessionId, held) && (!include || include(provider, false))) {
				this.holdStrict(provider, targetSessionId, held);
			}
			const credential = this.get(provider, sourceSessionId);
			if (!credential || !this.#permits(provider, targetSessionId, credential.index)) continue;
			if (include && !include(provider, credential.explicit === true)) continue;
			this.record(
				provider,
				targetSessionId,
				credential.type,
				credential.index,
				credential.lastUsedAtMs,
				credential.explicit === true,
			);
			inherited += 1;
		}
		return inherited;
	}

	/**
	 * Release a session's sticky credential so its next `KeyCascade.get` call
	 * re-runs native pool ranking. This never blocks or penalizes the released
	 * account; usage-aware routing uses it when another sibling has more
	 * headroom, before considering a model/provider fallback.
	 */
	release(provider: string, sessionId: string): boolean {
		if (!this.get(provider, sessionId)) return false;
		this.clear(provider, sessionId);
		return true;
	}
}
