import { isBedrockAnthropicRoute, isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import { isBedrockRouteUrl } from "@oh-my-pi/pi-catalog/hosts";
import type { Model } from "../types";
import type { AnthropicMessagesClientLike } from "./anthropic-client";
import { normalizeAnthropicBaseUrl, resolveDirectAnthropicBaseUrl } from "./anthropic-state";

function isCompactionCapableModel(model: Model<"anthropic-messages">): boolean {
	return model.compat.supportsServerCompaction === true && model.remoteCompaction?.enabled !== false;
}

/** Anthropic Messages deployments known to implement on-demand compaction. */
function isSupportedCompactionEndpoint(baseUrl: string | undefined): boolean {
	if (isOfficialAnthropicApiUrl(baseUrl)) return true;
	if (!baseUrl) return false;
	try {
		const { hostname, pathname } = new URL(baseUrl);
		return (
			/^(?:[a-z0-9-]+[-.])?aiplatform\.googleapis\.com$/.test(hostname) ||
			(hostname.endsWith(".services.ai.azure.com") &&
				(pathname === "/" || pathname === "/anthropic" || pathname.startsWith("/anthropic/"))) ||
			/^aws-external-anthropic\.[a-z0-9-]+\.api\.aws$/.test(hostname)
		);
	} catch {
		return false;
	}
}

/** Whether the model's effective first-party route is the official Anthropic API. */
export function resolvesToOfficialAnthropicEndpoint(model: Model<"anthropic-messages">): boolean {
	const baseUrl =
		model.provider === "anthropic" ? resolveDirectAnthropicBaseUrl(model) : normalizeAnthropicBaseUrl(model.baseUrl);
	return isOfficialAnthropicApiUrl(baseUrl);
}

/**
 * Whether a model declares that its configured endpoint serves Anthropic
 * Messages on-demand compaction: `remoteCompaction: { api: "anthropic-messages",
 * enabled: true }`, `api` naming the compaction endpoint's adapter family as it
 * does for the OpenAI lanes. This is the opt-in for a gateway outside the known
 * deployments, and for a custom api that dispatches to Anthropic Messages.
 */
export function declaresAnthropicCompactionEndpoint(model: Model): boolean {
	return model.remoteCompaction?.api === "anthropic-messages" && model.remoteCompaction.enabled === true;
}

/** Whether model policy and the effective deployment support on-demand compaction. */
export function supportsAnthropicCompaction(model: Model<"anthropic-messages">, effectiveBaseUrl?: string): boolean {
	if (!isCompactionCapableModel(model)) return false;
	if (
		model.transport === "pi-native" &&
		model.compat.firstPartyProvider === true &&
		(effectiveBaseUrl === undefined || effectiveBaseUrl === normalizeAnthropicBaseUrl(model.baseUrl))
	) {
		return true;
	}
	const resolvedRoute =
		model.provider === "anthropic" ? resolveDirectAnthropicBaseUrl(model) : normalizeAnthropicBaseUrl(model.baseUrl);
	const route = effectiveBaseUrl ?? resolvedRoute;
	// A bare opt-in applies to the model's resolved route, including ANTHROPIC_BASE_URL.
	const optIn = model.remoteCompaction;
	if (optIn?.enabled === true && optIn.api === undefined && route === resolvedRoute) {
		return true;
	}
	// Bedrock's Anthropic Messages API implements on-demand compaction. The flag is detected
	// from a Bedrock `/anthropic` baseUrl, or set in models.yml for a proxy or a reroute; it
	// applies to the model's own endpoint or a Bedrock `/anthropic` route it reaches.
	if (
		model.compat.bedrockMessagesApi === true &&
		(isBedrockAnthropicRoute(route) || route === normalizeAnthropicBaseUrl(model.baseUrl))
	) {
		return true;
	}
	// An explicit adapter declaration vouches only for the configured endpoint.
	if (declaresAnthropicCompactionEndpoint(model) && route === normalizeAnthropicBaseUrl(model.baseUrl)) {
		return true;
	}
	return (
		isSupportedCompactionEndpoint(route) &&
		(model.compat.firstPartyProvider === true ||
			model.provider === "google-vertex" ||
			model.remoteCompaction?.enabled === true)
	);
}

/**
 * Whether a Bedrock Converse model compacts through a Bedrock Runtime
 * `InvokeModelWithResponseStream` side request. AWS bedrock-runtime origins
 * (public, FIPS, PrivateLink) qualify by default; any other `baseUrl` is a
 * gateway that may implement only Converse, so it needs
 * `remoteCompaction.enabled: true`. `enabled: false` always opts out.
 */
export function supportsBedrockConverseCompaction(model: Model<"bedrock-converse-stream">): boolean {
	if (model.compat.supportsServerCompaction !== true) return false;
	return model.remoteCompaction?.enabled ?? (!model.baseUrl || isBedrockRouteUrl(model.baseUrl, "runtime"));
}

/** Read a caller-owned client's endpoint for request and compaction routing. */
export function injectedClientBaseUrl(client: AnthropicMessagesClientLike): string | undefined {
	const candidate = "baseURL" in client ? client.baseURL : undefined;
	return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

/** Whether a caller-owned Anthropic client targets a compaction-capable endpoint. */
export function supportsAnthropicCompactionOnClient(
	model: Model<"anthropic-messages">,
	client: AnthropicMessagesClientLike,
): boolean {
	const baseUrl = injectedClientBaseUrl(client);
	if (baseUrl !== undefined) return supportsAnthropicCompaction(model, baseUrl);
	return isCompactionCapableModel(model) && model.remoteCompaction?.enabled === true;
}
