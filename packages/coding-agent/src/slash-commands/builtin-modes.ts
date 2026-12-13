import { clearSubmittedText, runWithDetachedDraft } from "./helpers/draft";
import { feedback } from "../modes/view-model/chrome/status-notice";
import { stripDraftPrefix } from "../modes/view-model/prompt/queue-input";
import * as path from "node:path";
import { cyberRefusalMessage, cyberStateLine } from "../config/cyber-mode";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import {
	formatModelString,
	getModelMatchPreferences,
	parsePrewalkKeepModel,
	type ResolveCliModelResult,
	resolveCliModel,
	splitCliModelSpeed,
} from "../config/model-resolver";
import {
	MODEL_SPEED_TIERS,
	type ModelSpeed,
	modelSpeedError,
	realizesServiceTierSetting,
} from "../config/service-tier";
import type { Settings } from "../config/settings";
import {
	applyModelPreset,
	deleteModelPreset,
	findActiveModelPreset,
	formatModelPresetSwitch,
	getModelPresetNames,
	isCleanModelPresetSwitch,
	isValidModelPresetName,
	type ModelPresetSession,
	modelPresetSaveOutcome,
	saveModelPreset,
} from "../config/model-presets";
import { describeLoopCondition } from "../modes/loop-condition";
import { describeLoopInterval, describeLoopLimitRuntime } from "../modes/loop-limit";
import type { InteractiveModeContext } from "../modes/types";
import ratchetKickoffPrompt from "../prompts/ratchet-kickoff.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { authSettingsApplied } from "../session/auth-broker-config";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { modelMentionSelector } from "../session/model-mention-syntax";
import type { SamplingParameter } from "../session/session-entries";
import { CLI_THINKING_LEVELS } from "../thinking/cli-levels";
import { getConfiguredThinkingLevelMetadata } from "../thinking/levels";
import { noThinkingMessage, resolveThinkingArgument } from "./helpers/effort";
import { parseSubcommand, usage } from "./helpers/parse";
import { handleSecurityCommand } from "./helpers/security";
import { inlineChoice, replyHandlers, subcommands, thenClear, toggleTarget } from "./helpers/spec-handlers";
import { buildArgumentCompletions, buildEffortArgumentCompletions } from "./builtin-completions";
import type { SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";
import { cfgComputerEnabled, cfgRatchetEnabled } from "../tools/settings";
import { COMPUTER_PRELUDE, switchPrelude } from "../eval/mentionable-preludes";
import { cfgPrewalkArmNotice, cfgPrewalkFrom, cfgPrewalkInto, cfgSkillful } from "../session/settings";
import { formatSlowModeResetClock } from "../session/anthropic-slow-mode";
import { cfgExtendedContext } from "../session/context-settings";
import { cfgGoalEnabled } from "../goals/settings";
import { cfgPlanEnabled } from "../plan-mode/settings";
import { cfgCyberMode, cfgModelProfile, cfgReviewUsesPlan } from "../config/model-settings";
import { cfgSpeckitAutoDefaultOnStartup } from "../modes/settings";
import { formatKeyHint } from "../ui/keys/hints";

/**
 * Resolve a `/model` / `/switch` / `/prewalk` selector the way `omp bench` and
 * `--model` do: exact `provider/id`, fuzzy ids (`opus`), role aliases (`@smol`,
 * `smol`), and `:level` thinking suffixes. A leading `^` (the composer's model
 * mention completion) is accepted. Unqualified selectors prefer the session's
 * `--models` scope, else the authenticated set, before the full catalog.
 */
function resolveSessionModelSelector(
	selector: string,
	session: AgentSession,
	settings: Settings,
): ResolveCliModelResult {
	const scoped = session.scopedModels.map(entry => entry.model);
	return resolveCliModel({
		cliModel: modelMentionSelector(selector),
		modelRegistry: session.modelRegistry,
		availableModels: scoped.length > 0 ? scoped : undefined,
		settings,
		preferences: getModelMatchPreferences(settings),
	});
}

/** A `/model` or `/switch` selection: the resolved model plus its `:<speed>` suffix, if any. */
type ModelSwitch = ResolveCliModelResult & { speed?: ModelSpeed };

/** Resolve a `/model` / `/switch` selector, splitting a `:<speed>` suffix off it as `--model` does (`opus:high:fast`). */
function resolveModelSwitch(selector: string, session: AgentSession, settings: Settings): ModelSwitch {
	const { base, speed } = splitCliModelSpeed(modelMentionSelector(selector), session.modelRegistry.getAll());
	return { ...resolveSessionModelSelector(base, session, settings), speed };
}

/** TUI `/model <selector>` and `/switch <selector>`: a session-only switch, like a pick in either picker. */
async function switchModelTui(selector: string, ctx: InteractiveModeContext): Promise<void> {
	const { model, thinkingLevel, speed, warning } = resolveModelSwitch(selector, ctx.session, ctx.settings);
	if (!model) {
		ctx.showError(`Unknown model: ${selector}`);
		return;
	}
	const speedError = speed && modelSpeedError(model, speed);
	if (speedError) {
		ctx.showError(speedError);
		return;
	}
	if (warning) ctx.showStatus(warning);
	await ctx.switchSessionModel(model, thinkingLevel, speed);
}

type ResolvedModel = { model: Model<Api>; thinkingLevel: ResolveCliModelResult["thinkingLevel"] };

/** Resolve a `/prewalk` selector to a model with configured auth, or the reason it cannot be used. */
function resolveAuthedModel(selector: string, runtime: SlashCommandRuntime): ResolvedModel | string {
	const { model, thinkingLevel, error } = resolveSessionModelSelector(selector, runtime.session, runtime.settings);
	if (error || !model) return error ?? `Model "${selector}" not found`;
	if (!runtime.session.modelRegistry.hasConfiguredAuth(model)) return `No API key for ${model.provider}/${model.id}`;
	return { model, thinkingLevel };
}

async function outputCurrentModel(runtime: SlashCommandRuntime): Promise<void> {
	const model = runtime.session.model;
	await runtime.output(model ? `Current model: ${model.provider}/${model.id}` : "No model is currently selected.");
}

/** Apply a model change, report it, and notify the host; failures are reported as `<failure>: <error>`. */
async function changeModel(
	runtime: SlashCommandRuntime,
	failure: string,
	apply: () => Promise<string>,
): Promise<SlashCommandResult> {
	try {
		await runtime.output(await apply());
		await runtime.notifyTitleChanged?.();
		await runtime.notifyConfigChanged?.();
	} catch (err) {
		return usage(`${failure}: ${errorMessage(err)}`, runtime);
	}
}

function modelAutocompleteDescription(runtime: TuiSlashCommandRuntime): string {
	const model = runtime.ctx.viewSession.model;
	return model ? `Model: ${model.provider}/${model.id}` : "Model: none selected";
}

/** TUI handler for a mode command that takes its whole draft as the mode's prompt. */
function draftModeHandler(
	run: (
		ctx: InteractiveModeContext,
		prompt: string | undefined,
		input: TuiSlashCommandRuntime["input"],
		text: string,
	) => Promise<boolean>,
): SlashCommandSpec["handleTui"] {
	return (command, runtime) =>
		runWithDetachedDraft(command, runtime, () => {
			const input = runtime.input;
			const richText = stripDraftPrefix(input?.richText, command.text.length - command.args.length);
			return run(runtime.ctx, command.args || undefined, input && { ...input, richText }, command.text);
		});
}

/** Whether the session runs on the Ultrafast tier (`ultra`) or on Fast without Ultrafast, as `/fast` and `/ultrafast` report it. */
function speedTierEnabled(
	session: { isUltrafastModeEnabled(): boolean; isFastModeEnabled(): boolean },
	ultra: boolean,
): boolean {
	return ultra ? session.isUltrafastModeEnabled() : !session.isUltrafastModeEnabled() && session.isFastModeEnabled();
}

const completeToggle = buildArgumentCompletions(subcommands({ on: "Enable this mode", off: "Disable this mode" }));

/** Fast and Ultrafast toggle their own tier; the legacy `/fast ultra` always enables Ultrafast. */
function speedToggle(name: "fast" | "ultrafast", description: string): SlashCommandSpec {
	const label = name === "ultrafast" ? "Ultrafast" : "Fast";
	return {
		name,
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: name === "ultrafast" ? "rocket" : "fast",
		description,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const session = runtime.ctx.viewSession;
			if (session.model && !realizesServiceTierSetting(MODEL_SPEED_TIERS[name], session.model)) {
				return `${label}: unavailable for ${session.model.id}`;
			}
			if (!isLocalAgentSession(session)) return description;
			return `${label}: ${speedTierEnabled(session, name === "ultrafast") ? "on" : "off"}`;
		},
		...replyHandlers(
			`Usage: /${name} [on|off]\nCheck status with /session info.`,
			(args, session) => {
				const arg = args.toLowerCase();
				const legacyUltra = name === "fast" && arg === "ultra";
				const ultra = name === "ultrafast" || legacyUltra;
				const tier = legacyUltra ? "Ultrafast" : label;
				const ultrafastEnabled = session.isUltrafastModeEnabled();
				const enabled = speedTierEnabled(session, ultra);
				const enable = toggleTarget(legacyUltra ? "on" : arg, enabled);
				if (enable === undefined) return undefined;
				const applied = ultra
					? (!enable && !ultrafastEnabled) || session.setUltrafastMode(enable)
					: session.setFastMode(enable);
				const model = session.model;
				if (!applied) {
					let error = `${tier} is unavailable for ${model?.id ?? "the current model"}.`;
					if (ultra && model && realizesServiceTierSetting("priority", model)) {
						error += session.isFastModeActive() ? " Fast is already on." : " Use /fast on.";
					}
					return { error };
				}
				if (ultra && enable && model && session.effectiveServiceTier(model) === "priority") {
					return { result: `Ultrafast is unavailable on ${model.id}; fell back to Fast.` };
				}
				return `${tier} mode ${enable ? "enabled" : "disabled"}.`;
			},
			feedback.state,
		),
	};
}

/**
 * `/slow [on|off]` for the active model: the `flex` service tier on
 * OpenAI/Google, subscription low priority (`providers.anthropic.slowMode`
 * `auto`/`off`) on Anthropic. Bare invocation toggles.
 */
function runSlowCommand(args: string, session: AgentSession): string | undefined {
	const enable = toggleTarget(args.toLowerCase(), session.isSlowModeEnabled());
	if (enable === undefined) return undefined;
	const anthropic = session.model?.provider === "anthropic";
	if (!session.setSlowMode(enable)) {
		return "The current model has no slow mode: /slow uses the flex tier on OpenAI/Google models and low priority on Anthropic subscriptions.";
	}
	if (!session.isSlowModeEnabled()) {
		return anthropic
			? "Slow mode off: at your Claude usage limit, requests may get a short wrap-up allowance, then wait for the limit to reset."
			: "Slow mode off.";
	}
	if (!anthropic) return "Slow mode on: requests use the flex tier (lower cost, higher latency).";
	const resetsAtSec = session.getAnthropicSlowModeLane()?.activeResetsAtSec();
	return resetsAtSec !== undefined
		? `Slow mode on: continuing at low priority until your limit resets at ${formatSlowModeResetClock(resetsAtSec)}. Your weekly limit still applies, and responses may pause while waiting for spare capacity.`
		: "Slow mode on: when your Claude subscription hits its session limit and Anthropic offers low priority, requests switch to it after any wrap-up allowance.";
}

type ModelProfileScope = "global" | "project";

/** Resolves the /model-profile argument tokens against configured bundles. */
function resolveModelProfileArg(
	settings: Settings,
	args: string,
):
	| { kind: "none-configured" }
	| { kind: "status"; names: string[] }
	| { kind: "usage" }
	| { kind: "unknown"; name: string; names: string[] }
	| { kind: "apply"; name: string; names: string[]; scope?: ModelProfileScope } {
	const names = Object.keys(settings.getModelProfiles());
	if (names.length === 0) return { kind: "none-configured" };
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { kind: "status", names };
	if (tokens.length > 2) return { kind: "usage" };
	const [name, scope] = tokens;
	if (scope !== undefined && scope !== "global" && scope !== "project") return { kind: "usage" };
	if (!names.includes(name)) return { kind: "unknown", name, names };
	return { kind: "apply", name, names, scope };
}

/** Persists the startup modelProfile field to the requested config scope. */
function persistModelProfile(settings: Settings, name: string, scope: ModelProfileScope): string {
	if (scope === "global") {
		cfgModelProfile.set(settings, name);
		return "saved as startup profile (global config)";
	}
	settings.setProjectValue(cfgModelProfile, name);
	return "saved as startup profile (.omp/config.yml)";
}

/**
 * Resolves a `/cyber` argument to the switch it names, or `undefined` for a form
 * the command does not take (contracts/slash-command.md).
 *
 * A scope persists the startup field, and only enabling has a persisted form, so
 * `off global` and `status project` are usage errors rather than silent no-ops.
 */
function resolveCyberArg(
	args: string,
):
	| { kind: "toggle" }
	| { kind: "status" }
	| { kind: "set"; enabled: boolean; scope?: "global" | "project" }
	| undefined {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { kind: "toggle" };
	if (tokens.length > 2) return undefined;
	const [verb, scope] = tokens;
	if (scope !== undefined && scope !== "global" && scope !== "project") return undefined;
	if (verb === "on") return scope ? { kind: "set", enabled: true, scope } : { kind: "set", enabled: true };
	if (verb === "off") return scope === undefined ? { kind: "set", enabled: false } : undefined;
	if (verb === "status") return scope === undefined ? { kind: "status" } : undefined;
	return undefined;
}

/** Persists `cyberMode: true` to the named scope, returning the feedback line. */
function persistCyberMode(settings: Settings, scope: "global" | "project"): string {
	if (scope === "global") {
		cfgCyberMode.set(settings, true);
		return "saved as the startup default (global config)";
	}
	settings.setProjectValue(cfgCyberMode, true);
	return "saved as the startup default (.omp/config.yml)";
}

type SpeckitAutoModeValue = "off" | "full" | "tasks";
const SPECKIT_AUTO_MODE_USAGE = "Usage: /speckit-auto-mode [off|full|tasks] [global|project]";

/** Resolves a `/speckit-auto-mode` argument; `undefined` for a form the command does not take. */
function resolveSpeckitAutoModeArg(
	args: string,
): { kind: "cycle" } | { kind: "set"; value: SpeckitAutoModeValue; scope?: "global" | "project" } | undefined {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { kind: "cycle" };
	if (tokens.length > 2) return undefined;
	const [value, scope] = tokens;
	if (value !== "off" && value !== "full" && value !== "tasks") return undefined;
	if (scope === undefined) return { kind: "set", value };
	if (scope !== "global" && scope !== "project") return undefined;
	return { kind: "set", value, scope };
}

/** Persists `speckitAuto.defaultOnStartup` to the named scope, returning the feedback line. */
function persistSpeckitAutoDefault(
	settings: Settings,
	value: SpeckitAutoModeValue,
	scope: "global" | "project",
): string {
	if (scope === "global") {
		cfgSpeckitAutoDefaultOnStartup.set(settings, value);
		return "saved as the startup default (global config)";
	}
	settings.setProjectValue(cfgSpeckitAutoDefaultOnStartup, value);
	return "saved as the startup default (.omp/config.yml)";
}

/**
 * The state `/cyber status` reports without changing anything: the session's
 * effective state, which is what every enforcement path reads.
 */
function cyberState(session: AgentSession): { enabled: boolean; models: readonly string[] } {
	return {
		enabled: session.cyberMode,
		models: [...(session.settings.getCyberAllowlist()?.keys ?? [])],
	};
}

type ReviewPlanArg =
	| { kind: "toggle" }
	| { kind: "status" }
	| { kind: "set"; enabled: boolean; scope?: "global" | "project" };

/** Parses `/review-plan` arguments; `undefined` means the usage line. */
function resolveReviewPlanArg(args: string): ReviewPlanArg | undefined {
	const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { kind: "toggle" };
	if (tokens.length > 2) return undefined;
	const [verb, scope] = tokens;
	if (verb === "status") return scope === undefined ? { kind: "status" } : undefined;
	if (verb !== "on" && verb !== "off") return undefined;
	if (scope !== undefined && scope !== "global" && scope !== "project") return undefined;
	return { kind: "set", enabled: verb === "on", scope };
}

/** Saves `reviewUsesPlan` to the named scope, returning the feedback line. */
function persistReviewPlan(settings: Settings, scope: "global" | "project", enabled: boolean): string {
	if (scope === "global") {
		cfgReviewUsesPlan.set(settings, enabled);
		return "Saved to global config";
	}
	settings.setProjectValue(cfgReviewUsesPlan, enabled);
	return "Saved to project config";
}

/** The `/review-plan` state line: the switch, and which role's model reviews use now. */
function reviewPlanStateLine(session: AgentSession): string {
	const reviewer = session.settings.getModelRole("reviewer") ?? "the agent's own model";
	if (!session.reviewPlan)
		return `Review plan mode off: reviews use the reviewer model ${reviewer}, not the plan model`;
	if (!session.reviewPlanActive) {
		return `Review plan mode on, but no plan model resolves. Reviews keep the reviewer model ${reviewer}.`;
	}
	return `Review plan mode on: reviews use the plan model ${session.settings.getModelRole("plan")}, not the reviewer model`;
}

/** Applies a parsed `/review-plan` argument and returns the operator feedback. */
function applyReviewPlanCommand(session: AgentSession, settings: Settings, resolved: ReviewPlanArg): string {
	if (resolved.kind === "status") return reviewPlanStateLine(session);
	const enabled = resolved.kind === "toggle" ? !session.reviewPlan : resolved.enabled;
	session.setReviewPlan(enabled);
	const line = reviewPlanStateLine(session);
	if (resolved.kind !== "set" || !resolved.scope) return line;
	const saved = persistReviewPlan(settings, resolved.scope, enabled);
	return `${line.endsWith(".") ? line : `${line}.`} ${saved}.`;
}

/** Tools the ratchet loop needs: the eval kernel hosts `ratchet()`, `task` runs its analyzer. */
const RATCHET_REQUIRED_TOOLS = ["eval", "task"] as const;

/**
 * Arm `/ratchet`: enable the ratchet prelude for this session (override, never persisted) and
 * render the kickoff prompt carrying the user's request as data.
 */
function prepareRatchet(session: AgentSession, request: string): { kickoff: string } | { error: string } {
	const tools = session.getEnabledToolNames();
	const missing = RATCHET_REQUIRED_TOOLS.filter(tool => !tools.includes(tool));
	if (missing.length > 0) return { error: `/ratchet needs the ${missing.join(" and ")} tool active.` };
	const previous = cfgRatchetEnabled.get(session.settings);
	if (!previous) cfgRatchetEnabled.override(session.settings, true);
	if (!session.getEvalPreludes().some(definition => definition.name === "ratchet")) {
		if (!previous) cfgRatchetEnabled.override(session.settings, previous);
		return { error: "The ratchet eval prelude is unavailable in this session." };
	}
	return { kickoff: prompt.render(ratchetKickoffPrompt, { request: request.trim() || undefined, tools }).trim() };
}

function shortDetail(value: string, limit = 48): string {
	const singleLine = value.replace(/\s+/g, " ").trim();
	return singleLine.length <= limit ? singleLine : `${singleLine.slice(0, limit - 1)}…`;
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const SAMPLING_PARAMETERS = [
	{
		name: "temperature",
		key: "temperature",
		description: "a finite non-negative number",
		accepts: value => Number.isFinite(value) && value >= 0,
	},
	{ name: "top_p", key: "topP", description: "a number from 0 to 1", accepts: value => value >= 0 && value <= 1 },
	{
		name: "top_k",
		key: "topK",
		description: "a non-negative integer",
		accepts: value => Number.isSafeInteger(value) && value >= 0,
	},
] satisfies ReadonlyArray<{
	name: string;
	key: SamplingParameter;
	description: string;
	accepts: (value: number) => boolean;
}>;

export const BUILTIN_MODE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "security",
		icon: "shield",
		description: "Plan, run, inspect, import, and compare OMP-native security scans",
		allowArgs: true,
		acpInputHint: "<plan|scan|status|cancel|scans|show|import|export|validate|compare|disposition>",
		subcommands: subcommands({
			plan: "Create an immutable security scan plan",
			scan: "Start a planned or newly planned native scan",
			status: "Show native scan operation status",
			cancel: "Cancel a running native scan",
			scans: "List stored project security scans",
			show: "Render a scan or security:// resource",
			import: "Import SARIF or a Codex Security bundle",
			export: "Export a canonical bundle, SARIF, or report",
			validate: "Validate one finding with OMP-native tools",
			compare: "Compare finding lineage across two scans",
			disposition: "Set a finding disposition with rationale",
		}),
		handle: handleSecurityCommand,
	},
	{
		name: "settings",
		inline: true,
		icon: "settings",
		description: "Open settings menu",
		handleTui: thenClear(ctx => ctx.showSettingsSelector()),
	},
	{
		name: "reload-config",
		icon: "restart",
		description: "Reload config.yml, project settings, and --config overlays from disk",
		handle: async (_command, runtime) => {
			try {
				await runtime.settings.reloadFromDisk();
				await authSettingsApplied(runtime.settings);
				await runtime.output("Config reloaded.");
			} catch (error) {
				await runtime.output(`Config reload failed: ${errorMessage(error)}`);
			}
		},
		handleTui: async (_command, runtime) => {
			try {
				await runtime.ctx.settings.reloadFromDisk();
				await authSettingsApplied(runtime.ctx.settings);
				runtime.ctx.showStatus("Config reloaded.");
			} catch (error) {
				runtime.ctx.showError(`Config reload failed: ${errorMessage(error)}`);
			}
			clearSubmittedText(runtime);
		},
	},
	{
		name: "setup",
		aliases: ["providers"],
		icon: "gear",
		description: "Open provider setup",
		allowArgs: true,
		subcommands: subcommands({
			providers: "Configure sign-in and web search providers",
		}),
		handleTui: thenClear(async (ctx, command) => {
			const args = command.args.trim().toLowerCase();
			if (args === "" || args === "providers") await ctx.showProviderSetup();
			else ctx.showWarning(`Usage: /${command.name} [providers]`);
		}),
	},
	{
		name: "debate",
		icon: "plan",
		description: "Toggle plan mode with independent review",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgPlanEnabled.get(runtime.ctx.settings)) return "Debate: disabled in settings";
			if (runtime.ctx.speckitAutoEnabled) return "Debate: blocked by speckit-auto mode";
			if (runtime.ctx.masterModeEnabled) return "Debate: blocked by master mode";
			if (runtime.ctx.preciseModeEnabled) return "Debate: blocked by precise mode";
			if (runtime.ctx.planModeEnabled) {
				const workflow = runtime.ctx.session.getPlanModeState()?.workflow;
				const planFile = runtime.ctx.planModePlanFilePath;
				return workflow === "debate"
					? `Debate: on${planFile ? ` (${path.basename(planFile)})` : ""}`
					: "Debate: blocked by active plan mode";
			}
			if (runtime.ctx.goalModeEnabled) return "Debate: blocked by goal mode";
			return "Debate: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handlePlanModeCommand(prompt, input, "debate")),
	},
	{
		name: "plan",
		icon: "plan",
		description: "Toggle plan mode (agent plans before executing)",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgPlanEnabled.get(runtime.ctx.settings)) return "Plan: disabled in settings";
			if (runtime.ctx.speckitAutoEnabled) return "Plan: blocked by speckit-auto mode";
			if (runtime.ctx.masterModeEnabled) return "Plan: blocked by master mode";
			if (runtime.ctx.planModeEnabled) {
				const planFile = runtime.ctx.planModePlanFilePath;
				return `Plan: on${planFile ? ` (${path.basename(planFile)})` : ""}`;
			}
			if (runtime.ctx.vibeModeEnabled) return "Plan: blocked by vibe mode";
			if (runtime.ctx.preciseModeEnabled) return "Plan: blocked by precise mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Plan: blocked by goal mode";
			return "Plan: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handlePlanModeCommand(prompt, input, "parallel")),
	},
	{
		name: "plan-review",
		icon: "plan",
		description: "Re-open the plan review for the latest plan (plan mode only)",
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.planModeEnabled ? "Plan review: available" : "Plan review: plan mode inactive",
		handleTui: thenClear(ctx => ctx.openPlanReview()),
	},
	{
		name: "vibe",
		icon: "wave",
		description: "Toggle vibe mode (direct persistent fast/good worker sessions; read-only toolset)",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.vibeModeEnabled) return "Vibe: on";
			if (runtime.ctx.masterModeEnabled) return "Vibe: blocked by master mode";
			if (runtime.ctx.speckitAutoEnabled) return "Vibe: blocked by speckit-auto mode";
			if (runtime.ctx.planModeEnabled) return "Vibe: blocked by plan mode";
			if (runtime.ctx.preciseModeEnabled) return "Vibe: blocked by precise mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Vibe: blocked by goal mode";
			return "Vibe: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handleVibeModeCommand(prompt, input)),
	},
	{
		name: "master",
		icon: "wave",
		description: "Toggle master mode (the main agent delegates work and never waits on it)",
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.masterModeEnabled) return "Master: on";
			if (runtime.ctx.planModeEnabled || runtime.ctx.planModePaused) return "Master: blocked by plan mode";
			if (runtime.ctx.vibeModeEnabled) return "Master: blocked by vibe mode";
			if (runtime.ctx.preciseModeEnabled) return "Master: blocked by precise mode";
			return "Master: off";
		},
		handleTui: async (_command, runtime) => {
			await runtime.ctx.handleMasterModeCommand();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "precise",
		icon: "precise",
		description: "Toggle precise mode (auto-continues when Jev detects cut corners)",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.preciseModeEnabled) return "Precise: on";
			if (runtime.ctx.masterModeEnabled) return "Precise: blocked by master mode";
			if (runtime.ctx.speckitAutoEnabled) return "Precise: blocked by speckit-auto mode";
			if (runtime.ctx.planModeEnabled || runtime.ctx.planModePaused) return "Precise: blocked by plan mode";
			if (runtime.ctx.session.hasPendingImplReview) return "Precise: blocked by implementation review";
			if (runtime.ctx.vibeModeEnabled) return "Precise: blocked by vibe mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Precise: blocked by goal mode";
			return "Precise: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handlePreciseModeCommand(prompt, input)),
	},
	{
		name: "goal",
		icon: "goal",
		description: "Toggle goal mode (persistent autonomous objective for this session)",
		subcommands: subcommands({
			set: ["Set or replace the goal", "<objective>"],
			edit: ["Edit the goal objective, keeping usage and budget", "[objective]"],
			show: "Show current goal details",
			pause: "Pause the current goal",
			resume: "Resume a paused goal",
			drop: "Drop the current goal",
			budget: ["Adjust the token budget", "<N|off>"],
		}),
		inlineHint: "[objective]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgGoalEnabled.get(runtime.ctx.settings)) return "Goal: disabled in settings";
			if (runtime.ctx.speckitAutoEnabled) return "Goal: blocked by speckit-auto mode";
			if (runtime.ctx.planModeEnabled) return "Goal: blocked by plan mode";
			if (runtime.ctx.vibeModeEnabled) return "Goal: blocked by vibe mode";
			if (runtime.ctx.preciseModeEnabled) return "Goal: blocked by precise mode";
			const state = runtime.ctx.session.getGoalModeState();
			return state ? `Goal: ${state.goal.status} (${shortDetail(state.goal.objective)})` : "Goal: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handleGoalModeCommand(prompt, input)),
	},
	{
		name: "guided-goal",
		icon: "compass",
		description: "Have the agent interview you in chat, then set up goal mode",
		inlineHint: "[rough objective]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.speckitAutoEnabled ? "Guided goal: blocked by speckit-auto mode" : undefined,
		handleTui: draftModeHandler((ctx, prompt, input, text) => ctx.handleGuidedGoalCommand(prompt, input, text)),
	},
	{
		name: "guided-loop",
		icon: "loop",
		description: "Have the agent interview you in chat, then set up loop mode",
		inlineHint: "[rough idea]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.speckitAutoEnabled ? "Guided loop: blocked by speckit-auto mode" : undefined,
		handleTui: draftModeHandler((ctx, prompt, input, text) => ctx.handleGuidedLoopCommand(prompt, input, text)),
	},
	{
		name: "loop",
		icon: "loop",
		get description() {
			return `Toggle loop mode. While enabled, the next prompt you send becomes the loop prompt and re-submits after every yield. Later prompts run once and keep the loop prompt. Bound it with a count/duration, run it on a fixed schedule with \`every <duration>\` (it runs again that long after each run starts), or gate it with \`--until '<cmd>'\` / \`--while '<cmd>'\` — the command's exit status decides whether the next iteration runs. /loop with arguments replaces a running loop or resumes a paused one. ${formatKeyHint("escape")} pauses the loop; a bare /loop disables it. Changing the session disables it.`;
		},
		inlineHint: "[count|duration] [every [+]<duration>] [--while|--until '<cmd>'] [prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.speckitAutoEnabled) return "Loop: blocked by speckit-auto mode";
			if (!runtime.ctx.loopModeEnabled) return "Loop: off";
			if (runtime.ctx.loopModePaused) return "Loop: paused";
			const bounds = [
				runtime.ctx.loopLimit ? describeLoopLimitRuntime(runtime.ctx.loopLimit) : undefined,
				runtime.ctx.loopIntervalMs !== undefined ? describeLoopInterval(runtime.ctx.loopIntervalMs) : undefined,
				runtime.ctx.loopCondition ? describeLoopCondition(runtime.ctx.loopCondition) : undefined,
			].filter((part): part is string => part !== undefined);
			if (bounds.length > 0) return `Loop: on (${bounds.join(", ")})`;
			if (runtime.ctx.loopPrompt) return "Loop: on (repeating prompt)";
			return "Loop: on (waiting for next prompt)";
		},
		handleTui: async (command, runtime) => {
			const prompt = await runtime.ctx.handleLoopCommand(command.args);
			clearSubmittedText(runtime);
			// Surface any inline prompt so the dispatcher returns it and the normal
			// submit flow runs the first loop iteration (recording it as the loop prompt).
			if (prompt) return { prompt };
		},
	},
	{
		name: "speckit-auto-mode",
		icon: "loop",
		description: "Cycle speckit-auto mode, or set it and save it as the startup default",
		inlineHint: "[off|full|tasks] [global|project]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => runtime.ctx.getSpeckitAutoDescription(),
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const resolved = resolveSpeckitAutoModeArg(command.args);
			if (!resolved) {
				runtime.ctx.showStatus(SPECKIT_AUTO_MODE_USAGE);
				return;
			}
			if (resolved.kind === "cycle") {
				runtime.ctx.toggleSpeckitAutoMode();
				return;
			}
			// A refused turn-on already warned; it saves nothing.
			if (!runtime.ctx.setSpeckitAutoMode(resolved.value) || !resolved.scope) return;
			const saved = persistSpeckitAutoDefault(runtime.ctx.settings, resolved.value, resolved.scope);
			runtime.ctx.showStatus(`Speckit-auto startup default: ${resolved.value} — ${saved}`);
		},
	},
	{
		name: "speckit-auto",
		icon: "loop",
		description: "Start a speckit-auto run, or resume or advance the active one",
		subcommands: [
			{ name: "resume", description: "Resume the paused run" },
			{ name: "next", description: "Stop the running turn and start the next phase" },
		],
		inlineHint: "<feature description> | resume | next",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => runtime.ctx.getSpeckitAutoDescription(),
		handleTui: async (command, runtime) => {
			// Before the await: `next` waits for the abort, and text typed meanwhile is a newer draft.
			clearSubmittedText(runtime);
			const prompt = await runtime.ctx.handleSpeckitAutoCommand(command.args);
			// The dispatcher submits `/speckit.specify <description>` through the normal submit flow.
			if (prompt) return { prompt };
		},
	},
	{
		name: "queue",
		icon: "inbox",
		description: "Queue a message for after the agent yields",
		inlineHint: "<message>",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleQueueCommand(
				command.args,
				runtime.draftDetached ? { ...runtime.input, text: command.text } : undefined,
			);
		},
	},
	{
		name: "model",
		inline: true,
		aliases: ["models"],
		icon: "model",
		description: "Switch model for this session",
		acpDescription: "Show current model selection",
		inlineHint: "[model]",
		allowArgs: true,
		modelArgument: true,
		getTuiAutocompleteDescription: modelAutocompleteDescription,
		handle: async (command, runtime) => {
			if (!command.args) {
				await outputCurrentModel(runtime);
				return;
			}
			const selector = command.args.trim();
			const { model: match, thinkingLevel, speed } = resolveModelSwitch(selector, runtime.session, runtime.settings);
			if (!match) {
				return usage(
					`Unknown model: ${selector}. Use ACP \`session/setModel\` for picker-driven selection or list available models with /model.`,
					runtime,
				);
			}
			const speedError = speed && modelSpeedError(match, speed);
			if (speedError) return usage(speedError, runtime);
			return changeModel(runtime, "Failed to set model", async () => {
				await runtime.session.setModel(match);
				if (thinkingLevel !== undefined) runtime.session.setThinkingLevel(thinkingLevel);
				if (speed) runtime.session.setModelSpeed(speed);
				return `Model set to ${match.provider}/${match.id}.`;
			});
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const selector = command.args.trim();
			if (selector) await switchModelTui(selector, runtime.ctx);
			else runtime.ctx.showModelSelector();
		},
	},
	{
		name: "switch",
		inline: true,
		icon: "swap",
		get description() {
			return `Switch model for this session (same as ${formatKeyHint("alt+p")}); accepts fuzzy ids, provider/id, @role, :level, :speed`;
		},
		acpDescription: "Switch model for this session only",
		acpInputHint: "[model]",
		inlineHint: "[model]",
		allowArgs: true,
		modelArgument: true,
		getTuiAutocompleteDescription: modelAutocompleteDescription,
		handle: async (command, runtime) => {
			const selector = command.args.trim();
			if (!selector) {
				await outputCurrentModel(runtime);
				return;
			}
			const { model, thinkingLevel, speed } = resolveModelSwitch(selector, runtime.session, runtime.settings);
			if (!model) return usage(`Unknown model: ${selector}`, runtime);
			const speedError = speed && modelSpeedError(model, speed);
			if (speedError) return usage(speedError, runtime);
			return changeModel(runtime, "Failed to switch model", async () => {
				await runtime.session.setModelTemporary(model, thinkingLevel);
				if (speed) runtime.session.setModelSpeed(speed);
				return `Session-only model: ${formatModelString(model)}.`;
			});
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const selector = command.args.trim();
			if (selector) await switchModelTui(selector, runtime.ctx);
			else runtime.ctx.showModelSelector({ temporaryOnly: true });
		},
	},
	{
		name: "model-profile",
		icon: "package",
		description: "Switch to a named modelProfiles bundle, optionally saving it as the startup profile",
		acpDescription: "Switch to a named modelProfiles bundle, optionally saving it as the startup profile",
		acpInputHint: "[name] [global|project]",
		inlineHint: "[name] [global|project]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => `Profile: ${runtime.ctx.session.activeModelProfile ?? "none"}`,
		handle: async (command, runtime) => {
			const resolved = resolveModelProfileArg(runtime.settings, command.args);
			if (resolved.kind === "none-configured") {
				await runtime.output("No model profiles configured — add `modelProfiles` to your config.");
				return;
			}
			if (resolved.kind === "status") {
				await runtime.output(
					`Model profile: ${runtime.session.activeModelProfile ?? "none (config roles)"}. Available: ${resolved.names.join(", ")}`,
				);
				return;
			}
			if (resolved.kind === "usage") {
				return usage("Usage: /model-profile [name] [global|project]", runtime);
			}
			if (resolved.kind === "unknown") {
				return usage(`Unknown model profile: ${resolved.name}. Available: ${resolved.names.join(", ")}`, runtime);
			}
			try {
				const role = runtime.session.getPlanModeState()?.enabled ? "plan" : "default";
				const result = await runtime.session.applyModelProfile(resolved.name, role);
				// Persist regardless of result.model: the bundle is installed either way,
				// and the startup field names a bundle, not a model.
				const saved = resolved.scope
					? persistModelProfile(runtime.settings, resolved.name, resolved.scope)
					: undefined;
				await runtime.output(
					(result?.model
						? `Model profile ${resolved.name}: now on ${result.model.provider}/${result.model.id}.`
						: `Model profile ${resolved.name} installed, but no configured role resolved to an available model.`) +
						(saved ? ` ${saved[0].toUpperCase()}${saved.slice(1)}.` : ""),
				);
				await runtime.notifyTitleChanged?.();
				await runtime.notifyConfigChanged?.();
				return;
			} catch (err) {
				return usage(`Failed to set model profile: ${errorMessage(err)}`, runtime);
			}
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			if (runtime.ctx.focusedAgentId) {
				runtime.ctx.showStatus("Model profiles apply to the main session — press ←← to return first");
				return;
			}
			const resolved = resolveModelProfileArg(runtime.ctx.settings, command.args);
			if (resolved.kind === "none-configured") {
				runtime.ctx.showStatus("No model profiles configured — add `modelProfiles` to your config");
				return;
			}
			if (resolved.kind === "status") {
				runtime.ctx.showStatus(
					`Model profile: ${runtime.ctx.session.activeModelProfile ?? "none (config roles)"} — available: ${resolved.names.join(", ")}`,
				);
				return;
			}
			if (resolved.kind === "usage") {
				runtime.ctx.showStatus("Usage: /model-profile [name] [global|project]");
				return;
			}
			if (resolved.kind === "unknown") {
				runtime.ctx.showStatus(`Unknown model profile: ${resolved.name}. Available: ${resolved.names.join(", ")}`);
				return;
			}
			try {
				const role = runtime.ctx.session.getPlanModeState()?.enabled ? "plan" : "default";
				const result = await runtime.ctx.session.applyModelProfile(resolved.name, role);
				if (!result) {
					// Unreachable after the key check above, but keep the guard.
					runtime.ctx.showStatus(
						`Unknown model profile: ${resolved.name}. Available: ${resolved.names.join(", ")}`,
					);
					return;
				}
				// Persist regardless of result.model: the bundle is installed either way,
				// and the startup field names a bundle, not a model.
				const saved = resolved.scope
					? persistModelProfile(runtime.ctx.settings, resolved.name, resolved.scope)
					: undefined;
				runtime.ctx.statusLine.refresh();
				runtime.ctx.updateEditorBorderColor();
				if (!result.model) {
					runtime.ctx.showStatus(
						`Model profile ${result.profile}: no configured role resolved to an available model${saved ? ` — ${saved}` : ""}`,
					);
					return;
				}
				if (saved) {
					// Scope-save shows a status naming the file instead of the segment track.
					runtime.ctx.showStatus(
						`Model profile ${resolved.name}: now on ${result.model.provider}/${result.model.id} — ${saved}`,
					);
					return;
				}
				runtime.ctx.showModelCycleTrack(
					resolved.names.map(label => ({ label })),
					resolved.names.indexOf(result.profile),
				);
			} catch (error) {
				runtime.ctx.showError(error instanceof Error ? error.message : String(error));
			}
		},
	},
	{
		name: "cyber",
		icon: "cyber",
		description: "Toggle cyber mode: every role resolves among the cyber-capable models only",
		acpDescription: "Toggle cyber mode",
		acpInputHint: "[on|off|status] [global|project]",
		allowArgs: true,
		inlineHint: "[on|off|status] [global|project]",
		getTuiAutocompleteDescription: runtime => `Cyber: ${runtime.ctx.session.cyberMode ? "on" : "off"}`,
		handle: async (command, runtime) => {
			const resolved = resolveCyberArg(command.args);
			if (!resolved) return usage("Usage: /cyber [on|off|status] [global|project]", runtime);
			const session = runtime.session;
			if (resolved.kind === "status") {
				await runtime.output(cyberStateLine(cyberState(session), session.model));
				return;
			}
			const enabled = resolved.kind === "toggle" ? !session.cyberMode : resolved.enabled;
			const result = await session.setCyberMode(enabled);
			if (result.refusal) {
				await runtime.output(cyberRefusalMessage(result.refusal));
				return;
			}
			const scope = resolved.kind === "set" ? resolved.scope : undefined;
			const saved = scope ? persistCyberMode(runtime.settings, scope) : undefined;
			await runtime.output(`${cyberStateLine(result, session.model)}${saved ? ` ${saved}.` : ""}`);
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const resolved = resolveCyberArg(command.args);
			if (!resolved) {
				runtime.ctx.showStatus("Usage: /cyber [on|off|status] [global|project]");
				return;
			}
			const session = runtime.ctx.session;
			if (resolved.kind === "status") {
				runtime.ctx.showStatus(cyberStateLine(cyberState(session), session.model));
				return;
			}
			try {
				const enabled = resolved.kind === "toggle" ? !session.cyberMode : resolved.enabled;
				const result = await session.setCyberMode(enabled);
				if (result.refusal) {
					runtime.ctx.showStatus(cyberRefusalMessage(result.refusal));
					return;
				}
				const scope = resolved.kind === "set" ? resolved.scope : undefined;
				const saved = scope ? persistCyberMode(runtime.ctx.settings, scope) : undefined;
				runtime.ctx.statusLine.refresh();
				runtime.ctx.showStatus(`${cyberStateLine(result, session.model)}${saved ? ` — ${saved}` : ""}`);
			} catch (error) {
				runtime.ctx.showError(error instanceof Error ? error.message : String(error));
			}
		},
	},
	{
		name: "review-plan",
		icon: "reviewPlan",
		description: "Run reviews on the profile's plan model instead of its reviewer model",
		acpDescription: "Run reviews on the plan model instead of the reviewer model",
		acpInputHint: "[on|off|status] [global|project]",
		allowArgs: true,
		inlineHint: "[on|off|status] [global|project]",
		getTuiAutocompleteDescription: runtime => reviewPlanStateLine(runtime.ctx.session),
		handle: async (command, runtime) => {
			const resolved = resolveReviewPlanArg(command.args);
			if (!resolved) return usage("Usage: /review-plan [on|off|status] [global|project]", runtime);
			await runtime.output(applyReviewPlanCommand(runtime.session, runtime.settings, resolved));
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const resolved = resolveReviewPlanArg(command.args);
			if (!resolved) {
				runtime.ctx.showStatus("Usage: /review-plan [on|off|status] [global|project]");
				return;
			}
			try {
				const line = applyReviewPlanCommand(runtime.ctx.session, runtime.ctx.settings, resolved);
				runtime.ctx.statusLine.refresh();
				runtime.ctx.showStatus(line);
			} catch (error) {
				runtime.ctx.showError(error instanceof Error ? error.message : String(error));
			}
		},
	},
	speedToggle("fast", "Toggle fast service (priority tier)"),
	speedToggle("ultrafast", "Toggle Ultrafast service on supported OpenAI-family models"),
	{
		name: "slow",
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: "fast",
		description:
			"Toggle slow mode: flex tier on OpenAI/Google; on Anthropic, continue at low priority after the Claude session limit",
		allowArgs: true,
		...replyHandlers("Usage: /slow [on|off]\nCheck status with /session info.", runSlowCommand),
	},
	{
		name: "skillful",
		inline: true,
		icon: "compass",
		description: "Toggle listing available skills in the system prompt (session only)",
		acpDescription: "Toggle skill listing",
		acpInputHint: "[on|off|status]",
		subcommands: subcommands({
			on: inlineChoice("List skills in the prompt for this session"),
			off: inlineChoice("Omit the skills listing for this session"),
			status: inlineChoice("Show skill listing status"),
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Skill listing: ${cfgSkillful.get(runtime.ctx.session.settings) ? "on" : "off"}`,
		...replyHandlers("Usage: /skillful [on|off|status]", async (args, session, _settings, tui) => {
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				const state = cfgSkillful.get(session.settings) ? "on" : "off";
				return `Skill listing: ${state}${tui ? "." : " (session override; default from the skillful setting)."}`;
			}
			let enabled: boolean;
			if (arg === "on" || arg === "off") enabled = await session.setSkillful(arg === "on");
			else if (!arg || arg === "toggle") enabled = await session.toggleSkillful();
			else return undefined;
			return `Skill listing ${enabled ? "enabled" : "disabled"} for this session.`;
		}),
	},
	{
		name: "extended-context",
		inline: true,
		icon: "expand",
		description: "Toggle extended context windows",
		acpDescription: "Toggle extended context",
		acpInputHint: "[on|off|status]",
		subcommands: subcommands({
			on: inlineChoice("Enable larger context windows"),
			off: inlineChoice("Use default or standard-pricing context windows"),
			status: inlineChoice("Show extended context status"),
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Extended context: ${cfgExtendedContext.get(runtime.ctx.settings) ? "on" : "off"}`,
		...replyHandlers("Usage: /extended-context [on|off|status]", (args, _session, settings) => {
			const arg = args.trim().toLowerCase();
			const current = cfgExtendedContext.get(settings);
			if (arg === "status") return `Extended context is ${current ? "on" : "off"}.`;
			const enabled = toggleTarget(arg === "toggle" ? "" : arg, current);
			if (enabled === undefined) return undefined;
			cfgExtendedContext.set(settings, enabled);
			return `Extended context ${enabled ? "enabled" : "disabled"}.`;
		}),
	},
	{
		name: "computer",
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: "computer",
		description: "Toggle computer use for this session",
		allowArgs: true,
		// Session-scoped override, never persisted; the session's setting listener reconciles
		// the prompt without a mid-session cache-busting rebuild.
		handle: replyHandlers("Usage: /computer [on|off]\nCheck status with /session info.", (args, session) => {
			const enable = toggleTarget(args.toLowerCase(), cfgComputerEnabled.get(session.settings));
			if (enable === undefined) return undefined;
			if (!switchPrelude(session, COMPUTER_PRELUDE, enable)) return "Computer use is unavailable in this session.";
			return `Computer use ${enable ? "enabled" : "disabled"} for this session.`;
		}).handle,
	},
	{
		name: "ratchet",
		icon: "loop",
		description: "Build (or reuse) an eval for an LLM flow, then hillclimb it unattended",
		inlineHint: "[flow and goal]",
		allowArgs: true,
		handle: (command, runtime) => {
			const armed = prepareRatchet(runtime.session, command.args);
			if ("error" in armed) return usage(armed.error, runtime);
			return { prompt: armed.kickoff };
		},
		handleTui: async (command, runtime) => {
			const { session } = runtime.ctx;
			const armed = prepareRatchet(session, command.args);
			clearSubmittedText(runtime);
			if ("error" in armed) {
				runtime.ctx.showWarning(armed.error);
				return;
			}
			// Same delivery as /guided-goal: the kickoff is a hidden developer message queued behind
			// any in-flight run; the agent's batched `ask` is the first thing the user sees.
			const images = runtime.input?.images?.length ? runtime.input.images : undefined;
			if (session.isStreaming) {
				await session.followUp(armed.kickoff, images, { synthetic: true });
				return;
			}
			try {
				await session.prompt(armed.kickoff, images ? { synthetic: true, images } : { synthetic: true });
			} catch (error) {
				if (!(error instanceof AgentBusyError)) throw error;
				await session.followUp(armed.kickoff, images, { synthetic: true });
			}
		},
	},
	{
		name: "prewalk",
		icon: "prewalk",
		description: "Arm, restart, or drop a one-shot model handoff",
		allowArgs: true,
		acpDescription: "Arm, restart, or drop prewalk",
		acpInputHint: "[into] | restart [from] [into] | off",
		subcommands: subcommands({
			restart: [
				"Return to the planning model and re-arm the handoff (default prewalk.from → prewalk.into)",
				"[from] [into]",
			],
			off: "Drop this session's pending handoff and stay on the active model",
		}),
		handle: async (command, runtime) => {
			const [verb, ...rest] = command.args.trim().split(/\s+/).filter(Boolean);
			const keyword = verb?.toLowerCase();
			const restart = keyword === "restart";
			const off = keyword === "off";
			const args = restart || off ? rest : verb ? [verb, ...rest] : [];
			if (args.length > (restart ? 2 : off ? 0 : 1)) {
				return usage("Usage: /prewalk [into] | restart [from] [into] | off", runtime);
			}
			if (off) {
				// A real disarm is silent (the status-line segment clears); only the nothing-armed case needs output.
				if (!runtime.session.disarmPrewalk()) await runtime.output("Prewalk: nothing armed.");
				return;
			}
			const selector = (restart ? args[1] : args[0]) ?? cfgPrewalkInto.get(runtime.settings);
			// `@@` keeps the model that is active when the handoff runs; no catalog lookup.
			const keep = parsePrewalkKeepModel(selector);
			const resolvedTarget = keep ? undefined : resolveAuthedModel(selector, runtime);
			if (typeof resolvedTarget === "string") return usage(resolvedTarget, runtime);
			const targetThinkingLevel = keep ? keep.thinkingLevel : resolvedTarget?.thinkingLevel;
			if (restart) {
				const from = args[0] ?? cfgPrewalkFrom.get(runtime.settings);
				const source = resolveAuthedModel(from, runtime);
				if (typeof source === "string") return usage(source, runtime);
				const targetModel = resolvedTarget?.model ?? source.model;
				const result = await runtime.session.restartPrewalk(
					source.model,
					source.thinkingLevel,
					targetModel,
					targetThinkingLevel,
					keep !== undefined,
				);
				if (result === "rejected") return;
				const sourceLabel = `${from} (${source.model.provider}/${source.model.id})`;
				await runtime.output(
					result === "armed"
						? `Prewalk restarted: using ${sourceLabel} for planning, then ${keep ? "staying on" : `switching to ${selector}`} (${targetModel.provider}/${targetModel.id}) at the next edit/write (todo-gated).`
						: `Prewalk reset: using ${sourceLabel}; ${selector} resolves to the same model and thinking level, so no handoff was armed. Set prewalk.into to @@ to plan first on the same model.`,
				);
				return;
			}
			const targetModel = resolvedTarget?.model ?? runtime.session.model;
			if (!targetModel) return usage("No active model to keep for prewalk", runtime);
			const armed = runtime.session.armPrewalk(targetModel, targetThinkingLevel, keep !== undefined);
			if (armed && cfgPrewalkArmNotice.get(runtime.settings)) {
				await runtime.output(
					`Prewalk on: ${keep ? "staying on" : "switching to"} ${targetModel.provider}/${targetModel.id} at the next edit/write (todo-gated).`,
				);
			}
		},
	},
	{
		name: "modelpreset",
		icon: "model",
		description: "Save and switch model presets (role models + thinking level)",
		acpDescription: "Manage model presets",
		acpInputHint: "[list|save|switch|delete] [name]",
		inlineHint: "[save|switch|delete|list] [name]",
		subcommands: subcommands({
			list: "List saved presets",
			save: ["Save the current role models and thinking level", "<name>"],
			switch: ["Apply a saved preset", "<name>"],
			delete: ["Delete a saved preset", "<name>"],
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const count = getModelPresetNames(runtime.ctx.settings).length;
			return count > 0 ? `Presets: ${count} saved` : "Presets: none saved";
		},
		handle: async (command, runtime) => {
			const outcome = await runPresetsCommand(command.args, runtime.settings, runtime.session);
			if (outcome.usage) return usage(outcome.message, runtime);
			await runtime.output(outcome.message);
			if (outcome.switched) await runtime.notifyTitleChanged?.();
			if (outcome.changedConfig) await runtime.notifyConfigChanged?.();
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			let args = command.args;
			if (!args.trim()) {
				const names = getModelPresetNames(ctx.settings);
				if (names.length === 0) {
					ctx.showStatus(NO_PRESETS_MESSAGE);
					return;
				}
				const active = findActiveModelPreset(ctx.settings);
				// Opens on the preset in use; typing filters, as in the other pickers.
				const picked = await ctx.showHookSelector(
					"Switch to model preset",
					names,
					{
						initialIndex: active === undefined ? undefined : Math.max(0, names.indexOf(active)),
						searchable: true,
					},
					{ kind: "user" },
				);
				if (picked === undefined) return;
				args = `switch ${picked}`;
			}
			const outcome = await runPresetsCommand(args, ctx.settings, ctx.session);
			if (outcome.switched) {
				ctx.statusLine.refresh();
				ctx.updateEditorBorderColor();
			}
			if (outcome.failed || outcome.usage || outcome.shadowed) ctx.showWarning(outcome.message);
			else ctx.showStatus(outcome.message, outcome.changedConfig ? feedback.state : undefined);
		},
	},
	{
		name: "sampling",
		inline: true,
		icon: "gauge",
		description: "Show or set sampling overrides for this session (provider support varies)",
		inlineHint: "[parameter] [value|default]",
		allowArgs: true,
		subcommandOptional: true,
		subcommands: SAMPLING_PARAMETERS.map(({ name, description }) => ({
			name,
			description,
			usage: "[value|default]",
			inline: true,
		})),
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			const { session } = runtime;
			if (!verb) {
				await runtime.output(
					SAMPLING_PARAMETERS.map(({ name, key }) => formatSamplingParameter(name, session.agent[key])).join(", "),
				);
				return;
			}
			const parameter = SAMPLING_PARAMETERS.find(({ name }) => name === verb);
			if (!parameter) return usage("Usage: /sampling [temperature|top_p|top_k] [value|default]", runtime);

			if (rest) {
				if (rest.toLowerCase() === "default") {
					await session.setSamplingOverride(parameter.key, undefined);
				} else {
					const value = Number(rest);
					if (!DECIMAL.test(rest) || !parameter.accepts(value)) {
						return usage(`${parameter.name} expects ${parameter.description}, or default.`, runtime);
					}
					await session.setSamplingOverride(parameter.key, value);
				}
			}
			await runtime.output(formatSamplingParameter(parameter.name, session.agent[parameter.key]));
		},
	},
	{
		name: "effort",
		inline: true,
		inlineArgumentCompleter: buildEffortArgumentCompletions,
		icon: "gauge",
		get description() {
			return `Set reasoning effort (thinking level, intelligence) for this session; ${formatKeyHint("shift+tab")} cycles levels`;
		},
		acpDescription: "Set or show reasoning effort (thinking level, intelligence)",
		acpInputHint: "[level]",
		inlineHint: "[level]",
		allowArgs: true,
		subcommands: CLI_THINKING_LEVELS.map(level => ({
			name: level,
			description: getConfiguredThinkingLevelMetadata(level).description,
		})),
		getTuiAutocompleteDescription: runtime =>
			`Thinking: ${runtime.ctx.viewSession.configuredThinkingLevel() ?? "model default"}`,
		handle: async (command, runtime) => {
			const session = runtime.session;
			if (!command.args.trim()) {
				await runtime.output(
					session.model?.reasoning
						? `Thinking: ${session.configuredThinkingLevel() ?? "model default"}\nAvailable: ${session.getAvailableEffortSelectors().join(", ")}`
						: noThinkingMessage(session),
				);
				return;
			}
			const resolved = resolveThinkingArgument(session, command.args);
			if ("error" in resolved) return usage(resolved.error, runtime);
			session.setThinkingLevel(resolved.level);
			await runtime.output(`Thinking set to ${resolved.level}.`);
			// `setThinkingLevel` emits `thinking_level_changed`, which hosts with a
			// session-lifetime subscription (ACP) already turn into a config push.
			await runtime.notifyConfigChanged?.({ handledBySessionEvent: true });
		},
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			const session = ctx.viewSession;
			if (!command.args.trim()) {
				if (session.model?.reasoning) ctx.showThinkingSelector();
				else ctx.showStatus(noThinkingMessage(session));
				return;
			}
			const resolved = resolveThinkingArgument(session, command.args);
			if ("error" in resolved) {
				ctx.showError(resolved.error);
				return;
			}
			// thinking_level_changed refreshes the status line and editor border.
			session.setThinkingLevel(resolved.level);
			ctx.showStatus(`Thinking set to ${resolved.level}.`, feedback.state);
		},
	},
];

function formatSamplingParameter(name: string, value: number | undefined): string {
	return `${name}: ${value ?? "provider default"}`;
}

const NO_PRESETS_MESSAGE = "No model presets saved. Use /modelpreset save <name> to create one.";

interface PresetsCommandOutcome {
	message: string;
	shadowed?: boolean;
	usage?: boolean;
	failed?: boolean;
	switched?: boolean;
	changedConfig?: boolean;
}

/** Shared by the ACP and TUI handlers of `/modelpreset`; `args` is everything after the command name. */
async function runPresetsCommand(
	args: string,
	settings: Settings,
	session: ModelPresetSession,
): Promise<PresetsCommandOutcome> {
	const [sub = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	const name = rest.join(" ");
	if (sub === "list") {
		const names = getModelPresetNames(settings);
		return { message: names.length > 0 ? `Model presets: ${names.join(", ")}` : NO_PRESETS_MESSAGE };
	}
	if (sub !== "save" && sub !== "switch" && sub !== "delete") {
		return { message: "Usage: /modelpreset [list | save <name> | switch <name> | delete <name>]", usage: true };
	}
	if (!name) return { message: `Usage: /modelpreset ${sub} <name>`, usage: true };
	if (sub === "save") {
		if (!isValidModelPresetName(name)) {
			return { message: `Invalid preset name "${name}": use a letter, then letters, digits, - or _`, usage: true };
		}
		saveModelPreset(settings, name);
		return { ...modelPresetSaveOutcome(settings, name), changedConfig: true };
	}
	if (sub === "switch") {
		const result = await applyModelPreset(settings, session, name);
		return {
			message: formatModelPresetSwitch(name, result),
			failed: !isCleanModelPresetSwitch(result),
			switched: result.kind === "switched",
			changedConfig: result.kind === "switched" || result.kind === "failed",
		};
	}
	const result = deleteModelPreset(settings, name);
	if (result === "deleted") return { message: `Deleted model preset "${name}"`, changedConfig: true };
	if (result === "project") {
		return { message: `Preset "${name}" is defined by a project or --config file; remove it there`, failed: true };
	}
	return { message: `Preset not found: ${name}`, failed: true };
}
