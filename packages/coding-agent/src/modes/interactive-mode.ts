/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */
import { formatModelSelectorValue } from "../config/model-selector";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Agent, AgentBusyError, type AgentMessage, agentPauseGate, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { CompactionOutcome } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, AudioContent, ImageContent, Message, Model, Usage, UsageReport } from "@oh-my-pi/pi-ai";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { execReplace } from "@oh-my-pi/pi-natives";
import type { AutocompleteProvider, SlashCommand } from "../autocomplete/autocomplete";
import type { KeyId } from "../config/keybindings/key-id";
import type { ModelSpeed } from "../config/service-tier";

import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import { stopAgentRun } from "../async/job-control";
import { IrcBus } from "../irc/bus";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { sendOperatorMessage } from "../registry/agent-chat";
import { collectTrayInput, runsInlineAgent, TrayFeed, TrayMainActivity } from "./tray";
import { type FleetRow, FleetThreads } from "./fleet-threads";
import { type TanDispatch, TangentFeed } from "./tangents";
import { FLEET_SENT_MESSAGE_TYPE, type FleetSentDetails } from "../ui/fleet/types";
import type { JobWidgetRegistry } from "../job-widgets/types";
import { type TrackSegment } from "./view-model/chrome/segment-track";
import { actionKey } from "../ui/keys/hints";

import { flattenRichText, type RichText, type RichTextPart, type TspText } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText, obfuscateRichText, richTextToPlainCopy, shiftImageAtoms } from "../atoms";
import {
	$env,
	errorMessage,
	formatDuration,
	formatElapsed,
	formatNumber,
	getActiveProfile,
	getProjectDir,
	isEnoent,
	logger,
	postmortem,
	prompt,
	sanitizeText,
	setProjectDir,
} from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";

import { requestSupervisedRestart } from "../cli/restart-supervisor";
import { buildForkChildLaunch, FORK_API_KEY_REFUSAL } from "../cli/fork-child";
import type { CollabGuestLink } from "../collab/guest";
import { CollabController } from "../collab/controller";
import type { CollabHost } from "../collab/host";
import {
	formatModelStringWithRouting,
	type ResolvedModelRoleValue,
	resolveExactModelIdentity,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { layoutCell } from "@oh-my-pi/pi-tui/driver/images/fit";
import { notifyTerminal } from "@oh-my-pi/pi-tui/driver/session";
import { isSettingsInitialized, Settings, settings } from "../config/settings";
import type {
	AutocompleteProviderFactory,
	ContextUsage,
	ExtensionCustomOptions,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionUISelectItem,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
	TranscriptEvent,
} from "../extensibility/extensions";
import type {
	CompactOptions,
	ExtensionLiveSession,
	ExtensionLiveStartOptions,
	ExtensionSessionModes,
	PlanReviewChoice,
	PlanReviewOption,
	PlanReviewRequestedEvent,
	SessionModeRequest,
	SessionModeResult,
	SessionModeState,
	ExtensionCustomFactory,
} from "../extensibility/extensions/types";
import type { Skill } from "../extensibility/skills";
import { type FileSlashCommand, loadSlashCommands } from "../extensibility/slash-commands";
import { rescopeSessionToCwd } from "../session/cwd-rescope";
import { copyLocalArtifacts, type LocalProtocolOptions, resolveLocalRoot } from "../internal-urls";

import { InboxHost } from "../inbox/host";
import { cfgInboxEnabled } from "../inbox/settings";
import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "../lsp/startup-events";
import type { MCPManager } from "../mcp";
import { ideTurnState, publishIdeSessionState } from "../mcp/ide-state";
import {
	formatMCPConnectionStatusMessage,
	formatMCPLoginWarning,
	isMcpConnectionStatusEvent,
	MCP_CONNECTION_STATUS_EVENT_CHANNEL,
	type McpConnectionFailure,
	type McpConnectionStatusEvent,
} from "../mcp/startup-events";
import { humanizePlanTitle, type PlanApprovalDetails, resolvePlanTitle } from "../plan-mode/approved-plan";
import {
	isJudgmentBatchProgress,
	JUDGMENT_BATCH_PROGRESS_EVENT_CHANNEL,
	type JudgmentBatchProgress,
} from "../eval/judgment-batch-events";
import { hashPlanContent } from "../plan-mode/debate";
import { onDownloadActivity } from "../downloads/activity";
import { autosaveApprovedPlan, planSaveFileName } from "../plan-mode/plan-autosave";
import { resolvePlanModelTransition } from "../plan-mode/model-transition";
import {
	type PlanModeState,
	type PlanWorkflow,
	parseImplReviewState,
	parsePlanModeState,
	serializePlanModeState,
} from "../plan-mode/state";
import guidedLoopInterviewPrompt from "../prompts/loop/guided-loop-interview.md" with { type: "text" };
import spawnKickoffPrompt from "../prompts/spawn/spawn-kickoff.md" with { type: "text" };
import spawnSpeckitHandoffFocusPrompt from "../prompts/spawn/spawn-speckit-handoff-focus.md" with { type: "text" };
import planDebateConsensusInvalidatedPrompt from "../prompts/system/plan-debate-consensus-invalidated.md" with { type: "text" };
import planFilenamePrompt from "../prompts/system/plan-filename.md" with { type: "text" };
import planModeApprovedPrompt from "../prompts/system/plan-mode-approved.md" with { type: "text" };
import planModeCompactInstructionsPrompt from "../prompts/system/plan-mode-compact-instructions.md" with { type: "text" };
import type { AgentHubRegistry } from "../registry/agent-hub-types";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { isSessionTreeRef } from "../registry/persisted-agents";
import type { AgentTreeSpend } from "./view-model/overlays/agent-hub-projection";
import { DEFAULT_USAGE_ITEMS, type UsageItem } from "./view-model/overlays/usage-row";
import {
	type AgentSession,
	type AgentSessionEvent,
	type DroppedPrompt,
	PromptDroppedError,
	type PromptFollowUp,
	type ResolvedRoleModel,
	SHUTDOWN_CONSOLIDATE_BUDGET_MS,
} from "../session/agent-session";
import {
	type AgentSessionHandle,
	type AgentViewSession,
	isAgentViewSession,
	isLocalAgentSession,
} from "../session/agent-session-handle";
import { type AiuTotals, sessionAiu } from "../session/aiu-billing";
import { formatScheduledStatus, scheduledStatusRefreshMs } from "../session/scheduled-prompts";
import type { TranscriptEntryLike } from "../session/transcript/transcript-entry";
import {
	type BashExecutionMessage,
	type PythonExecutionMessage,
	TAN_RESULT_MESSAGE_TYPE,
} from "../session/transcript/messages";
import type { CompactMode, ShakeMode } from "../session/compaction";
import type { ForeignSessionSource } from "../session/foreign-session-store";
import { HistoryStorage } from "../session/history-storage";
import { syncTextPrediction, textPredictionBackend } from "../predict/client";
import { isUserTurnInitiator, syntheticPromptDisplayText, USER_INTERRUPT_LABEL } from "../session/messages";
import { restoreDetachedDraft } from "../slash-commands/helpers/draft";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/async-job-delivery";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "../session/launch-completion";
import { PRECISE_MAX_CORRECTIONS } from "../session/precise-stop-classifier";
import { resolveMarkdownLinkHrefs } from "../internal-urls/hyperlink-targets";
import type { ResolveContext } from "../internal-urls/index";
import { formatQueuedRichText, stripDraftPrefix } from "./view-model/prompt/queue-input";
import { type SessionContext } from "../session/session-context";
import type { SessionManager } from "../session/session-manager";
import { loadPinnedSessionIds } from "../session/session-pins";
import {
	canAutoCreateWorktree,
	decideWorktreeExit,
	freeBranchName,
	describeWorktreeRisk,
	inspectSessionWorktree,
	planWorktreeExit,
	removeExitWorktrees,
	type SessionWorktreeState,
	type WorktreeExitAction,
	type WorktreeExitPlan,
} from "../session/session-worktree";
import {
	killSibling,
	listChildren,
	publishState,
	spawnSession,
	spawnWindowShouldClose,
	worktreeFromLabels,
	writeSpawnAnnouncement,
	zmxEntryDir,
	type ZmxListEntry,
	zmxSessionExecutable,
} from "../session/sibling-spawn";
import type { SessionWorktree } from "../worktree/backend";
import { BUILTIN_SLASH_COMMAND_RESERVED_NAMES, buildTuiBuiltinSlashCommands } from "../slash-commands/builtin-registry";
import { buildStaticInlineHint } from "../slash-commands/builtin-completions";
import { formatCoarseDuration } from "./view-model/chrome/format";
import { type DictationTarget, MicCursor, type SttCallbacks, STTController, type SttState } from "../stt";
import type { SpaceHoldHandler } from "../config/keybindings/space-hold";

import {
	AUTO_THINKING,
	newSessionThinkingLevel,
	parseConfiguredThinkingLevel,
	resolveConfiguredThinkingLevel,
} from "../thinking/levels";

import { isMCPToolName } from "../tools/builtin-names";
import type { LspStartupServerInfo } from "../tools";
import { listPlanFiles, readPlanFile, resolvePlanFilePath } from "../plan-mode/plan-files";
import { resolveToCwd } from "../tools/path-utils";
import type { LoopStartRequest } from "../tools/loop";
import type { SpawnRequest } from "../tools/spawn-session";
import type { StreamFrameSource } from "../stream/paint-encoder";
import { StreamPublisher } from "../stream/publisher";
import { newRecordingPath, SessionRecorder } from "../stream/recording";
import { StreamRedactor } from "../stream/redactor";
import {
	type ConfiguredThinkingLevel,
	shortenEmbeddedPaths,
	shortenPath,
	TRUNCATE_LENGTHS,
} from "../utils/render-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { type AutoQaGrievance, setAutoQaConsentHandler } from "../tools/report-tool-issue";
import { type CfgApproval, type CfgChangeRequest, setCfgApprovalHost } from "../internal-urls/cfg-protocol";
import { createTodoHudStateData, getTodoHudVisibility, TODO_HUD_STATE_CUSTOM_TYPE } from "../tools/todo";
import { isClosedTodo, type TodoItem, type TodoPhase } from "../tools/details/todo";
import type { SpotlightDetails } from "../tools/details/spotlight";
import { readArtifactText } from "../spotlight/sink";
import { hasSpotlightOriginal } from "./view-model/overlays/spotlight-sheet";
import { vocalizer } from "../tts/vocalizer";

import type { StartupChangelogSelection } from "../utils/changelog";
import { copyToClipboard, readTextFromClipboard } from "../utils/clipboard";
import { resolveSessionMediaPath } from "../utils/media-file";
import type { EventBus } from "../utils/event-bus";
import { openInEditor, takeEditorOrigin } from "../utils/external-editor";
import { resumeCommand } from "../utils/resume-command";
import { messageHasDisplayableThinking } from "../session/transcript/thinking-display";
import type { TokenRateReading } from "../utils/token-rate";
import { startTerminalDirectoryReporting } from "../utils/terminal-directory";
import {
	type DialogKind,
	disposeProgramStatus,
	holdAcceptedRun,
	holdBlockedStatus,
	initProgramStatus,
	promptZonesEnabled,
	setProgramStatusEnabled,
	setRunStatus,
	setProgramStatusSupported,
	settleStartupRun,
} from "../utils/run-status";
import {
	buildResumeArgv,
	clearProgramResume,
	disposeProgramResume,
	initProgramResume,
	reportProgramResume,
} from "../utils/program-resume";
import { getProgramResumeToken, OSC_7577_TOKEN_ENV } from "../utils/program-resume-token";
import {
	disposeTerminalTitleState,
	initTerminalTitleState,
	popTerminalTitle,
	pushTerminalTitle,
	reportTernSession,
	setSessionTerminalTitle,
	setTerminalSessionSource,
	setTerminalTitleMaster,
	setTerminalTitlePullRequest,
	setTerminalTitleSpinnerInterval,
	setTerminalTitleHandoff,
	setTerminalTitlePrefix,
	setTerminalTitleSpinnerStyle,
	setTerminalTitleStateEnabled,
} from "../utils/title-generator";
import {
	aggregateVibeWorkerTokensPerSecond,
	type VibeOwnerScope,
	type VibeParentSession,
	VibeSessionRegistry,
} from "../vibe/runtime";

import type { VersionUpdate } from "./view-model/prompt/welcome";
import type { HookSelectorSlider } from "./view-model/overlays/hook-selector";
import type { RewindOpen } from "./view-model/overlays/rewind-selector";
import {
	type PlanReviewAnnotationState,
	type PlanReviewOverlayChoice,
} from "./view-model/overlays/plan-review-overlay";
import { type PlanSaveOverlayResult } from "./view-model/overlays/plan-save-overlay";
import { ServedModelTracker } from "../session/transcript/served-model-marker";

import type { SubagentRate } from "../ui/dock/subagents";
import type { SendMode } from "../ui/composer";
import { BtwController } from "./controllers/btw-controller";
import { CleanseCommandController } from "./controllers/cleanse-command-controller";
import { CommandController } from "./controllers/command-controller";
import { EventController } from "./controllers/event-controller";
import { ExtensionUiController } from "./controllers/extension-ui-controller";
import { InputController } from "./controllers/input-controller";
import { LiveCommandController } from "./controllers/live-command-controller";
import { MCPCommandController } from "./controllers/mcp-command-controller";
import { OmfgController } from "./controllers/omfg-controller";
import { SelectorController } from "./controllers/selector-controller";
import { SessionFocusController } from "./controllers/session-focus-controller";
import { SSHCommandController } from "./controllers/ssh-command-controller";
import { TanCommandController } from "./controllers/tan-command-controller";
import { TodoCommandController } from "./controllers/todo-command-controller";
import { describeLoopCondition, evaluateLoopCondition, type LoopConditionVerdict } from "./loop-condition";
import {
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	describeLoopInterval,
	describeLoopLimit,
	describeLoopLimitRuntime,
	isLoopDurationExpired,
	isLoopLimitExhausted,
	parseLoopArgs,
	type LoopLimitConfig,
} from "./loop-limit";
import type { LoopConditionConfig, LoopLimitRuntime } from "./view-model/status-line/loop";
import { OAuthManualInputManager } from "./oauth-manual-input";
import { formatPersistenceNotice } from "./persistence-failure";
import { hintUsage } from "../utils/usage-counter";
import {
	getInspectableSubagentCount,
	getRunningSubagentBadgeAgentIds,
	getRunningSubagentBadgeRegistry,
} from "./view-model/overlays/running-subagent-badge";
import { SessionObserverRegistry } from "../task/session-observer-registry";
import { createSessionTeardown, type SessionTeardown } from "./session-teardown";
import { sanitizeStatusText } from "./view-model/chrome/shared";
import { invokeSkillCommandFromText, isKnownSkillCommand } from "./skill-command";
import type {
	AgentHubOpenOptions,
	AssistantView,
	DockModels,
	ExecRunPresentation,
	PendingTool,
	PresentAssistantOptions,
	PresentOptions,
	ToolCallSpec,
	TranscriptEntry,
	WorkingKind,
	CompactionQueuedMessage,
	ComposerOwner,
	CwdChangeOptions,
	InteractiveModeContext,
	InteractiveModeInitOptions,
	InteractiveSelectorDialogOptions,
	RenderInitialMessagesOptions,
	RenderSessionContextOptions,
	ResumeSessionOptions,
	SubmittedUserInput,
	TodoHudLayout,
	YieldCompaction,
} from "./types";
import type { ConversationPosition } from "./utils/conversation-position";
import { feedback, type ShowStatusOptions } from "./view-model/chrome/status-notice";
import { DEFAULT_FIGURE_CELL, type FigureCell, figureMaxRows } from "../ui/transcript/figures/svg";
import { setImageBlobWriter } from "../ui/transcript/image-links";
import { followInlineImageLimits } from "../ui/transcript/messages/image";
import type { SentPrompt } from "../ui/transcript/messages/user-message";
import { imageLinksForMessage, UiHelpers } from "./utils/ui-helpers";

import {
	cfgAskNotify,
	askTimeoutMs,
	cfgAutocompleteMaxVisible,
	cfgComposerPredictionAlternatives,
	cfgComposerPredictions,
	cfgComposerShape,
	cfgComposerStyleFooterMode,
	cfgComposerTokenRate,
	cfgComposerProviderIcon,
	cfgDisplayAdvisorCollapsedLines,
	cfgDisplayCacheMissMarker,
	cfgDisplayCollapseCommandCards,
	cfgDisplayCollapseCompacted,
	cfgDisplayPinnedAgents,
	cfgDisplayShellVisualization,
	cfgDisplayStreamingScrollback,
	cfgDisplayStepSummaries,
	cfgDisplayUsageEnabled,
	cfgDisplayUsageItems,
	cfgDisplaySubagentLivePreview,
	cfgDisplayToolActivity,
	cfgGitChildRepoDiscovery,
	cfgGitEnabled,
	cfgLoopConditionTimeoutMs,
	cfgLoopMode,
	cfgRecapEnabled,
	cfgRecapIdleSeconds,
	cfgShowHardwareCursor,
	cfgSpeckitAutoConvergeRounds,
	cfgSpeckitAutoDefaultOnStartup,
	cfgSpellingAutocomplete,
	cfgSpellingAutocorrect,
	cfgSpellingTypoDetection,
	cfgStartupChangelogMode,
	cfgStartupQuiet,
	cfgStatusLineCompactThinkingLevel,
	cfgStatusLineContextLine,
	cfgStatusLineLeftSegments,
	cfgStatusLinePreset,
	cfgStatusLineRightSegments,
	cfgStatusLineSegmentOptions,
	cfgStatusLineSeparator,
	cfgStatusLineSessionAccent,
	cfgStatusLineShowHookStatus,
	cfgStatusLineTransparent,
	cfgSymbolPreset,
	cfgTerminalProgramStatus,
	cfgTerminalShowImages,
	cfgTuiHyperlinks,
	cfgTuiMaxFps,
	cfgTuiImeSafeCursor,
	cfgTuiMaxInlineImages,
	cfgTuiAutoGraph,
	cfgTuiMouse,
	cfgTuiPinComposerBottom,
	cfgTuiColorfulMarkdown,
	cfgTuiShowLinkUrl,
	cfgTuiCompleteScrollback,
	cfgTuiRenderMermaid,
	cfgTuiCodeFrame,
	cfgTuiRenderEmbeds,
	cfgTuiRenderSvg,
	cfgTuiResizeScrollback,
	cfgTuiScreen,
	cfgTuiCopyOnSelect,
	cfgTuiWheelLines,
	cfgTuiScrollbar,
	cfgTuiExitTranscript,
	cfgTuiFullscreenMouse,
	cfgTuiTextSizing,
	cfgTuiTight,
	cfgTuiTitlePrefix,
	cfgTuiTitleSpinner,
	cfgMotionResolved,
	cfgTuiTitleState,
	cfgTuiVimMode,
	cfgTuiVimModeDisplay,
	cfgTuiWorkingTimer,
	cfgTuiWorkingTimerMinSeconds,
	cfgTuiVimShowCommand,
	cfgTuiVimStartMode,
	cfgTuiVimYankToClipboard,
	cfgCompletionNotify,
	type ToolActivityMode,
	usageItems,
} from "./settings";
import {
	classifySpeckitTurn,
	decideSpeckitStep,
	formatSpeckitSummary,
	isSpawnKickoff,
	isSpeckitUserTurn,
	newSpeckitRun,
	normalizeConvergeRounds,
	parseSpeckitAutoState,
	parseSpeckitPhaseCommand,
	renderSpeckitContinue,
	SPECKIT_ANSWER_TEXT,
	SPECKIT_AUTO_ENTRY,
	SPECKIT_PHASE_COMMANDS,
	SPECKIT_REMEDIATION_TEXT,
	speckitEarlierText,
	SPECKIT_SUCCESSOR,
	type SpeckitAutoScope,
	speckitRunScope,
	speckitPhaseLoad,
	speckitScopeAllows,
	type SpeckitAction,
	type SpeckitEndResult,
	type SpeckitPhase,
	type SpeckitRun,
	type SpeckitVerdict,
} from "./speckit-auto";
import { isWarpCliAgentProtocolActive } from "./warp-events";
import { journalJudgmentUsage } from "../judgment";
import { customMessageContentText } from "../session/checkpoint-entries";
import { MASTER_MODE_ENTRY } from "../session/master-mode";
import { pickTableChart } from "../auto-graph/planner";
import { hasNativeJudge } from "../judgment";
import { setTableCharts } from "../session/transcript/table-chart";
import {
	cfgArchiveEnabled,
	cfgAskEnabled,
	cfgTodoHud,
	cfgSpawnConfirm,
	cfgSpawnWorktree,
	cfgCommitEnabled,
	cfgComputerEnabled,
	cfgRatchetEnabled,
	cfgReadToolResultPreview,
	cfgTasksTodoClearDelay,
} from "../tools/settings";
import { cfgTaskShowResolvedModelBadge, cfgWorktreeOnExit, cfgWorktreeOnStart } from "../task/settings";
import { cfgMcpRenderMarkdownResults } from "../mcp/settings";
import {
	cfgDefaultThinkingLevel,
	cfgExpandThinkingBlocks,
	cfgHideThinkingBlock,
	cfgProseOnlyThinking,
	cfgTierAdvisor,
} from "../session/settings";
import { cfgCycleOrder, cfgModelProfileSwitchNotice, cfgModelRoles } from "../config/model-settings";
import { showProviderIconsFrom } from "../config/provider-icons";
import {
	cfgExtensionAssistantTextRenderers,
	cfgExtensionHandlersModeControl,
	cfgExtensionTranscriptPresenters,
} from "../extensibility/settings";
import { renderGuidedGoalInterview } from "../goals/guided-interview";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "../goals/settings";
import { type GoalModeState, goalContinuationActivity, goalFromModeData } from "../goals/state";
import { cfgPlanDefaultOnStartup, cfgPlanEnabled, cfgPlanImplReview } from "../plan-mode/settings";
import { cfgStreamRedactPatterns } from "../stream/settings";
import { cfgSttEnabled } from "../stt/settings";
import { meterValue, voiceEnergy } from "../ui/apps/live-visualizer";
import { presentRawSseViewer } from "../ui/apps/raw-sse";
import { combine, type SettingValueOf } from "../config/registry";
import { cfgAdvisorEnabled, cfgAdvisorMaxNotesPerUpdate } from "../advisor/settings";
import {
	cfgCompactionEnabled,
	cfgCompactionIdleEnabled,
	cfgCompactionIdleMethodOrder,
	cfgCompactionIdleThresholdTokens,
	cfgCompactionIdleTimeoutSeconds,
	cfgCompactionMethodOrder,
	cfgCompactionModelOverrides,
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
	cfgCompactionReserveTokens,
	cfgCompactionSpotlightTargetTokens,
	cfgCompactionThresholdPercent,
	cfgCompactionThresholdTokens,
} from "../session/context-settings";
import { followTerminal, getThemeLoadError, onThemeChange, setSymbolPreset } from "../ui/theme/service";
import {
	type Accessor,
	actionRef,
	batch,
	createRoot,
	effect,
	type JSXNode,
	jsx,
	type KeyEvent,
	nativeRendering,
	type PresentedFrame,
	type Signal,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";

import { insideMultiplexer } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { setLinkSchemes } from "@oh-my-pi/pi-tui/term/painters/md";
import { setMarkdownLook } from "@oh-my-pi/pi-tui/text/markdown/look";
import { KeybindingsManager } from "../config/keybindings/keybindings";
import { appInterruptKeys } from "../config/keybindings/matchers";
import { setExtensionLinkClicksProvider } from "../extensibility/extensions/link-clicks";
import { getAssistantMessageLinkTargets } from "../session/transcript/link-targets";
import { onTranscriptPresentersChanged } from "../session/transcript/transcript-presentation";
import { followsViewportOnly } from "../session/transcript/tool-execution";
import type { TurnAct } from "../session/transcript/transcript-actions";
import type { Composer } from "../ui/composer";
import type { DialogVim } from "../ui/composer/vim-editor";
import { enabledMagicKeywords } from "../ui/composer/magic-keywords";
import {
	deferredMaxRows,
	jobLines,
	sameJobLines,
	subagentEntries,
	Tape,
	TODO_COMPACT_ROWS,
	type WorkingSpec,
} from "../ui/dock";
import { markdownFenceFor } from "@oh-my-pi/pi-utils/template";
import { CodexResetFireworks, FIREWORKS_SHEET } from "../ui/overlays/panels/codex-reset-fireworks";
import { ErrorBanner, type ErrorBannerAction } from "../ui/overlays/panels/error-banner";
import { PlanReview, planReviewSheet } from "../ui/overlays/panels/plan-review";
import { SpotlightSheet, spotlightOverlay } from "../ui/overlays/panels/spotlight-sheet";
import { renderAssistantText } from "../ui/transcript/messages/assistant-message";
import { setActiveTodoDescriptions } from "../ui/tools/todo";
import { PlanReviewModel } from "../ui/overlays/panels/plan-review-model";
import { PLAN_SAVE_SHEET, PlanSave } from "../ui/overlays/panels/plan-save";
import { SESSION_INFO_SHEET, SessionInfo } from "../ui/overlays/panels/session-info";
import { JOBS_SHEET, JobsPanel } from "../ui/overlays/pickers/jobs-panel";
import { hasExtensionLinks, LinkBrowser, type LinkReply } from "../ui/overlays/pickers/link-browser";
import { showSheet } from "../ui/overlays/sheet";
import {
	type BlockOptions,
	type InputInterceptor,
	mountNode,
	type OverlayHandle,
	type OverlayOptions,
	type Shell,
	type TranscriptBlock,
	within,
} from "../ui/shell";
import type { ExecRun } from "../ui/transcript/exec-run";
import { StartupChangelog } from "../ui/transcript/messages/changelog";
import { NoticeLine } from "../ui/transcript/messages/notices";
import { applyFileLinkSetting } from "../utils/file-links";
import { openPath } from "../utils/open";
import { AppFrame } from "./interactive/frame";
import { SessionStatusLine } from "./interactive/status-line";
import type { MessageFaceEnv } from "./interactive/messages";
import { type DisplayFlags, TranscriptPresenter } from "./interactive/transcript";
import { TranscriptReplica } from "./interactive/transcript-replica";
import { WorkingRows } from "./interactive/working";
import { resolveComposerHint } from "./view-model/prompt/composer-hints";
import { WordCompletionProvider } from "./view-model/prompt/word-completion";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

import { composerBorderColor } from "./interactive/border-color";
import { sharedStartupCache } from "./interactive/startup-cache";
import { statusLineHost } from "./status-line-host";
import { statusModel } from "../ui/status/facts";

/** Settings with live UI side effects; one coalesced listener applies them so a bulk reload rebuilds once. */
const cfgLiveUiSettings = combine({
	showHardwareCursor: cfgShowHardwareCursor,
	"tui.maxInlineImages": cfgTuiMaxInlineImages,
	"tui.resizeScrollback": cfgTuiResizeScrollback,
	"tui.imeSafeCursor": cfgTuiImeSafeCursor,
	autocompleteMaxVisible: cfgAutocompleteMaxVisible,
	"spelling.typoDetection": cfgSpellingTypoDetection,
	"spelling.autocomplete": cfgSpellingAutocomplete,
	"spelling.autocorrect": cfgSpellingAutocorrect,
	"tui.pinComposerBottom": cfgTuiPinComposerBottom,
	"tui.completeScrollback": cfgTuiCompleteScrollback,
	"composerStyle.footerMode": cfgComposerStyleFooterMode,
	"tui.workingTimer": cfgTuiWorkingTimer,
	"tui.workingTimerMinSeconds": cfgTuiWorkingTimerMinSeconds,
	"display.streamingScrollback": cfgDisplayStreamingScrollback,
	"composer.shape": cfgComposerShape,
	"tui.vimMode": cfgTuiVimMode,
	"tui.vimModeDisplay": cfgTuiVimModeDisplay,
	"tui.vimShowCommand": cfgTuiVimShowCommand,
	"tui.vimStartMode": cfgTuiVimStartMode,
	"display.pinnedAgents": cfgDisplayPinnedAgents,
	"todo.hud": cfgTodoHud,
	"display.subagentLivePreview": cfgDisplaySubagentLivePreview,
	"compaction.idleEnabled": cfgCompactionIdleEnabled,
	"compaction.idleThresholdTokens": cfgCompactionIdleThresholdTokens,
	"compaction.idleMethodOrder": cfgCompactionIdleMethodOrder,
	"compaction.idleTimeoutSeconds": cfgCompactionIdleTimeoutSeconds,
	"compaction.spotlightTargetTokens": cfgCompactionSpotlightTargetTokens,
	"recap.enabled": cfgRecapEnabled,
	"recap.idleSeconds": cfgRecapIdleSeconds,
	"composer.predictions": cfgComposerPredictions,
	"composer.predictionAlternatives": cfgComposerPredictionAlternatives,
	"compaction.enabled": cfgCompactionEnabled,
	"compaction.methodOrder": cfgCompactionMethodOrder,
	"compaction.thresholdPercent": cfgCompactionThresholdPercent,
	"compaction.thresholdTokens": cfgCompactionThresholdTokens,
	"compaction.reserveTokens": cfgCompactionReserveTokens,
	"compaction.modelOverrides": cfgCompactionModelOverrides,
	"compaction.modelThresholds": cfgCompactionModelThresholds,
	"compaction.modelThresholdsEnabled": cfgCompactionModelThresholdsEnabled,
	"display.toolActivity": cfgDisplayToolActivity,
	"display.shellVisualization": cfgDisplayShellVisualization,
	"terminal.showImages": cfgTerminalShowImages,
	"terminal.programStatus": cfgTerminalProgramStatus,
	hideThinkingBlock: cfgHideThinkingBlock,
	proseOnlyThinking: cfgProseOnlyThinking,
	expandThinkingBlocks: cfgExpandThinkingBlocks,
	"display.advisorCollapsedLines": cfgDisplayAdvisorCollapsedLines,
	"display.cacheMissMarker": cfgDisplayCacheMissMarker,
	"display.collapseCompacted": cfgDisplayCollapseCompacted,
	"display.collapseCommandCards": cfgDisplayCollapseCommandCards,
	"display.stepSummaries": cfgDisplayStepSummaries,
	"display.usage.enabled": cfgDisplayUsageEnabled,
	"display.usage.items": cfgDisplayUsageItems,
	"tui.colorfulMarkdown": cfgTuiColorfulMarkdown,
	"tui.showLinkUrl": cfgTuiShowLinkUrl,
	"tui.renderMermaid": cfgTuiRenderMermaid,
	"tui.codeFrame": cfgTuiCodeFrame,
	"tui.renderSvg": cfgTuiRenderSvg,
	"tui.renderEmbeds": cfgTuiRenderEmbeds,
	"extensionRenderers.assistantText": cfgExtensionAssistantTextRenderers,
	"extensionRenderers.transcriptPresenters": cfgExtensionTranscriptPresenters,
	"tui.autoGraph": cfgTuiAutoGraph,
	"tui.textSizing": cfgTuiTextSizing,
	"tui.tight": cfgTuiTight,
	"tui.hyperlinks": cfgTuiHyperlinks,
	"tui.screen": cfgTuiScreen,
	"tui.copyOnSelect": cfgTuiCopyOnSelect,
	"tui.wheelLines": cfgTuiWheelLines,
	"tui.scrollbar": cfgTuiScrollbar,
	"tui.exitTranscript": cfgTuiExitTranscript,
	"tui.fullscreenMouse": cfgTuiFullscreenMouse,
	"tui.titleState": cfgTuiTitleState,
	"tui.titleSpinner": cfgTuiTitleSpinner,
	"tui.titlePrefix": cfgTuiTitlePrefix,
	motion: cfgMotionResolved,
	"statusLine.preset": cfgStatusLinePreset,
	"statusLine.leftSegments": cfgStatusLineLeftSegments,
	"statusLine.rightSegments": cfgStatusLineRightSegments,
	"statusLine.separator": cfgStatusLineSeparator,
	"statusLine.showHookStatus": cfgStatusLineShowHookStatus,
	"statusLine.sessionAccent": cfgStatusLineSessionAccent,
	"statusLine.transparent": cfgStatusLineTransparent,
	"statusLine.segmentOptions": cfgStatusLineSegmentOptions,
	"statusLine.compactThinkingLevel": cfgStatusLineCompactThinkingLevel,
	"statusLine.contextLine": cfgStatusLineContextLine,
	"git.childRepoDiscovery": cfgGitChildRepoDiscovery,
	"git.enabled": cfgGitEnabled,
	"advisor.enabled": cfgAdvisorEnabled,
	"advisor.maxNotesPerUpdate": cfgAdvisorMaxNotesPerUpdate,
	"tier.advisor": cfgTierAdvisor,
});
type LiveUiSettings = SettingValueOf<typeof cfgLiveUiSettings>;

const STILL_CLOSING_DELAY_MS = 3_000;
/** Status-line row of the `/schedule`d prompts' countdown. */
const SCHEDULED_PROMPTS_STATUS_KEY = "omp.schedule";
const STARTUP_BACKGROUND_QUIET_MS = 150;
const STARTUP_BACKGROUND_MAX_DELAY_MS = 1_000;
const JUDGMENT_BATCH_PROGRESS_RETAIN_MS = 1_000;
/** A transcript action naming an agent to view (a live task card's agent row). */
const SUBAGENT_FOCUS_ACT = "subagents.focus=";
/** The composer's hint while an ask waits above it. */
const ASK_COMPOSER_HINT = "↑ answer the questions above, or type here to skip them";
/** Tern's placeholder while an ask waits above the composer. */
const NATIVE_ASK_PLACEHOLDER = "Answer above, or type here to skip the questions";
/** Slash-command type glyph for the autocomplete icon column (none under ASCII symbols), and its name. */
function slashIconFields(iconName: string): { icon: string | undefined; iconName: string } {
	const symbols = currentTheme().symbols;
	return { icon: symbols.preset === "ascii" ? undefined : symbols.icon(iconName) || undefined, iconName };
}

const EDITOR_MAX_HEIGHT_MIN = 6;
const EDITOR_MAX_HEIGHT_MAX = 18;
const EDITOR_RESERVED_ROWS = 12;
const EDITOR_FALLBACK_ROWS = 24;
const EDITOR_MIN_CHROME_ROWS = 4; // rows reserved for transcript + status on small terms
const EDITOR_MIN_RENDERED_ROWS = 3; // bordered editor floor: top+bottom border + 1 content row

/**
 * Editor max-height cap: the [6, 18] band on roomy terminals, shrunk on small ones to leave
 * EDITOR_MIN_CHROME_ROWS, but never below the bordered editor's EDITOR_MIN_RENDERED_ROWS floor.
 * `reservedRows` (the terminal composer's attachment band, above the editor) come out of the
 * budget first, so a draft with attached images keeps the composer inside the terminal.
 */
export function computeEditorMaxHeight(terminalRows: number, reservedRows = 0): number {
	const rows = Number.isFinite(terminalRows) && terminalRows > 0 ? terminalRows : EDITOR_FALLBACK_ROWS;
	const budget = Math.max(0, rows - reservedRows);
	const comfortable = Math.max(EDITOR_MAX_HEIGHT_MIN, Math.min(EDITOR_MAX_HEIGHT_MAX, budget - EDITOR_RESERVED_ROWS));
	return Math.max(EDITOR_MIN_RENDERED_ROWS, Math.min(comfortable, budget - EDITOR_MIN_CHROME_ROWS));
}

/**
 * Rows one transcript figure may take on a terminal of `terminalRows` rows: its share of the rows
 * above the resting composer, not of the whole terminal. A SIXEL/iTerm2 figure whose first row the
 * transcript viewport cuts is left out (`dropCutImages` in pi-tui), so one sized from the full height
 * plus the line after it would never be drawn on a short terminal.
 */
export function computeFigureMaxRows(terminalRows: number): number {
	return figureMaxRows(terminalRows - EDITOR_MIN_RENDERED_ROWS);
}

type GoalSubcommand = "set" | "edit" | "show" | "pause" | "resume" | "drop" | "budget";

const GOAL_SUBCOMMANDS: Record<GoalSubcommand, true> = {
	set: true,
	edit: true,
	show: true,
	pause: true,
	resume: true,
	drop: true,
	budget: true,
};
const GOAL_ALREADY_ACTIVE = "Goal mode is already active. Use /goal to manage it, or /goal drop to start over.";
const GOAL_RESUME_FIRST = "Resume the current goal first, or drop it before setting a new objective.";
const PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT = 95;
const PLAN_SAVE_TITLE_LINE_LIMIT = 6;

const CFG_APPROVE_SESSION = "Always for this session";
const CFG_APPROVE_ONCE = "Allow once";
const CFG_DENY = "Deny";
const AUTOQA_SHOW_FULL_REPORT = "Show full report";
/** The consent prompt previews this much of a report; longer ones offer {@link AUTOQA_SHOW_FULL_REPORT}. */
const AUTOQA_PREVIEW_MAX_LINES = 8;
const AUTOQA_PREVIEW_MAX_CHARS = 600;

/** The report bounded to the consent prompt's preview, or `undefined` when it already fits. */
function autoQaReportPreview(report: string): string | undefined {
	const lines = report.split("\n");
	let preview = lines.length > AUTOQA_PREVIEW_MAX_LINES ? lines.slice(0, AUTOQA_PREVIEW_MAX_LINES).join("\n") : report;
	if (preview.length > AUTOQA_PREVIEW_MAX_CHARS) preview = preview.slice(0, AUTOQA_PREVIEW_MAX_CHARS);
	return preview.length < report.length ? `${preview.trimEnd()}…` : undefined;
}

const PLAN_FILENAME_SYSTEM_PROMPT = prompt.render(planFilenamePrompt);

function planSaveTitleExcerpt(planContent: string): string {
	return planContent
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean)
		.slice(0, PLAN_SAVE_TITLE_LINE_LIMIT)
		.join("\n");
}

function parseGoalSubcommand(args: string): {
	sub: GoalSubcommand | undefined;
	rest: string;
} {
	const trimmed = args.trim();
	if (!trimmed) return { sub: undefined, rest: "" };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return { sub: undefined, rest: trimmed };
	const first = match[1].toLowerCase();
	if (Object.hasOwn(GOAL_SUBCOMMANDS, first)) {
		return { sub: first as GoalSubcommand, rest: match[2]?.trim() ?? "" };
	}
	return { sub: undefined, rest: trimmed };
}

function formatContextTokenCount(value: number): string {
	return formatNumber(Math.max(0, Math.round(value))).toLowerCase();
}

function hasAssistantToolCall(message: AgentMessage): boolean {
	return message.role === "assistant" && message.content.some(block => block.type === "toolCall");
}

/** Tool-name snapshot from a persisted (user-editable) `mode_change` payload; anything but a string array is absent. */
function readPersistedToolNames(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	if (!value.every(name => typeof name === "string")) return undefined;
	return value as string[];
}

export function shouldEnterPlanModeOnStartup(
	sessionManager: Pick<SessionManager, "buildSessionContext" | "getEntries">,
	sessionSettings: Settings,
): boolean {
	const hasConversationContext = sessionManager.buildSessionContext().messages.length > 0;
	const hasExplicitMode = sessionManager.getEntries().some(entry => entry.type === "mode_change");
	return (
		!hasConversationContext &&
		!hasExplicitMode &&
		cfgPlanDefaultOnStartup.get(sessionSettings) &&
		cfgPlanEnabled.get(sessionSettings)
	);
}

/** Options for creating an InteractiveMode instance */
export interface InteractiveModeOptions {
	migratedProviders?: string[];
	modelFallbackMessage?: string;
	initialMessage?: string;
	initialImages?: ImageContent[];
	initialMessages?: string[];
}

const SUBAGENT_OBSERVER_UI_COALESCE_MS = 100;
/** Longest gap between subagent rate redraws while one streams; under 1s so drift never skips a second. */
const SUBAGENT_HUD_RATE_REFRESH_MS = 500;

const CTRL_L_APPEARANCE_RESPONSE_DEADLINE_MS = 2000;

/** Repaint cadence of the open jobs sheet: output tails, pids and list ages are polled, not pushed. */
const JOBS_SHEET_REFRESH_MS = 250;
interface IdleMaintenanceActivity {
	target: AgentViewSession | undefined;
	ready: boolean;
	isComposing: boolean;
	/** A submitted plan awaits the user's answer: idle work must not summarize its exploration away. */
	isReviewingPlan: boolean;
	scheduledTurn: ((target: AgentViewSession) => boolean) | undefined;
	presentRecap: ((recap: string) => void) | undefined;
}
const IDLE_ACTIVITY_INACTIVE: Readonly<IdleMaintenanceActivity> = {
	target: undefined,
	ready: false,
	isComposing: false,
	isReviewingPlan: false,
	scheduledTurn: undefined,
	presentRecap: undefined,
};
type ModePromptInput = Pick<SubmittedUserInput, "richText" | "images" | "imageLinks">;

function recoveredPrompt(
	input: Pick<SubmittedUserInput, "text" | "richText" | "followUps" | "images" | "imageLinks">,
): { richText: RichText; images: readonly ImageContent[]; links?: readonly (string | undefined)[] } {
	const richText = input.richText ?? legacyTextToRichText(input.text);
	if (!input.followUps?.length) return { richText, images: input.images ?? [], links: input.imageLinks };
	const images = [...(input.images ?? [])];
	const links = images.map((_, i) => input.imageLinks?.[i]);
	const messages: RichText[] = [richText];
	for (const entry of input.followUps) {
		if (typeof entry === "string") {
			messages.push(legacyTextToRichText(entry));
			continue;
		}
		messages.push(shiftImageAtoms(entry.richText, images.length, entry.images?.length ?? 0));
		for (const image of entry.images ?? []) {
			images.push(image);
			links.push(undefined);
		}
	}
	return { richText: formatQueuedRichText(messages), images, links };
}
type PlanPreModelState = {
	model?: Model;
	identity?: string;
	thinkingLevel?: ConfiguredThinkingLevel;
};

/** A speckit-auto submission: parked until the guard clears, then the own-turn marker until its turn starts. */
interface SpeckitStart {
	text: string;
	phase: SpeckitPhase;
	generation: number;
}
/** Tick cadence of speckit-auto mode; the gap between the decision and the submit is the grace period. */
const SPECKIT_TICK_MS = 800;
/** Tries for one `pi:send` follow-up that omp keeps dropping before it starts (FR-031). */
const IDE_SEND_ATTEMPTS = 3;
/** Deadline of one speckit-auto turn check. */
const SPECKIT_JUDGE_TIMEOUT_MS = 15_000;
/** `/speckit-auto next` and `resume` run inside their own editor submit; the start guard must not count it. */
const SPECKIT_COMMAND_SUBMITS = 1;
/** Custom openers of turns that finish the phase's own work (US2 AC8); other omp custom openers are side traffic. */
const SPECKIT_PHASE_WAKE_TYPES = new Set([ASYNC_RESULT_MESSAGE_TYPE, LAUNCH_COMPLETION_MESSAGE_TYPE]);
/**
 * Custom messages that omp puts before a run's opener (eager todo/task preludes, the approved-plan reference, for
 * example on a compaction continuation); the message after them opens the turn.
 */
const SPECKIT_PRELUDE_TYPES: Record<string, true> = {
	"eager-todo-prelude": true,
	"eager-task-prelude": true,
	"plan-mode-reference": true,
};

const isSpeckitPrelude = (message: AgentMessage): boolean =>
	message.role === "custom" && SPECKIT_PRELUDE_TYPES[message.customType] === true;

/** An omp turn opener that is not part of the phase (advisor notes, IRC, late diagnostics, a `/spawn` kickoff): the phase reply stays. */
const isSpeckitSideTraffic = (message: AgentMessage): boolean =>
	isSpawnKickoff(message) ||
	(message.role === "custom" && !isUserTurnInitiator(message) && !SPECKIT_PHASE_WAKE_TYPES.has(message.customType));

/** The text that opened a user turn; a file command keeps its raw command text. */
const speckitTurnText = (message: Extract<AgentMessage, { role: "user" | "developer" | "custom" }>): string =>
	((message.role === "user" && message.promptTemplateInput) || customMessageContentText(message.content)).trim();

export class InteractiveMode implements InteractiveModeContext {
	#ownsStartedUi: boolean;
	#ownsTerminalChrome = false;
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	keybindings: KeybindingsManager;
	agent: Agent;
	historyStorage?: HistoryStorage;

	/** Shell, composer, welcome card and dock models (adopted from the CLI's prepaint when it built one). */
	readonly #frame: AppFrame;
	get shell(): Shell {
		return this.#frame.shell;
	}
	get composer(): Composer {
		return this.#frame.composer;
	}
	get hud(): DockModels {
		return this.#frame.hud;
	}
	statusLinePreviewRow(columns: number): string | undefined {
		return this.#frame.statusPreviewRow(columns);
	}

	readonly statusLine: SessionStatusLine;
	readonly #presenter: TranscriptPresenter;
	readonly #messageEnv: MessageFaceEnv;
	readonly #working: WorkingRows;
	/** The view's display flags as signals the blocks read. */
	readonly #display: DisplayFlags = {
		toolOutputExpanded: signal(false),
		toolActivity: signal<ToolActivityMode>("detailed"),
		hideThinking: signal(false),
		proseOnlyThinking: signal(true),
		expandThinkingBlocks: signal(false),
		showImages: signal(true),
		renderSvg: signal(true),
		renderEmbeds: signal(true),
		figureCell: signal<FigureCell | undefined>(undefined),
		// Set with the terminal's rows (see `init`): a signal, so a resize that keeps the share redraws nothing.
		figureRows: signal<number | undefined>(undefined),
		tableCharts: () => this.tableChartsVisible,
		shellVisualization: signal(true),
		mcpMarkdown: signal(false),
		readPreview: signal(true),
		usageItems: signal<ReadonlySet<UsageItem>>(new Set(DEFAULT_USAGE_ITEMS)),
	};

	isInitialized = false;
	initialChatRendered = false;
	isBashMode = false;
	get toolOutputExpanded(): boolean {
		return this.#display.toolOutputExpanded();
	}
	set toolOutputExpanded(expanded: boolean) {
		this.#display.toolOutputExpanded.set(expanded);
	}
	get toolActivity(): ToolActivityMode {
		return this.#display.toolActivity();
	}
	set toolActivity(mode: ToolActivityMode) {
		this.#display.toolActivity.set(mode);
	}
	/** `/todo` layout choice, tagged with the session that made it so it ends with that session. */
	#todoLayoutOverride: { sessionId: string; layout: TodoHudLayout } | undefined;
	/** Selected layout: this session's `/todo` choice, else `todo.hud`. Short terminals still fold to compact. */
	get todoLayout(): TodoHudLayout {
		const override = this.#todoLayoutOverride;
		if (override && override.sessionId === this.sessionManager.getSessionId()) return override.layout;
		return cfgTodoHud.get(this.settings);
	}
	planModeEnabled = false;
	planModePaused = false;
	goalModeEnabled = false;
	/** ponytail: a guided-goal interview clears this only on a goal transition; until then an abandoned one keeps reporting needs-input. */
	interviewActive = false;
	goalModePaused = false;
	vibeModeEnabled = false;
	masterModeEnabled = false;
	preciseModeEnabled = false;
	planModePlanFilePath: string | undefined = undefined;
	loopModeEnabled = false;
	loopModePaused = false;
	loopPrompt: string | undefined = undefined;
	loopLimit: LoopLimitRuntime | undefined = undefined;
	loopCondition: LoopConditionConfig | undefined = undefined;
	/** Fixed time between the starts of two `/loop every` runs. */
	loopIntervalMs: number | undefined = undefined;
	speckitAutoEnabled = false;
	/** How far runs go while the mode is on; the toggle cycles off → full → tasks → off. */
	#speckitScope: SpeckitAutoScope = "full";
	speckitSubmitInFlight = 0;
	#speckitRun: SpeckitRun | undefined;
	/** Increments on every event that makes pending speckit-auto work stale (user turn, pause, off, next, resume, switch). */
	#speckitGeneration = 0;
	/** Timestamp of the last assistant message the mode classified (the turn key). */
	#speckitDecidedKey: number | undefined;
	#speckitTimer: NodeJS.Timeout | undefined;
	#speckitJudgeAbort: AbortController | undefined;
	#speckitParked: SpeckitStart | undefined;
	#speckitOwnTurn: SpeckitStart | undefined;
	#speckitNextInFlight = false;
	/** The phase reply, kept while side-traffic turns (advisor notes, IRC, late diagnostics) reply after it. */
	#speckitPhaseReply: AssistantMessage | undefined;
	/** The user's own text that opened the turn being checked; the judge reads it to spot a user-requested analyze fix. */
	#speckitRequest: string | undefined;
	/** True from `agent_start` until the first `message_start`, which opens the turn. */
	#speckitAwaitOpener = false;
	/** Phase loads by the agent (contracts/phase-load.md), from a tool call's start to its end. */
	#speckitPendingLoads = new Map<string, SpeckitPhase>();
	/** When the latest phase turn started; a job started since then is the phase's own work. */
	#speckitTurnStartedAt = 0;
	/** The hold an unfinished phase reply gets if its own background jobs end without a wake reply. */
	#speckitAwaitingJob: SpeckitAction | undefined;
	/** Last state reported through `mode_changed`; starts inactive so a restored session's modes are reported too. */
	#reportedModeState: SessionModeState = {
		plan: { status: "inactive" },
		vibe: { status: "inactive" },
		precise: { status: "inactive" },
		goal: { status: "inactive" },
		loop: { status: "inactive" },
	};
	#reportedModeKey = JSON.stringify(this.#reportedModeState);
	/** A `ctx.sessionModes.set()` transition is running: concurrent calls are refused. */
	#modeSetInFlight = false;
	/** Open mode transitions; `mode_changed` waits until the outermost one settles. */
	#modeChangeHolds = 0;
	#modeChangeAwaitsSessionTransition = false;
	/** False until init() has restored the journaled modes. */
	#modesRestored = false;
	readonly sessionModes: ExtensionSessionModes = {
		getState: () => this.#getSessionModeState(),
		set: request => this.#setSessionMode(request),
	};
	/** Aborts the in-flight `--while` / `--until` evaluation so its child process cannot outlive the loop. */
	#loopConditionAbort: AbortController | undefined;
	#loopAutoSubmitTimer: NodeJS.Timeout | undefined;
	/** Start of the latest loop run (user prompt or auto run); the interval counts from here. */
	#loopRunStartedAt: number | undefined;
	/** The guided first run is queued behind the tool turn; its clock starts at its own message. */
	#loopFirstRunQueued = false;
	/** A reset loop is starting its new session: the session switch must not end the loop. */
	#loopResetting = false;
	/** Due time of the armed interval run, shown in the status line only while the loop waits. */
	#loopNextRunAt: number | undefined;
	#pendingLoopIterations = 0;
	#todoAutoClearTimer: NodeJS.Timeout | undefined;
	#todoAutoClearGeneration = 0;
	readonly #judgmentBatchProgressClearTimers = new Map<string, NodeJS.Timeout>();
	todoPhases: TodoPhase[] = [];
	/** Session owning {@link todoPhases}; HUD visibility persists here, since `viewSession` flips before `reloadTodos`. */
	#todoPhasesOwner?: AgentViewSession;
	#todoHudHidden = false;
	#hideThinkingBlock = false;
	/** Ctrl+T: thinking hidden (blocks read {@link effectiveHideThinkingBlock}). */
	get hideThinkingBlock(): boolean {
		return this.#hideThinkingBlock;
	}
	set hideThinkingBlock(hidden: boolean) {
		this.#hideThinkingBlock = hidden;
		this.#syncHideThinking();
	}
	#syncHideThinking(): void {
		this.#display.hideThinking.set(this.effectiveHideThinkingBlock);
	}
	#sessionsWithDisplayableThinkingContent = new WeakSet<AgentViewSession>();
	get hasDisplayableThinkingContent(): boolean {
		return this.#sessionsWithDisplayableThinkingContent.has(this.viewSession);
	}
	/** Record received reasoning content so Ctrl+T can reveal it even when model metadata says thinking is off. */
	noteDisplayableThinkingContent(message: AgentMessage): boolean {
		if (this.hasDisplayableThinkingContent || !messageHasDisplayableThinking(message, this.proseOnlyThinking)) {
			return false;
		}
		this.#sessionsWithDisplayableThinkingContent.add(this.viewSession);
		this.#syncHideThinking();
		return true;
	}
	/** Hidden by setting, or while thinking is off and no displayable thinking was observed (some providers send it unadvertised). */
	get effectiveHideThinkingBlock(): boolean {
		const thinkingOff = (this.viewSession?.thinkingLevel ?? ThinkingLevel.Off) === ThinkingLevel.Off;
		return this.hideThinkingBlock || (thinkingOff && !this.hasDisplayableThinkingContent);
	}
	get proseOnlyThinking(): boolean {
		return this.#display.proseOnlyThinking();
	}
	set proseOnlyThinking(on: boolean) {
		this.#display.proseOnlyThinking.set(on);
	}
	get expandThinkingBlocks(): boolean {
		return this.#display.expandThinkingBlocks();
	}
	set expandThinkingBlocks(on: boolean) {
		this.#display.expandThinkingBlocks.set(on);
	}
	compactionQueuedMessages: CompactionQueuedMessage[] = [];
	yieldCompaction: YieldCompaction | undefined = undefined;
	compactionQueueOrigin: ConversationPosition | undefined = undefined;
	pendingTools = new Map<string, PendingTool>();
	transcriptBlocks = new WeakMap<AgentMessage, TranscriptBlock>();
	bashRun: ExecRun | undefined = undefined;
	pythonRun: ExecRun | undefined = undefined;
	isPythonMode = false;
	isBtwMode = false;
	streaming: AssistantView | undefined = undefined;
	streamingMessage: AssistantMessage | undefined = undefined;
	lastAssistantUsage: Usage | undefined = undefined;
	servedModelTracker = new ServedModelTracker();
	get working(): WorkingKind | undefined {
		return this.#working.kind;
	}
	/** Band composer hides `session_name` in the status band, so the title docks onto the working row. */
	#workingTitleTrailer(): string | undefined {
		if (cfgComposerShape.get(settings) !== "band") return undefined;
		const name = this.sessionManager.getSessionName();
		if (!name) return undefined;
		const theme = currentTheme();
		const pin = this.#sessionPinned ? theme.symbols.symbol("icon.pin") : undefined;
		const memo = this.#workingTitle;
		const title =
			memo?.name === name
				? memo.title
				: (this.#workingTitle = { name, title: `\x1b[2;3m${sanitizeStatusText(name)}\x1b[23;22m` }).title;
		return pin ? `${theme.fg("accent", pin)} ${title}` : title;
	}
	/** The band trailer's styled title for the session name it was built from; the working row repaints it every frame. */
	#workingTitle: { readonly name: string; readonly title: string } | undefined;
	/** Live gen tok/s: the viewed session's own meter. */
	get tokenRate(): TokenRateReading {
		return this.viewSession.tokenRate;
	}
	/** Turn elapsed ms for the working row: the running turn's, or the last
	 * completed turn's between turns. Hidden by `tui.workingTimer` and under
	 * `tui.workingTimerMinSeconds`. The running timer also hides when the status
	 * line's `pi` brand segment renders it; that segment shows only its icon
	 * between turns, so the last turn's time stays here. */
	#workingTimerMs(): number | undefined {
		if (!cfgTuiWorkingTimer.get(settings)) return undefined;
		const running = this.statusLine.getTurnElapsedMs();
		if (running !== null && this.statusLine.showsWorkingBrand()) return undefined;
		const ms = running ?? this.statusLine.getLastTurnElapsedMs();
		if (ms === null || ms < cfgTuiWorkingTimerMinSeconds.get(settings) * 1000) return undefined;
		return ms;
	}
	#workingTitleAndTimer(ms: number | undefined): string | undefined {
		const title = this.#workingTitleTrailer();
		const timer = ms === undefined ? undefined : `\x1b[2m${formatElapsed(ms)}\x1b[22m`;
		return title && timer ? `${title}  ${timer}` : (title ?? timer);
	}

	/** Right-docked suffix: generation rate, band title, then turn time. */
	#workingRowTrailer(): string | undefined {
		const id = this.focusedAgentId;
		const tokRate = !cfgComposerTokenRate.get(settings)
			? null
			: id && this.#subagentHudRates.has(id)
				? (this.#subagentHudRates.get(id)?.rate ?? null)
				: this.tokenRate.rate();
		const theme = currentTheme();
		const rate =
			tokRate === null
				? undefined
				: theme.fg("dim", `${theme.symbols.symbol("icon.throughput")} ${tokRate.toFixed(1)} tok/s`);
		const trailer = this.#workingTitleAndTimer(this.#workingTimerMs());
		return rate && trailer ? `${rate}  ${trailer}` : (rate ?? trailer);
	}
	/** The interrupt key id, or undefined while Esc would not cancel a maintenance run (a focused subagent). */
	maintenanceInterruptKey(): KeyId | undefined {
		if (this.focusedAgentId) return undefined;
		return appInterruptKeys(this.keybindings)[0] ?? "escape";
	}
	interruptFromPointer(): void {
		this.#inputController.handleInterrupt({ confirmed: true });
	}

	/** Feed the native HUD pills: running agents and background jobs (the jobs a running agent owns count as its). */
	#syncHudPills(): void {
		const pills = this.hud.pills;
		const showAgents = cfgDisplayPinnedAgents.get(settings) !== "off";
		pills.showAgents.set(showAgents);
		pills.agentsRunning.set(showAgents ? this.#runningSubagentCount : 0);
		pills.agentsInSession.set(showAgents ? this.#inspectableSubagentCount : 0);
		this.#syncJobWidgetsListener();
		const background = new Set<string>();
		for (const job of this.session.getAsyncJobSnapshot()?.running ?? []) {
			if (job.agentId === undefined) background.add(job.id);
		}
		pills.jobsRunning.set(background.size);
		pills.jobWidgets.set(this.session.getRunningJobWidgets().filter(entry => background.has(entry.id)));
		this.statusLine.refreshJobs();
		this.#syncJobLines();
	}
	/** Feed the job lines: the main session's live background jobs that run no agent (an agent's job is its card's). */
	#syncJobLines(): void {
		const manager = this.session.asyncJobManager;
		const jobs: AsyncJob[] = [];
		for (const entry of this.session.getAsyncJobSnapshot()?.running ?? []) {
			const job = entry.agentId === undefined ? manager?.getJob(entry.id) : undefined;
			if (job && !job.foreground) jobs.push(job);
		}
		const lines = jobLines(jobs, job => manager?.widgets?.view(job));
		if (!sameJobLines(this.hud.jobs.lines.peek(), lines)) this.hud.jobs.lines.set(lines);
	}
	#jobLinesSyncTimer?: NodeJS.Timeout;
	/** A job printed, started or ended: redraw the job lines once the burst is over. */
	#scheduleJobLinesSync(): void {
		if (this.#jobLinesSyncTimer) return;
		this.#jobLinesSyncTimer = setTimeout(() => {
			this.#jobLinesSyncTimer = undefined;
			this.#syncJobLines();
		}, SUBAGENT_OBSERVER_UI_COALESCE_MS);
		this.#jobLinesSyncTimer.unref?.();
	}
	#jobWidgetsListener: { registry: JobWidgetRegistry; unsubscribe: () => void } | undefined;
	#jobSettleListener: { manager: AsyncJobManagerApi; unsubscribe: () => void } | undefined;
	#jobLinesListener: { manager: AsyncJobManagerApi; unsubscribe: () => void } | undefined;
	/**
	 * Follow the root job manager's widget registry and settled jobs (the pills, the status line's job
	 * count) and every change to its jobs (the job lines' newest output).
	 */
	#syncJobWidgetsListener(): void {
		const manager = this.session.asyncJobManager;
		const registry = manager?.widgets;
		if (this.#jobWidgetsListener?.registry !== registry) {
			this.#jobWidgetsListener?.unsubscribe();
			this.#jobWidgetsListener = registry
				? { registry, unsubscribe: registry.subscribe(() => this.#queueHudPillsSync()) }
				: undefined;
		}
		if (this.#jobSettleListener?.manager !== manager) {
			this.#jobSettleListener?.unsubscribe();
			this.#jobSettleListener = manager
				? { manager, unsubscribe: manager.onJobSettled(() => this.#queueHudPillsSync()) }
				: undefined;
		}
		if (this.#jobLinesListener?.manager !== manager) {
			this.#jobLinesListener?.unsubscribe();
			this.#jobLinesListener = manager
				? { manager, unsubscribe: manager.onJobsChanged(() => this.#scheduleJobLinesSync()) }
				: undefined;
		}
	}
	#hudPillsSyncQueued = false;
	#queueHudPillsSync(): void {
		if (this.#hudPillsSyncQueued) return;
		this.#hudPillsSyncQueued = true;
		queueMicrotask(() => {
			this.#hudPillsSyncQueued = false;
			this.#syncHudPills();
			if (this.#trayShown()) this.#scheduleTraySync();
		});
	}

	/**
	 * Draw a fleet row at the end of the main transcript now (when it is shown) and save it in the
	 * session there, a display-only message: it emits no message events (this draws it) and, never
	 * in context, needs no turn boundary, so a row landing mid-run is saved where it showed.
	 */
	#recordFleetRow(row: FleetRow): void {
		const timestamp = Date.now();
		if (this.focusedAgentId === undefined) {
			this.#presenter.presentMessage({
				role: "custom",
				customType: row.customType,
				content: row.content,
				display: true,
				details: row.details,
				excludeFromContext: true,
				timestamp,
			});
		}
		this.session.sessionManager.appendCustomMessageEntry(
			row.customType,
			row.content,
			true,
			row.details,
			"agent",
			timestamp,
			true,
		);
	}

	/**
	 * A fleet button's act on its item: tray acts (`tray.thread`, `tray.stop`, `tray.retry`, …) and
	 * `fleet.open` (a wait card's agent; a mention chip sends it as `fleet.thread`) go to the tray
	 * feed; `agent.steer` addresses the draft to the agent; `agent.fold` folds its thread. A terminal
	 * sends `act=value` in one string.
	 */
	#onFleetAction(act: string, value: string | undefined): void {
		const { name, ref } = actionRef(act, value);
		if (!ref) return;
		switch (name) {
			case "fleet.thread":
			case "fleet.open":
				this.#tray.act("fleet.open", ref);
				return;
			case "agent.steer":
				this.#steerAgent(ref);
				return;
			case "agent.fold":
				this.#fleet.fold(ref);
				return;
			default:
				if (name.startsWith("tray.")) this.#tray.act(name, ref);
		}
	}

	/** Steer agent `id` (a thread's or card's Steer): address the draft to it and put the keys there. */
	#steerAgent(id: string): void {
		if (!this.isAddressable(id)) return;
		this.composer.addressTo(id);
		this.#selectorController.focusActiveEditorArea();
	}

	/** Whether a native host advertising `tray` draws this session. */
	#trayShown(): boolean {
		return this.shell.native() && this.shell.host?.feature("tray") === true;
	}
	/** Follow the tray host (pills, status seat, job-driven card rebuilds); runs when the host or its features change. */
	#syncTrayHost(): void {
		const onHost = this.#trayShown();
		this.hud.pills.trayHost.set(onHost);
		if (!onHost) {
			this.#releaseTray();
			return;
		}
		this.#syncJobWidgetsListener();
		const manager = this.session.asyncJobManager;
		if (this.#trayJobsListener?.manager !== manager) {
			this.#trayJobsListener?.unsubscribe();
			this.#trayJobsListener = manager
				? { manager, unsubscribe: manager.onJobsChanged(() => this.#scheduleTraySync()) }
				: undefined;
		}
		this.#scheduleTraySync();
	}
	#scheduleTraySync(): void {
		if (this.#traySyncTimer) return;
		this.#traySyncTimer = setTimeout(() => {
			this.#traySyncTimer = undefined;
			if (this.#trayShown()) this.#syncTray();
		}, SUBAGENT_OBSERVER_UI_COALESCE_MS);
		this.#traySyncTimer.unref?.();
	}
	#syncTray(): void {
		batch(() => {
			this.#tray.refresh();
			this.#tangents.refresh();
			this.#watchTraySessions();
			const status = this.hud.status;
			status.traySeat.set(this.#tray.items.length > 0);
			status.trayCaption.set(this.#working.kind === undefined ? this.#tray.caption() : undefined);
		});
	}
	#releaseTray(): void {
		this.#trayJobsListener?.unsubscribe();
		this.#trayJobsListener = undefined;
		for (const unsubscribe of this.#traySessionWatches.values()) unsubscribe();
		this.#traySessionWatches.clear();
		if (this.#traySyncTimer) {
			clearTimeout(this.#traySyncTimer);
			this.#traySyncTimer = undefined;
		}
		this.hud.status.traySeat.set(false);
		this.hud.status.trayCaption.set(undefined);
		this.#tray.release();
	}
	/** Follow the registered live agents' sessions: a model or thinking switch rebuilds their cards. */
	#watchTraySessions(): void {
		const live = new Set<AgentSessionHandle>();
		for (const ref of AgentRegistry.global().list()) if (ref.session) live.add(ref.session);
		for (const [session, unsubscribe] of this.#traySessionWatches) {
			if (live.has(session)) continue;
			unsubscribe();
			this.#traySessionWatches.delete(session);
		}
		for (const session of live) {
			if (this.#traySessionWatches.has(session)) continue;
			this.#traySessionWatches.set(
				session,
				session.subscribe(event => {
					if (event.type === "model_changed" || event.type === "thinking_level_changed") this.#scheduleTraySync();
				}),
			);
		}
	}
	/** Follow the main session's turn and calls for the tray's `main` prop. */
	#followTrayMain(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
			case "agent_pause":
			case "agent_end":
			case "tool_execution_start":
			case "tool_execution_end":
				if (
					this.#trayMain.handle(event, this.session.isRunActive, id =>
						runsInlineAgent(this.#observerRegistry.getSessions(), id),
					) &&
					this.#trayShown()
				)
					this.#tray.syncMain();
		}
	}
	/** Stop agent `id`'s current turn from the tray (`tray.stop`); the agent stays. */
	#stopTrayTurn(id: string): void {
		if (this.collabGuest) {
			this.showWarning("Stopping a turn runs on the host's own session.");
			return;
		}
		const ref = AgentRegistry.global().get(id);
		// An agent run elsewhere has no turn to stop apart from its job, and cancelling that ends it: a kill.
		if (ref?.runsElsewhere) {
			this.#killTrayAgent(id);
			return;
		}
		const handle = ref?.session;
		if (!handle) return;
		handle
			.abort({ reason: USER_INTERRUPT_LABEL })
			.catch((error: unknown) => this.showError(error instanceof Error ? error.message : String(error)));
	}

	/** Run failed agent `id` again from the tray (`tray.retry`): revive it and ask for a new run of its assignment. */
	#retryTrayAgent(id: string, why: string): void {
		if (this.collabGuest) {
			this.showWarning("Retrying an agent runs on the host's own session.");
			return;
		}
		const text = `Your last run failed${why ? `: ${why}` : ""}. Run your assignment again from the start.`;
		AgentLifecycleManager.global()
			.ensureLive(id)
			.then(handle => handle.prompt(text))
			.catch((error: unknown) => this.showError(error instanceof Error ? error.message : String(error)));
	}

	/**
	 * Run failed job `id`'s command again from the tray (`tray.retry`): the main agent re-runs it in the
	 * background, so the new job is its own, approved and watched as any of its calls.
	 */
	#retryTrayJob(id: string): void {
		const job = this.session.asyncJobManager?.getJob(id);
		const command = job?.process?.command;
		if (!job || !command) {
			this.showWarning(`Job ${id} has no command to run again.`);
			return;
		}
		const fence = markdownFenceFor(command);
		const text = `Re-run background job ${id} in the background, unchanged (it failed):\n${fence}sh\n${command}\n${fence}`;
		const send = this.session.isStreaming ? this.session.followUp(text) : this.session.prompt(text);
		Promise.resolve(send).catch((error: unknown) =>
			this.showError(error instanceof Error ? error.message : String(error)),
		);
	}

	/** Mount or take down the Tape's full sheet; it draws the tray model's Tape and sends its acts to the feed. */
	#showTapeSheet(open: boolean): void {
		if (!open) {
			const handle = this.#tapeSheetHandle;
			if (!handle) return;
			this.#tapeSheetHandle = undefined;
			handle.close();
			// The keys go back to the composer, as when the sheet closes from outside: what held them when
			// it opened can be undescribed by now (the list a typed `/hub` showed), and Tern then has no
			// field to type into.
			this.#selectorController.focusActiveEditorArea();
			return;
		}
		if (this.#tapeSheetHandle) return;
		const tape = this.hud.tray.tape;
		this.#tapeSheetHandle = showSheet(
			this.shell,
			{ role: "omp.overlay.tape", size: "full", modal: true },
			() => jsx(Tape, { view: tape, onAction: (act: string, value: string) => this.#tray.act(act, value) }),
			{
				mouse: "off",
				onClose: () => {
					// Closed from outside the feed (Esc on the sheet, a replacement): the feed closes the Tape.
					if (!this.#tapeSheetHandle) return;
					this.#tapeSheetHandle = undefined;
					if (this.#tray.tapeOpen) this.#tray.act("fleet.tape", "off");
					this.#selectorController.focusActiveEditorArea();
				},
			},
		);
	}

	/** `/hub` on a tray host: open the Tape; false elsewhere (the TUI keeps the Agent Hub). */
	openFleetTape(): boolean {
		if (!this.#trayShown()) return false;
		this.#syncTray();
		this.#tray.act("fleet.tape", "on");
		return true;
	}

	/** Kill agent `id` from the tray (`tray.kill`), as cancelling its task job from the jobs sheet does. */
	#killTrayAgent(id: string): void {
		const remote = this.collabGuest?.hubRemote;
		if (remote) {
			remote.kill(id);
			return;
		}
		const scope = { agentRegistry: AgentRegistry.global(), agentLifecycle: () => AgentLifecycleManager.global() };
		stopAgentRun(scope, this.session.asyncJobManager, id, USER_INTERRUPT_LABEL).then(
			outcome => {
				if (outcome.status !== "cancelled") this.showWarning(outcome.message);
			},
			(error: unknown) => this.showError(errorMessage(error)),
		);
	}
	unsubscribe?: () => void;
	onInputCallback?: (input: SubmittedUserInput) => void;
	optimisticUserMessageSignature: string | undefined = undefined;
	locallySubmittedUserSignatures: Set<string> = new Set();
	#pendingSubmission: (SubmittedUserInput & { submittedAt: number }) | undefined;
	#pendingSubmissionDispose: (() => void) | undefined;
	/** Settles the `working` reported when the pending submission was accepted; see {@link holdAcceptedRun}. */
	#settleAcceptedRun: (() => void) | undefined;
	#pendingSubmissionPreservesDraft = false;

	get #pendingSubmittedInput(): (SubmittedUserInput & { submittedAt: number }) | undefined {
		return this.#pendingSubmission;
	}

	/**
	 * Taking a pending submission reports `working` through the accepted-run hold; clearing it
	 * settles the hold and resets the draft flag, so no clear path can leave either behind. A
	 * run that started reported its own status, so the settle only returns a submission that
	 * never started to `idle`.
	 */
	set #pendingSubmittedInput(submission: (SubmittedUserInput & { submittedAt: number }) | undefined) {
		this.#pendingSubmission = submission;
		if (submission) {
			this.#settleAcceptedRun ??= holdAcceptedRun();
			return;
		}
		this.#pendingSubmissionPreservesDraft = false;
		const settle = this.#settleAcceptedRun;
		this.#settleAcceptedRun = undefined;
		settle?.();
	}

	#disposeImageBlobWriter: (() => void) | undefined;
	#disposeInlineImageLimits: (() => void) | undefined;
	#optimisticUserMessageBlocks: TranscriptBlock[] = [];
	#optimisticSkillMessageBlocks: TranscriptBlock[] = [];
	/** An optimistically-rendered `/skill:` row awaits its canonical `message_start`. */
	optimisticSkillMessagePending = false;
	lastSigintTime = 0;
	lastEscapeTime = 0;
	/** Owns Esc for every `/mcp test` that is active or whose cancellation hint may still be visible. */
	mcpTestEscapeHandlers = new Set<() => void>();
	lastLeftTapTime = 0;
	shutdownRequested = false;
	#isShuttingDown = false;
	/** Cancellation scope of the current close attempt's pre-teardown prompts. */
	#closeAttempt: AbortController | undefined;
	/** A graceful teardown threw; the memoized teardown would repeat it, so the next shutdown exits without writing (#12238). */
	#teardownFailed = false;
	get teardownFailed(): boolean {
		return this.#teardownFailed;
	}
	/** Worktrees this launch created (auto-start or `/wt`), considered on exit per `worktree.onExit`. */
	#ownedWorktrees: SessionWorktree[] = [];
	/** Owned worktrees whose `post-checkout` hook is still running: an exit keeps them. */
	#worktreesInHook = new Set<SessionWorktree>();
	get isShuttingDown(): boolean {
		return this.#isShuttingDown;
	}
	hookSelector: OverlayHandle | undefined = undefined;
	hookInput: OverlayHandle | undefined = undefined;
	hookEditor: OverlayHandle | undefined = undefined;
	fileSlashCommands: Set<string> = new Set();
	skillCommands: Map<string, Skill> = new Map();
	oauthManualInput: OAuthManualInputManager = new OAuthManualInputManager();
	/** Owns hosting: manual `/collab`, `collab.autoStart`, and room rotation on session switch. */
	readonly collabController: CollabController;
	/** Owned room; use {@link collabController}.host for current-session reuse and links. */
	collabHost?: CollabHost;
	#collabGuest: CollabGuestLink | undefined;
	get collabGuest(): CollabGuestLink | undefined {
		return this.#collabGuest;
	}
	/** Leaving restored the local transcript while the guest held it, so its blocks re-ask the presenters. */
	setCollabGuest(guest: CollabGuestLink | undefined): void {
		this.#collabGuest = guest;
		if (!guest) this.#syncTranscriptPresenters();
	}
	#streamPublisher: StreamPublisher | undefined;
	#recorder: SessionRecorder | undefined;
	#recorderStarting = false;

	/** Command output held while a turn streams (also previewed in the `deferredCommand` slot). */
	#pendingCommandOutput: { factory: () => JSXNode; options?: BlockOptions & { readonly live?: boolean } }[] = [];
	#pendingCommandOutputSessionId: string | undefined;
	/** Commands (not components) shown in the preview, for the deferral hint. */
	#pendingCommandOutputCommands = 0;
	/** First queued panel the preview shows; Esc hides earlier ones (they still mount at the settle). */
	#pendingCommandOutputPreviewFrom = 0;
	#pendingSlashCommands: SlashCommand[] = [];
	#slashIconPreset: string | undefined;
	#baseAutocompleteProvider: AutocompleteProvider | undefined;
	/** Extension-registered provider factories, applied in registration order (#4919). */
	#autocompleteProviderFactories: AutocompleteProviderFactory[] = [];
	#cleanupUnsubscribe?: () => void;
	#signalTeardown?: SessionTeardown;
	readonly #version: string;
	/** Kept so a live config-warning change can rebuild the header (#10048). */
	#headerAfter: (() => JSXNode) | undefined;
	#headerBlocks: TranscriptBlock[] = [];
	/** The theme load failure last warned about, so a repeated fallback does not warn again. */
	#warnedThemeLoadError: string | undefined;
	#planModePreviousToolPresentation: { enabled: string[]; mounted: string[]; registered: string[] } | undefined;
	/** Goal mode owns the `goal` tool in the live roster; exit strips only that tool. */
	#goalToolAddedByMode = false;
	// From `/guided-goal` kickoff until the interview ends; while set, short replies like "c" are answers.
	#guidedGoalInterviewActive = false;
	// True from `/guided-loop` kickoff until #endGuidedLoopInterview: the user
	// confirms or cancels, a turn uses a tool other than `loop`, a typed `/loop`,
	// the kickoff fails, or the session switches.
	#guidedLoopInterviewActive = false;
	// Tool set from before `/spawn` opened its window; defined only while the
	// window is open (see #beginSpawnWindow / #endSpawnWindow).
	#spawnPreviousTools: string[] | undefined;
	// The running session inbox; follows `inbox.enabled` live (see #syncSessionInbox).
	#sessionInbox: InboxHost | undefined;
	// Serializes inbox start/stop so a quick toggle never runs two hosts.
	#sessionInboxSync: Promise<void> = Promise.resolve();
	// The kickoff of the open /spawn window started, so its agent_end may close it.
	#spawnKickoffSeen = false;
	// The /spawn kickoff is on its way to the queue, so agent_end must not close the window.
	#spawnKickoffSending = false;
	// The overview answer for the open /spawn window; undefined until a `plan` call.
	#spawnPlan: { approved: boolean; remaining: number } | undefined;
	// Spawned child side: a run started and its first message decides `oa-work`.
	#spawnWorkPending = false;
	// Spawned child side: chains `zmx set` calls so a late `working` never lands after `idle`.
	#spawnStatePublish: Promise<void> = Promise.resolve();
	// Spawned child side: agent_end count, published as `oa-turn`.
	#spawnTurn = 0;
	#vibeModePreviousTools: string[] | undefined;
	#vibeModeOwnerScope: VibeOwnerScope | undefined;
	// In-flight #enterVibeMode: loop resets treat it as active, a concurrent /vibe awaits it.
	#vibeModeEntry: Promise<void> | undefined;
	// FIFO tail + synchronous count for concurrent /vibe skill dispatches, so later prompts cannot overtake.
	#vibeSkillTail: Promise<void> = Promise.resolve();
	#vibeSkillInFlight = 0;
	#vibeScopeSuspendedForSwitch = false;
	#goalContinuationTimer: NodeJS.Timeout | undefined;
	/** Submitted continuation turns awaiting their asynchronously delivered `agent_end`. */
	#pendingGoalContinuationTurns = 0;
	#previousGoalContinuationActivity: string | undefined;
	#goalSuppressNextContinuation = false;
	#planModePreviousModelState: PlanPreModelState | undefined;
	#pendingModelSwitch: { model: Model; thinkingLevel?: ConfiguredThinkingLevel } | undefined;
	#pendingPlanModelSwitch = false;
	#planModeHasEntered = false;
	#pausedPlanModeState: PlanModeState | undefined;
	#planReview: PlanReviewModel | undefined;
	#planReviewOverlayHandle: OverlayHandle | undefined;
	#sessionInfoOverlayHandle: OverlayHandle | undefined;
	#spotlightSheetHandle: OverlayHandle | undefined;
	#jobsSheetHandle: OverlayHandle | undefined;
	#jobsSheetTimer: NodeJS.Timeout | undefined;
	/** The last frame presented (seeds a new recorder or stream viewer). */
	#lastFrame: PresentedFrame | undefined;
	#editorAreaDialog: OverlayHandle | undefined;
	/** Until when a theme change replays history again (Ctrl+L's appearance query); 0 when none waits. */
	#appearanceRefreshDeadline = 0;
	#planReviewOwner: object | undefined;
	#planReviewCancel: (() => void) | undefined;
	#planReviewPick: ((choice: string) => boolean) | undefined;
	#planReviewOnHide: (() => void) | undefined;
	/** The open review awaiting an answer; cleared as soon as a local or remote pick settles it. */
	#pendingPlanReview:
		| {
				request: PlanReviewRequestedEvent;
				remote?: { choice: PlanReviewChoice; feedback?: string };
				/** Applies a remote tier pick; false for an unknown/disabled tier. Undefined when the slider is hidden. */
				selectTier?: (role: string, choice: PlanReviewChoice) => boolean;
				/** A remote Save: writes the plan to its default file name; the review stays open. */
				save: () => void;
		  }
		| undefined;
	/** Review annotations keyed by the resolved plan file path. */
	#planReviewAnnotationState = new Map<string, PlanReviewAnnotationState>();
	/** Annotation state held until the associated queued refinement actually starts. */
	#planReviewAnnotationStateBySubmission = new WeakMap<SubmittedUserInput, string>();
	readonly lspServers: LspStartupServerInfo[] | undefined = undefined;
	mcpManager?: MCPManager;
	readonly #toolUiContextSetter: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	#fireworks: OverlayHandle | undefined;
	readonly #btwController: BtwController;
	readonly #tanCommandController: TanCommandController;
	readonly #omfgController: OmfgController;
	readonly #cleanseController: CleanseCommandController;
	readonly #commandController: CommandController;
	readonly #todoCommandController: TodoCommandController;
	readonly #liveCommandController: LiveCommandController;
	readonly #eventController: EventController;
	get eventController(): EventController {
		return this.#eventController;
	}
	get eventBus(): EventBus | undefined {
		return this.#eventBus;
	}
	readonly #extensionUiController: ExtensionUiController;
	/** Settles pending `cfg://` approvals when the mode stops; stays aborted so queued ones deny. Refreshed by `init`. */
	#dialogLifetime = new AbortController();
	#cancelStartupBackground: (() => void) | undefined;
	readonly #inputController: InputController;
	readonly #selectorController: SelectorController;
	readonly #focusController: SessionFocusController;
	/** Sessions retain this small activity record, not the terminal and its transcript, after the view leaves. */
	readonly #idleMaintenanceActivity: IdleMaintenanceActivity = { ...IDLE_ACTIVITY_INACTIVE };

	syncIdleMaintenanceView(target: AgentViewSession | null = this.viewSession): void {
		const activity = this.#idleMaintenanceActivity;
		const previous = activity.target;
		if (target === null) {
			Object.assign(activity, IDLE_ACTIVITY_INACTIVE);
			previous?.refreshIdleMaintenance();
			return;
		}
		if (!activity.scheduledTurn) return;
		activity.target = target;
		activity.isComposing = untrack(this.composer.text).trim() !== "";
		activity.isReviewingPlan = this.#planReviewPick !== undefined;
		target.enableIdleMaintenance({
			isBlocked: () =>
				!activity.ready || activity.target !== target || activity.isComposing || activity.isReviewingPlan,
			scheduledTurn: () => activity.scheduledTurn?.(target) === true,
			// Delivered only while unblocked, so `target` is the session on screen.
			onRecap: recap => activity.presentRecap?.(recap),
		});
		if (previous !== target) previous?.refreshIdleMaintenance();
		target.refreshIdleMaintenance();
	}
	get viewSession(): AgentViewSession {
		return this.#focusController.target ?? this.session;
	}
	get assistantImagesVisible(): boolean {
		return this.#display.showImages();
	}
	get tableChartsVisible(): boolean {
		return this.#focusController.target === undefined;
	}
	resolveAssistantMessageLinkHrefs(hrefs: readonly string[]): Promise<ReadonlyMap<string, string>> {
		return resolveMarkdownLinkHrefs(hrefs, this.#linkResolveContext());
	}
	#linkResolveContext(): ResolveContext {
		const session = this.viewSession;
		return {
			cwd: session.sessionManager.getCwd(),
			sessionFile: session.sessionFile,
			settings: session.settings,
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			skills: session.skills,
			rules: session.ttsrManager?.getRules(),
		};
	}
	approvalOwnsComposer = false;
	composerOwner?: ComposerOwner;
	get focusedAgentId(): string | undefined {
		return this.#focusController.focusedAgentId;
	}
	get sessionName(): string | undefined {
		return this.session.sessionName;
	}
	focusAgentSession(id: string): Promise<void> {
		// An agent an extension runs elsewhere has no session to focus: show its transcript.
		if (!this.collabGuest && AgentRegistry.global().get(id)?.runsElsewhere) {
			this.showAgentHub({ transcript: id });
			return Promise.resolve();
		}
		// Viewing may revive the agent through `running`: the tray must not read that as work.
		if (!this.#trayShown() || AgentRegistry.global().get(id)?.status === "running") {
			return this.#focusController.focusAgent(id);
		}
		this.#trayReviving.add(id);
		return this.#focusController.focusAgent(id).finally(() => {
			this.#trayReviving.delete(id);
			if (this.#trayShown()) this.#scheduleTraySync();
		});
	}
	isAddressable(id: string): boolean {
		if (this.collabGuest || id === MAIN_AGENT_ID || id === this.focusedAgentId) return false;
		const ref = AgentRegistry.global().get(id);
		return ref !== undefined && ref.kind === "sub";
	}
	async sendToAgent(
		id: string,
		text: string,
		images?: readonly ImageContent[],
		richText?: readonly RichTextPart[],
	): Promise<void> {
		// An agent an extension runs elsewhere takes the text through its extension (images cannot cross).
		if (AgentRegistry.global().get(id)?.runsElsewhere) {
			if (images?.length) throw new Error(`Agent ${id} runs outside this session and takes text only.`);
			await sendOperatorMessage(id, text, { lifecycle: AgentLifecycleManager.global() });
			const receipt = richTextToPlainCopy(obfuscateRichText(richText ?? text, this.session.obfuscator));
			this.#recordFleetRow({
				customType: FLEET_SENT_MESSAGE_TYPE,
				content: `You → ${id}: ${receipt}`,
				details: { ref: id, text: receipt } satisfies FleetSentDetails,
			});
			return;
		}
		// A parked agent revives, as a message sent to it does; the view stays where it is.
		const live = await AgentLifecycleManager.global().ensureLive(id);
		if (!isAgentViewSession(live)) throw new Error(`Agent ${id} is homed on another thread: open it to message it.`);
		const receipt = richTextToPlainCopy(obfuscateRichText(richText ?? text, this.session.obfuscator));
		const sent: FleetSentDetails = { ref: id, text: receipt };
		this.#recordFleetRow({ customType: FLEET_SENT_MESSAGE_TYPE, content: `You → ${id}: ${receipt}`, details: sent });
		// Its turn runs on its own: the composer is free at once, as for any send to a peer.
		live
			.prompt(text, {
				streamingBehavior: "steer",
				...(images?.length ? { images: [...images] } : {}),
				...(richText ? { richText } : {}),
			})
			.catch((error: unknown) => this.showError(error instanceof Error ? error.message : String(error)));
	}
	drawsFleetReceipts(): boolean {
		return this.#trayShown() && this.collabGuest === undefined;
	}
	focusParentSession(): Promise<void> {
		return this.#focusController.focusParent();
	}

	unfocusSession(): Promise<void> {
		return this.#focusController.unfocus();
	}

	invalidatePendingFocus(): void {
		this.#focusController.invalidatePendingFocus();
	}

	/** Rebuild the pinned jump list for a `display.pinnedAgents` change (an explicit change wins over click state). */
	applyPinnedAgentsSetting(): void {
		this.#pinnedHudOverride = undefined;
		this.#renderSubagentList();
		this.#syncHudPills();
	}

	/** Re-render the todo HUD for a `todo.hud` change; the setting wins over this session's `/todo` choice. */
	applyTodoHudSetting(): void {
		this.#todoLayoutOverride = undefined;
		this.#renderTodoList();
	}
	clearTransientSessionUi(options?: { viewOnly?: boolean; sessionReplaced?: boolean }): void {
		this.#inputController.cancelPendingImagePaste();
		this.#hideSessionInfo();
		this.#working.clear();
		this.#presenter.clearPendingExecRuns();
		this.hud.queue.groups.set([]);
		this.#clearJudgmentBatchProgress();
		this.hud.modelCycle.clear();
		this.#resetPendingCommandOutput();
		this.#syncDeferredCommandPreview();
		// A session reset (not a view switch) hands the compaction queue back to the editor.
		if (!options?.viewOnly) {
			if (options?.sessionReplaced) {
				this.#eventController.resetMainRun();
				this.hud.status.background.run.set(undefined);
			} else {
				this.#eventController.reconcileTerminalProgress();
			}
			this.#inputController.restoreCompactionQueueToEditor();
		}
		this.streaming = undefined;
		this.streamingMessage = undefined;
		this.lastAssistantUsage = undefined;
		this.servedModelTracker = new ServedModelTracker();
		this.pendingTools.clear();
		this.syncComposerState();
	}
	readonly #uiHelpers: UiHelpers;
	#sttController: STTController | undefined;
	#dictationStarting = false;
	#micCursor: MicCursor | undefined;
	#observerRegistry: SessionObserverRegistry;
	/** Click override for the pinned jump-list density; undefined follows `display.pinnedAgents`. */
	#pinnedHudOverride: boolean | undefined;
	#eventBus?: EventBus;
	#subagentEventBus?: EventBus;
	#eventBusUnsubscribers: Array<() => void> = [];
	/** Mirror of `tui.mouse`. */
	#mouseCapture = false;
	#linkBrowser: { replies: Signal<readonly LinkReply[]>; handle: OverlayHandle } | undefined;
	#observerUiSyncTimer?: NodeJS.Timeout;
	#subagentRateTimer?: NodeJS.Timeout;
	/** Subagents-block readings from the last HUD render, keyed by agent id; `undefined` = no reading. */
	#subagentHudRates = new Map<string, SubagentRate | undefined>();
	/** Feeds the dock tray; idle unless a native host advertises `tray`. */
	readonly #tray: TrayFeed;
	/** The fleet's threads in the transcript: unfolded agents and job cards, mention states, receipts. */
	readonly #fleet: FleetThreads<TranscriptBlock>;
	/** Running tangents' cards at the transcript's end, and the tangent the composer talks to. */
	readonly #tangents: TangentFeed;
	/** Agents being opened for viewing; see `TrayInput.reviving`. */
	readonly #trayReviving = new Set<string>();
	readonly #trayMain = new TrayMainActivity(false);
	#trayJobsListener: { manager: AsyncJobManagerApi; unsubscribe: () => void } | undefined;
	/** The Tape's sheet while open. */
	#tapeSheetHandle: OverlayHandle | undefined;
	readonly #traySessionWatches = new Map<AgentSessionHandle, () => void>();
	#traySyncTimer?: NodeJS.Timeout;
	/** Active subagent descriptions the todo HUD last rendered with (joined). */
	#todoHudSubagentKey: string | undefined;
	#runningSubagentCount = 0;
	readonly #wordCompletion = new WordCompletionProvider(textPredictionBackend);
	/** Bumped when state the composer hint reads may have changed. */
	readonly #composerHintRevision = signal(0);
	/** The Spotlight access probe whose answer re-syncs the composer's pending-compaction chip. */
	#watchedSpotlightProbe: Promise<void> | undefined;
	/** Agents the hub can show, running or not. */
	#inspectableSubagentCount = 0;
	#agentRegistryUnsubscribe?: () => void;
	#agentRegistrySubscriptionTarget?: AgentHubRegistry;
	/** MCP servers in first-seen order with their connection state. */
	readonly #mcpStatus = new Map<string, "pending" | "connected" | McpConnectionFailure>();
	/** Root-scoped bus carrying this session tree's `task:subagent:*` frames. */
	get subagentEventBus(): EventBus | undefined {
		return this.#subagentEventBus;
	}

	constructor(
		session: AgentSession,
		version: string,
		setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void = () => {},
		lspServers: LspStartupServerInfo[] | undefined = undefined,
		mcpManager?: MCPManager,
		eventBus?: EventBus,
		frame?: AppFrame,
		subagentEventBus?: EventBus,
	) {
		this.session = session;
		this.sessionManager = session.sessionManager;
		this.settings = session.settings;
		this.#ownsStartedUi = frame?.shell.host !== undefined;
		this.#frame =
			frame ??
			new AppFrame({
				version,
				shape: cfgComposerShape.get(settings),
				quiet: cfgStartupQuiet.get(settings),
				intro: true,
				vim: cfgTuiVimMode.get(settings),
				autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(settings),
				hardwareCursor: cfgShowHardwareCursor.get(settings),
				imeSafeCursor: cfgTuiImeSafeCursor.get(settings),
			});
		this.composer.onAction = name => this.#handleIdeAction(name);
		this.composer.onSend = (mode, text) => this.#handleIdeSend(mode, text);
		this.composer.onShowStatus = message => this.showStatus(message);
		// A loop prompt belongs to its session: adopting another session id ends the loop.
		// A cancelled switch keeps the session id, so it keeps the loop.
		this.#eventBusUnsubscribers.push(
			session.registerSessionChangeCallback(() => {
				this.#inputController.cancelPendingImagePaste();
				if (!this.#loopResetting && this.loopModeEnabled) {
					this.disableLoopMode("Loop mode disabled: the session changed.");
				}
			}),
		);
		this.keybindings = KeybindingsManager.inMemory();
		this.agent = session.agent;
		this.#version = version;
		this.#toolUiContextSetter = setToolUIContext;
		this.lspServers = lspServers;
		this.mcpManager = mcpManager;
		// An MCP sign-in can wait for the user mid-turn, so it runs as a wait for the user.
		this.mcpManager?.setAuthHandler((serverName, challenge) =>
			this.session.waitForUser(() => new MCPCommandController(this).handleMCPAuthChallenge(serverName, challenge)),
		);
		if (this.mcpManager) {
			// Every connect reports here, startup or not; a skipped login needs the user's action even under quiet
			// startup. Each reason shows once per server until a connect with credentials.
			const shownLoginWarnings = new Map<string, string>();
			this.#eventBusUnsubscribers.push(
				this.mcpManager.addConnectionStatusListener(event => {
					if (event.type !== "connected") return;
					if (!event.warning) {
						shownLoginWarnings.delete(event.serverName);
					} else if (shownLoginWarnings.get(event.serverName) !== event.warning) {
						shownLoginWarnings.set(event.serverName, event.warning);
						this.showWarning(formatMCPLoginWarning(event.serverName, event.warning));
					}
				}),
			);
		}
		this.#eventBus = eventBus;
		this.#subagentEventBus = subagentEventBus;
		if (eventBus) {
			this.#eventBusUnsubscribers.push(
				eventBus.on(LSP_STARTUP_EVENT_CHANNEL, data => {
					if (cfgStartupQuiet.get(this.settings)) return;
					this.#handleLspStartupEvent(data as LspStartupEvent);
				}),
				eventBus.on(MCP_CONNECTION_STATUS_EVENT_CHANNEL, data => {
					if (!isMcpConnectionStatusEvent(data)) {
						logger.warn("Ignoring malformed mcp:connection-status event", { data });
						return;
					}
					this.#handleMcpConnectionStatusEvent(data);
				}),
				eventBus.on(JUDGMENT_BATCH_PROGRESS_EVENT_CHANNEL, data => {
					if (!isJudgmentBatchProgress(data)) {
						logger.warn("Ignoring malformed eval:judgment-batch-progress event", { data });
						return;
					}
					this.#handleJudgmentBatchProgress(data);
				}),
			);
		}
		this.#eventBusUnsubscribers.push(onDownloadActivity(activity => this.hud.progress.downloads.update(activity)));
		applyFileLinkSetting();
		this.#mouseCapture = cfgTuiMouse.get(this.settings);
		this.#eventBusUnsubscribers.push(
			cfgTuiMouse.listen(this.settings, on => {
				this.#mouseCapture = on;
				this.shell.setInlineMouse(on ? "any" : "off");
				this.syncExtensionLinks();
			}),
		);
		setExtensionLinkClicksProvider(() => this.#extensionLinkClicksAvailable());

		// A fresh session's meter keeps the prepainted bar's predicted context until startup reads begin.
		const startupContext = session.messages.length === 0 ? this.#frame.predictedContext : undefined;
		this.statusLine = new SessionStatusLine(session, {
			deferStartupReads: true,
			...(startupContext ? { startupContext } : {}),
		});
		this.#effect(() => {
			const claudeFooter = this.#frame.claudeFooter();
			untrack(() => this.statusLine.setModes({ claudeFooter }));
		});
		this.statusLine.onPullRequest = pr => setTerminalTitlePullRequest(pr?.number);
		this.statusLine.onResetExpiryNotice = notice => this.showWarning(notice);
		this.statusLine.setAutoCompactEnabled(session.autoCompactionEnabled);
		this.statusLine.setModes({
			vibeWorkerTokenRate: () => aggregateVibeWorkerTokensPerSecond(this.session.getAgentId() ?? MAIN_AGENT_ID),
		});
		this.statusLine.onCodexResetFireworks = event => {
			if (this.#fireworks) return;
			const startedAt = Date.now();
			this.#fireworks = showSheet(
				this.shell,
				FIREWORKS_SHEET,
				() => jsx(CodexResetFireworks, { event, startedAt, onClose: () => this.#fireworks?.close() }),
				{ onClose: () => (this.#fireworks = undefined) },
			);
		};

		this.#working = new WorkingRows({
			status: this.hud.status,
			interruptKey: () => appInterruptKeys(this.keybindings)[0] ?? "escape",
			// Read through the status facts so a rename or accent toggle recolors a running row.
			accentTitle: () => {
				this.statusLine.facts();
				return !isSettingsInitialized() || cfgStatusLineSessionAccent.get(settings) !== false
					? this.sessionManager.getSessionName()
					: undefined;
			},
			shimmer: () => cfgMotionResolved.get(this.settings).shimmer,
			trailer: () => this.#workingRowTrailer(),
			spinner: () => !this.statusLine.showsWorkingBrand(),
			runStartedAt: () => this.viewSession.runStartedAt,
			retryHintWanted: () =>
				!this.collabGuest && !this.viewSession.isStreaming && this.viewSession.hasAbortedToolCallTail,
			retryKey: () => this.keybindings.keysFor("app.retry")[0] ?? "f5",
		});
		this.hud.status.onInterrupt = () => this.interruptFromPointer();
		const host = this;
		this.#messageEnv = {
			expanded: () => this.#display.toolOutputExpanded(),
			activityVisible: () => this.#display.toolActivity() !== "hidden",
			advisorCollapsedLines: () => cfgDisplayAdvisorCollapsedLines.get(this.settings),
			collapseCommandCards: () => cfgDisplayCollapseCommandCards.get(this.settings),
			branch: () => this.viewSession.sessionManager.getBranch(),
			renderer: customType => this.viewSession.extensionRunner?.getMessageRenderer(customType),
			onRenderError: (customType, error) =>
				logger.warn("Extension message renderer failed", { customType, error: String(error) }),
			imageLinks: (_message, images) => imageLinksForMessage(images, this.viewSession.sessionManager),
			audioFile: source => resolveSessionMediaPath(source, this.viewSession.sessionManager),
			showImages: this.#display.showImages,
			skillPath: name => this.skillCommands.get(`skill:${name}`)?.filePath,
			actions: () => true,
			hour12: this.shell.hour12,
			promptZones: promptZonesEnabled,
			magicKeywords: () => enabledMagicKeywords(this.settings),
			onUserAction: (act, prompt) => this.#onPromptAction(act, prompt),
			get fleet() {
				return host.#fleet;
			},
			get tangents() {
				return host.#tangents.view;
			},
		};
		this.#presenter = new TranscriptPresenter({
			shell: this.shell,
			get viewSession() {
				return host.viewSession;
			},
			get fleet() {
				return host.#fleet;
			},
			display: this.#display,
			pendingShellRuns: this.#frame.pendingShellRuns,
			linkTargets: () => getAssistantMessageLinkTargets(this),
			obfuscator: () => {
				const view = this.viewSession;
				return isLocalAgentSession(view) ? view.obfuscator : undefined;
			},
			openSpotlight: (spotlight, reduced) => void this.#showSpotlightSheet(spotlight, reduced),
			onAssistantAction: (act, message, copyText) => this.#onTranscriptAction(act, message, copyText),
			messages: this.#messageEnv,
		});
		// Transcript images without a file of their own link to a blob copy of their bytes.
		this.#disposeImageBlobWriter = setImageBlobWriter((data, options) =>
			this.viewSession.sessionManager.putBlobSync(data, options),
		);
		this.#disposeInlineImageLimits = followInlineImageLimits(() => this.shell.size().rows);
		this.#tray = new TrayFeed(
			{
				input: () => {
					// A collab guest's registry mirrors the host's session: every agent in it is the session's.
					const root = this.collabGuest ? undefined : this.sessionManager.getSessionFile();
					return collectTrayInput({
						observers: this.#observerRegistry,
						refs: getRunningSubagentBadgeRegistry(this.collabGuest, AgentRegistry.global())
							.list()
							.filter(ref => isSessionTreeRef(ref, root)),
						manager: this.session.asyncJobManager,
						snapshot: () => this.session.getAsyncJobSnapshot({ recentLimit: Number.POSITIVE_INFINITY }),
						irc: IrcBus.existing(),
						showAgents: cfgDisplayPinnedAgents.get(settings) !== "off",
						canFocus: this.collabGuest === undefined,
						reviving: this.#trayReviving,
					});
				},
				main: () => this.#trayMain.state(id => runsInlineAgent(this.#observerRegistry.getSessions(), id)),
				focusAgent: id => {
					this.focusAgentSession(id).catch((error: unknown) => this.showError(errorMessage(error)));
				},
				showAgentHub: () => this.showAgentHub(),
				showJobsSheet: selected => this.showJobsSheet(selected),
				sheetJobs: () => new Set(this.#jobsSheetSessions().flatMap(session => this.#sheetJobIds(session))),
				steer: id => this.#steerAgent(id),
				stopTurn: id => this.#stopTrayTurn(id),
				killAgent: id => this.#killTrayAgent(id),
				retryAgent: (id, why) => this.#retryTrayAgent(id, why),
				retryJob: id => this.#retryTrayJob(id),
				cancelJob: id => {
					this.session.cancelAsyncJob(id);
				},
				openThread: ref => {
					this.#fleet.open(ref);
				},
				canOpenThread: ref => this.#fleet.canOpen(ref),
				showTape: open => this.#showTapeSheet(open),
			},
			this.hud.tray,
		);
		this.#eventBusUnsubscribers.push(() => {
			this.#releaseTray();
			this.#tray.dispose();
		});
		this.hud.pills.onOpenAgents = () => this.showAgentHub();
		this.hud.pills.onOpenJobs = () => this.showJobsSheet();
		this.hud.jobs.onOpen = id => this.showJobsSheet(id);
		this.hud.jobs.onCancel = id => this.session.cancelAsyncJob(id);
		this.hud.subagents.onFocus = id => this.#focusSubagentFromHud(id);
		this.hud.subagents.onToggle = () => this.#togglePinnedHudExpanded();
		this.hud.queue.onEdit = () => this.handleDequeue();

		this.#display.toolActivity.set(cfgDisplayToolActivity.get(settings));
		this.#display.proseOnlyThinking.set(cfgProseOnlyThinking.get(settings));
		this.#display.expandThinkingBlocks.set(cfgExpandThinkingBlocks.get(settings));
		this.#syncTranscriptDisplaySettings();
		this.#applyAutoGraphSetting();

		const composer = this.composer;
		// Enter waits for init: a submission before the pipeline exists would clear the draft into nowhere.
		if (!this.isInitialized) composer.setDisableSubmit(true);
		this.#wordCompletion.setMethod(cfgSpellingAutocomplete.get(this.settings));
		composer.setWordCompletion(this.#wordCompletion);
		this.#syncEditorMaxHeight();
		this.#effect(() => {
			const { rows } = this.shell.size();
			this.shell.native();
			// Tern lays figures out itself: its rasters keep their full size.
			const figureRows = nativeRendering() ? undefined : computeFigureMaxRows(rows);
			untrack(() => {
				this.#display.figureRows.set(figureRows);
				this.#syncEditorMaxHeight();
				this.hud.todo.short.set(rows < TODO_COMPACT_ROWS);
				this.hud.deferred.maxRows.set(deferredMaxRows(rows));
			});
		});
		// A chip appearing or leaving changes the terminal attachment band's height: re-reserve the editor's rows.
		this.#effect(() => {
			this.composer.chipsBandRows();
			untrack(() => this.#syncEditorMaxHeight());
		});
		try {
			this.historyStorage = HistoryStorage.open();
			const storage = this.historyStorage;
			composer.setHistory(
				storage.getRecent(100).map(entry => entry.prompt),
				text => {
					storage.add(text, getProjectDir()).catch(error => {
						logger.error("HistoryStorage add failed", { error: String(error) });
					});
				},
			);
			storage.setSessionResolver(() => this.sessionManager.getSessionId());
			storage.setAddListener(syncTextPrediction);
			storage.setErrorListener(() => {
				this.showWarning("Prompt history could not be saved; this prompt may be unavailable after restart.");
			});
		} catch (error) {
			logger.warn("History storage unavailable", { error: String(error) });
		}

		if (this.mcpManager) {
			this.#eventBusUnsubscribers.push(
				this.mcpManager.addNotificationListener((serverName, method) => {
					if (serverName === "ide" && method === "selection_changed") this.statusLine.refresh();
				}),
			);
		}
		this.#pendingSlashCommands = this.#buildPendingSlashCommands();

		this.#uiHelpers = new UiHelpers(this);
		this.#btwController = new BtwController(this);
		this.#tanCommandController = new TanCommandController(this);
		this.#omfgController = new OmfgController(this);
		this.#cleanseController = new CleanseCommandController(this);
		this.#extensionUiController = new ExtensionUiController(this);
		this.#eventController = new EventController(this);
		this.#commandController = new CommandController(this);
		this.#todoCommandController = new TodoCommandController(this);
		this.#liveCommandController = new LiveCommandController(this);
		this.#selectorController = new SelectorController(this);
		this.#focusController = new SessionFocusController(this);
		// Through the setter: the blocks read the synced signal, and its effective value needs the view session.
		this.hideThinkingBlock = cfgHideThinkingBlock.get(settings);
		this.#inputController = new InputController(this);
		this.collabController = new CollabController(this);
		this.session.setPromptDropped?.(prompt => this.restoreDroppedPrompt(prompt));
		this.#observerRegistry = new SessionObserverRegistry();
		this.session.attachSubagentObservers(this.#observerRegistry);
		const observers = this.#observerRegistry;
		this.#fleet = new FleetThreads({
			items: this.hud.tray.items,
			fleetJobs: this.hud.tray.jobs,
			observers: {
				getSession: id => observers.getSession(id),
				onChange: listener => observers.onChange(() => listener()),
			},
			jobs: () => this.session.asyncJobManager,
			transcript: this.shell.transcript.shownBlocks,
			toolCall: block => {
				const entry = this.#presenter.transcriptEntry(block);
				return entry?.kind === "tool" ? entry.tool.call : undefined;
			},
			receipts: () => this.drawsFleetReceipts(),
			record: row => this.#recordFleetRow(row),
			openableMentions: (refs, canOpenThread) => this.#tray.openableMentions(refs, canOpenThread),
			act: (act, ref) => this.#tray.act(act, ref),
			isTangent: id => this.#tangents.knows(id),
			now: () => Date.now(),
		});
		this.#eventBusUnsubscribers.push(() => this.#fleet.dispose());
		this.#tangents = new TangentFeed(
			{
				jobs: () => this.session.asyncJobManager,
				observers,
				revive: id => AgentLifecycleManager.global().ensureLive(id),
				send: (id, text, images, richText) => this.sendToAgent(id, text, images, richText),
				open: id => void this.focusAgentSession(id),
				cancelJob: id => this.session.cancelAsyncJob(id),
				trayAct: (act, id) => this.#tray.act(act, id),
				record: details =>
					this.#recordFleetRow({ customType: TAN_RESULT_MESSAGE_TYPE, content: details.work, details }),
				copy: text =>
					void copyToClipboard(replaceTabs(text).trim()).then(
						() => this.showStatus("Copied the tangent's report to clipboard", feedback.receipt),
						(error: unknown) => this.showError(error instanceof Error ? error.message : String(error)),
					),
			},
			this.hud.tangents,
		);
		this.#eventBusUnsubscribers.push(() => this.#tangents.dispose());
		// A draft that starts with an agent's mention shows (and goes to) that agent.
		this.composer.setAddressee(id => (this.isAddressable(id) ? this.#fleet.addressee(id) : undefined));
		this.#effect(() => this.composer.setPlaceholder(this.#composerHint()));
		this.#effect(() => this.composer.setNativePlaceholder(this.#nativeComposerPlaceholder()));
		// A `/btw` note or a draft skipping the waiting ask changes the composer's role and chip.
		this.#effect(() => {
			this.#btwController.isFocused();
			this.#tangents.focused();
			this.#extensionUiController.composerAsk();
			untrack(() => this.syncComposerState());
		});
		// Keep the last turn's time while idle. The composer already has the last rate.
		// Also tracks cache-expiry / idle-timeout edges so a pending cold-resume compaction chip appears on time.
		this.#effect(() => {
			this.statusLine.facts();
			const working = this.hud.status.row()?.kind === "working";
			const timerMs = working ? undefined : untrack(() => this.#workingTimerMs());
			untrack(() => {
				this.hud.status.idleTrailer.set(working ? undefined : this.#workingTitleAndTimer(timerMs));
				this.hud.status.idleTimerMs.set(timerMs);
				this.syncComposerState();
			});
		});
		this.composer.setPredictions({
			choices: () => this.#eventController.composerPrediction.choices,
			shown: () => this.#eventController.composerPrediction.shown(),
			accepted: rank => this.#eventController.composerPrediction.accepted(rank),
		});
		// Reads the viewed session through the focus controller: after every controller exists.
		this.#attachStatusLine();
		const syncDictation = (enabled: boolean): void =>
			this.#frame.dictation.set(enabled ? (this.#sttController?.state ?? "idle") : undefined);
		syncDictation(cfgSttEnabled.get(settings));
		this.#eventBusUnsubscribers.push(cfgSttEnabled.listen(settings, syncDictation));
	}

	#attachStatusLine(): void {
		const showRate = signal(cfgComposerTokenRate.get(settings));
		this.#eventBusUnsubscribers.push(
			cfgComposerTokenRate.listen(settings, on => {
				showRate.set(on);
				this.#renderSubagentList();
			}),
		);
		const showProviderIcon = signal(cfgComposerProviderIcon.get(settings));
		this.#eventBusUnsubscribers.push(cfgComposerProviderIcon.listen(settings, on => showProviderIcon.set(on)));
		const showUsage = () => void this.handleUsageCommand();
		let choices: { session: AgentViewSession; model?: Model; levels: readonly string[] } | undefined;
		this.#frame.setStatusLine(this.statusLine, {
			effortLevels: () => {
				// Status facts update every token. Only a new model or viewed session changes the menu.
				this.statusLine.facts();
				const session = this.viewSession;
				const model = session.model;
				if (choices?.session !== session || choices.model !== model) {
					choices = { session, model, levels: session.getAvailableEffortSelectors() };
				}
				return choices.levels;
			},
			actions: {
				"status.model": () => this.showModelSelector({ temporaryOnly: true }),
				"status.context": () => void this.handleContextCommand(),
				"status.git": () => this.showGitUi(),
				"status.cost": showUsage,
				"status.usage": showUsage,
				"status.cache": () => void this.handleSessionCommand(),
				"status.path": () => openPath(this.sessionManager.getCwd()),
				"status.tree": () => void this.showTreeSelector(),
				"thinking.cycle": () => this.#inputController.cycleThinkingFromComposer(),
				"thinking.set": value => this.#inputController.setThinkingFromComposer(value),
				"session.move": dir => void this.handleMoveCommand(dir),
				"dictation.toggle": () => void this.#toggleComposerDictation(),
			},
			rate: () => (showRate() ? this.statusLine.composerRate() : undefined),
			providerIcon: showProviderIcon,
		});
	}

	/**
	 * Cache the status bar a fresh session here starts with, for the next launch's first frame. Written once per
	 * launch from persisted config: prepaint runs only for launches without model flags, so `--model` overrides,
	 * session-only switches and a focused agent's facts stay out of it.
	 */
	#predictStatusForNextLaunch(): void {
		const cache = sharedStartupCache();
		if (!cache) return;
		const roles = {
			getModelRole: (role: string) =>
				this.settings.getProjectModelRole(role) ?? this.settings.getGlobalModelRole(role),
		};
		const role = resolveModelRoleValue(roles.getModelRole("default"), this.session.modelRegistry.getAvailable(), {
			settings: this.settings,
			roleLookup: roles,
		});
		const model = role.model;
		// Without a resolvable default the next launch picks a fallback: keep the previous prediction.
		if (!model) return;
		const project = getProjectDir();
		// A fresh session's occupancy (system prompt and tools); a resumed one keeps the last fresh reading.
		const tokens =
			this.session.messages.length === 0
				? this.session.getContextUsage()?.tokens
				: cache.read(project).status?.facts.context.tokens;
		if (tokens === undefined) return;
		const contextWindow = model.contextWindow ?? 0;
		const thinking = newSessionThinkingLevel(
			model,
			role.explicitThinkingLevel ? role.thinkingLevel : undefined,
			parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(this.settings)),
		);
		const thinkingLevel = resolveConfiguredThinkingLevel(model, thinking);
		const fastTier = this.session.configuredFastTier(model);
		const autoCompact = this.session.autoCompactionEnabled;
		const compaction = autoCompact
			? statusLineHost.computeCompactionBoundaries(this.session, contextWindow, model)
			: null;
		const profile = getActiveProfile();
		cache.writeStatus(
			project,
			{
				settings: statusLineHost.getSettings(),
				facts: {
					model: statusModel(model),
					...(thinkingLevel ? { thinkingLevel } : {}),
					...(thinking === AUTO_THINKING ? { autoThinking: true } : {}),
					...(fastTier ? { fastTier } : {}),
					...(compaction ? { compaction } : {}),
					...(profile ? { profile } : {}),
					usingSubscription: this.session.modelRegistry.isUsingSubscription(model),
					autoCompact,
					context: {
						tokens,
						window: contextWindow,
						percent: contextWindow > 0 ? (tokens / contextWindow) * 100 : null,
					},
				},
			},
			// A project-scoped default must not become every other folder's first frame.
			{ local: this.settings.getProjectModelRole("default") !== undefined },
		);
	}

	/** Run `fn` as an effect owned by this mode (disposed at stop). */
	#effect(fn: () => void): void {
		createRoot(dispose => {
			effect(fn);
			this.#eventBusUnsubscribers.push(dispose);
		});
	}

	async #startShell(clearHistory: boolean): Promise<void> {
		await this.#frame.start({ clearHistory, resizeScrollback: cfgTuiResizeScrollback.get(this.settings) });
	}

	/** The terminal renderer's presented frames, for `/record` and the live stream (none natively). */
	#frameSource(): StreamFrameSource {
		return {
			size: () => untrack(this.shell.size),
			onFrame: listener => this.shell.host?.onFrame(listener) ?? (() => {}),
			current: () => this.#lastFrame,
		};
	}

	#syncFrameSettings(): void {
		this.#frame.frameInterval.set(1000 / cfgTuiMaxFps.get(this.settings));
		const motion = cfgMotionResolved.get(this.settings);
		this.#frame.spinnerInterval.set(motion.spinnerInterval);
		this.#frame.reduceMotion.set(!motion.effects);
		this.#frame.screen.set(cfgTuiScreen.get(this.settings));
		this.#frame.pinComposerBottom.set(cfgTuiPinComposerBottom.get(this.settings));
		this.#frame.completeScrollback.set(cfgTuiCompleteScrollback.get(this.settings));
		this.#frame.streamingScrollback.set(cfgDisplayStreamingScrollback.get(this.settings));
		this.#frame.copyOnSelect.set(cfgTuiCopyOnSelect.get(this.settings));
		this.#frame.wheelLines.set(cfgTuiWheelLines.get(this.settings));
		this.#frame.scrollbar.set(cfgTuiScrollbar.get(this.settings));
		this.#frame.exitTranscript.set(cfgTuiExitTranscript.get(this.settings));
		this.#frame.fullscreenMouse.set(cfgTuiFullscreenMouse.get(this.settings));
		const hyperlinks = cfgTuiHyperlinks.get(this.settings);
		this.#frame.hyperlinks.set(hyperlinks === "off" ? false : hyperlinks === "always" ? true : undefined);
		this.#frame.textSizing.set(cfgTuiTextSizing.get(this.settings));
	}

	/** Follow the started host: terminal appearance, mouse, link routing, the tray, frame settings. */
	#bindShellHost(): void {
		this.#eventBusUnsubscribers.push(cfgTuiMaxFps.listen(this.settings, () => this.#syncFrameSettings()));
		this.shell.transcript.onSelect = href => this.#onTranscriptSelect(href);
		// Fleet buttons (an unfolded agent's, a job thread's, a receipt's, a wait tile) act on their item.
		this.shell.transcript.onAction = (act, value) => {
			if (act.startsWith(SUBAGENT_FOCUS_ACT)) void this.focusAgentSession(act.slice(SUBAGENT_FOCUS_ACT.length));
			else this.#onFleetAction(act, value);
		};
		const host = this.shell.host;
		if (!host) return;
		this.#eventBusUnsubscribers.push(startTerminalDirectoryReporting(this.settings, host.driver));
		host.driver.images.setBudget(cfgTuiMaxInlineImages.get(this.settings));
		const updateFigureCell = (): void => {
			const caps = host.driver.capabilities;
			const next = caps.images ? layoutCell(caps.cell ?? DEFAULT_FIGURE_CELL, caps.cellAspect) : undefined;
			const current = this.#display.figureCell.peek();
			if (current?.w !== next?.w || current?.h !== next?.h) this.#display.figureCell.set(next);
		};
		updateFigureCell();
		// A confirmed Glyph Protocol handshake upgrades the unconfigured `unicode` preset to `nerd` for this
		// session only (the setting travels to terminals where it would show tofu).
		const upgradeGlyphs = (): void => {
			if (
				!host.driver.capabilities.glyphs ||
				cfgSymbolPreset.provenance(settings) !== "default" ||
				currentTheme().symbols.preset !== "unicode"
			)
				return;
			void setSymbolPreset("nerd");
		};
		upgradeGlyphs();
		this.#eventBusUnsubscribers.push(
			host.driver.onCapabilities(upgradeGlyphs),
			host.driver.onCapabilities(updateFigureCell),
			followTerminal(host.driver),
			host.onFrame(frame => (this.#lastFrame = frame)),
		);
		// A palette change Ctrl+L's appearance query reveals recolors the replayed history too.
		this.#effect(() => {
			currentTheme();
			if (Date.now() > this.#appearanceRefreshDeadline) return;
			this.#appearanceRefreshDeadline = 0;
			untrack(() => this.shell.host?.replayHistory());
		});
		this.shell.setInlineMouse(this.#mouseCapture ? "any" : "off");
		// Tern routes link clicks itself: follow it as it comes and goes.
		this.#effect(() => {
			this.shell.native();
			untrack(() => this.syncExtensionLinks());
		});
		// Tern draws the tray itself, and drops `tray` from its features while it cannot (its Agents tray
		// turned off, a Tern too old for the tray attached): follow it as it comes and goes, so cards that
		// settled meanwhile are rebuilt when it is back.
		this.#effect(() => {
			this.#trayShown();
			untrack(() => this.#syncTrayHost());
		});
		// A Tern that predates the job lines (or has such a window attached) leaves `jobs` out of its features.
		this.#effect(() => {
			this.hud.jobs.hosted.set(!this.shell.native() || this.shell.host?.feature("jobs") === true);
		});
		// Tern reads and shows this session's checkout itself: nothing to read here while it does.
		this.#effect(() => {
			const homed = this.shell.native() && this.shell.host?.checkoutShown() === true;
			untrack(() => this.statusLine.setCheckoutHomed(homed));
		});
		this.#probeProgramStatus();
	}

	/** Ask whether the terminal keeps OSC 7501 program-status records; multiplexer panes are not asked (they leak replies). */
	#probeProgramStatus(): void {
		const driver = this.shell.host?.driver;
		if (!driver || insideMultiplexer(Bun.env)) return;
		const stop = this.interceptInput(event => {
			if (event.type !== "osc" || !event.raw.startsWith("\x1b]7501;")) return false;
			stop();
			const fields = /^\x1b\]7501;\?((?::[^\x07\x1b]*)?)(?:\x07|\x1b\\)$/u.exec(event.raw)?.[1];
			if (fields === undefined) return true;
			let states: string[] | undefined;
			for (const pair of fields.split(":")) {
				const eq = pair.indexOf("=");
				if (eq !== -1 && pair.slice(0, eq).trim() === "states")
					states = pair
						.slice(eq + 1)
						.split(",")
						.map(state => state.trim());
			}
			setProgramStatusSupported(states === undefined || (states.includes("working") && states.includes("blocked")));
			return true;
		});
		this.#eventBusUnsubscribers.push(stop);
		driver.writeRaw("\x1b]7501;?\x1b\\");
	}

	#onTranscriptAction(act: string, message: AssistantMessage | undefined, copyText?: string): void {
		switch (act) {
			case "retry":
				void this.#inputController.handleRetry();
				return;
			case "switch-model":
				this.showModelSelector({ temporaryOnly: true });
				return;
			case "copy-answer":
			case "copy-error":
			case "copy-request":
				if (copyText) void this.#copyToClipboardWithStatus(copyText);
				return;
			case "restart-request":
				this.#inputController.restartRequest();
				return;
			case "open-raw-stream":
				void this.#openRawStream();
				return;
			case "edit-turn":
			case "retry-turn":
			case "rewind-turn":
			case "fork-turn":
				if (!message) return;
				void this.#selectorController.runTurnAction(act.slice(0, -"-turn".length) as TurnAct, {
					role: "assistant",
					at: message.timestamp,
				});
				return;
		}
	}

	#onPromptAction(act: string, prompt: SentPrompt): void {
		switch (act) {
			case "copy-message":
				void this.#inputController.copyRichText(prompt.richText, prompt.images).then(
					() => this.showStatus("Copied to clipboard", feedback.receipt),
					(error: unknown) => this.showWarning(`Copy failed: ${errorMessage(error)}`),
				);
				return;
			case "edit-turn":
			case "retry-turn":
			case "rewind-turn":
			case "fork-turn":
				void this.#selectorController.runTurnAction(
					act.slice(0, -"-turn".length) as TurnAct,
					{ role: "user", at: prompt.timestamp },
					this.#pendingSubmittedInput,
				);
		}
	}

	#focusSubagentFromHud(id: string): void {
		if (id === this.focusedAgentId) {
			// Reaffirming the current view is still the user's latest click.
			this.invalidatePendingFocus();
			return;
		}
		this.focusAgentSession(id).catch((error: unknown) => this.showWarning(errorMessage(error)));
	}

	#togglePinnedHudExpanded(): void {
		const expanded = this.#pinnedHudOverride ?? cfgDisplayPinnedAgents.get(settings) === "full";
		this.#pinnedHudOverride = !expanded;
		this.#renderSubagentList();
	}

	#handleJudgmentBatchProgress(progress: JudgmentBatchProgress): void {
		const judgments = this.hud.progress.judgments;
		const pendingClear = this.#judgmentBatchProgressClearTimers.get(progress.id);
		if (pendingClear) {
			clearTimeout(pendingClear);
			this.#judgmentBatchProgressClearTimers.delete(progress.id);
		}
		judgments.update(progress);
		if (!progress.running) {
			const timer = setTimeout(() => {
				this.#judgmentBatchProgressClearTimers.delete(progress.id);
				judgments.delete(progress.id);
			}, JUDGMENT_BATCH_PROGRESS_RETAIN_MS);
			timer.unref?.();
			this.#judgmentBatchProgressClearTimers.set(progress.id, timer);
		}
	}

	#clearJudgmentBatchProgress(): void {
		for (const timer of this.#judgmentBatchProgressClearTimers.values()) clearTimeout(timer);
		this.#judgmentBatchProgressClearTimers.clear();
		this.hud.progress.judgments.clear();
	}

	#handleMcpConnectionStatusEvent(event: McpConnectionStatusEvent): void {
		if (cfgStartupQuiet.get(this.settings)) return;
		const status = this.#mcpStatus;
		if (event.type === "connecting") {
			status.clear();
			for (const serverName of event.serverNames) status.set(serverName, "pending");
		} else if (event.type === "failed") {
			status.set(event.serverName, {
				serverName: event.serverName,
				error: event.error,
				sourcePath: event.sourcePath,
			});
		} else if (event.type === "disconnected") {
			status.delete(event.serverName);
		} else {
			status.set(event.serverName, event.type === "connected" ? "connected" : "pending");
		}
		const entries = [...status];
		const named = (state: "pending" | "connected"): string[] =>
			entries.filter(([, value]) => value === state).map(([serverName]) => serverName);
		const message = formatMCPConnectionStatusMessage({
			pendingServers: named("pending"),
			connectedServers: named("connected"),
			failedServers: entries.flatMap(([, value]) => (typeof value === "object" ? [value] : [])),
		});
		if (message) {
			this.showStatus(message, { key: "mcp-status" });
		} else if (this.#uiHelpers.clearKeyedStatus("mcp-status") === "retired") {
			this.showStatus("MCP connections cancelled.", { kind: "state", key: "mcp-status" });
		}
	}

	playWelcomeIntro(): void {
		this.#frame.playWelcomeIntro();
	}

	async init(options: InteractiveModeInitOptions = {}): Promise<void> {
		if (this.isInitialized) return;
		// Picker and composer marks show this session's models.yml icons, not another registry's.
		showProviderIconsFrom(this.session.modelRegistry.modelsConfigPath());
		if (options.suppressWelcomeIntro) this.#frame.welcome.skipIntro();
		this.#idleMaintenanceActivity.scheduledTurn = target =>
			target === this.session &&
			(this.#goalContinuationTimer !== undefined ||
				this.#pendingGoalContinuationTurns > 0 ||
				this.#loopAutoSubmitTimer !== undefined ||
				this.#pendingLoopIterations > 0);
		this.#idleMaintenanceActivity.presentRecap = recap => this.#eventController.presentIdleRecap(recap);
		this.syncIdleMaintenanceView();

		// A previous stop left the old lifetime aborted; queued approvals must prompt on a live signal.
		this.#dialogLifetime.abort();
		this.#dialogLifetime = new AbortController();

		this.keybindings = logger.time("InteractiveMode.init:keybindings", () => KeybindingsManager.create());
		// Before first paint, so hints the user already learned never flash on.
		await logger.time("InteractiveMode.init:hintUsage", () => hintUsage.load());

		// Signals and uncaught exceptions share Ctrl+C's promise-memoized teardown: save the draft, dispose the
		// session (session_shutdown, async jobs, kernels) instead of orphaning processes (#4080).
		this.#signalTeardown = createSessionTeardown({
			getDraftText: () => richTextToPlainCopy(obfuscateRichText(this.composer.richText(), this.session.obfuscator)),
			beginDispose: () => {
				this.#closeAttempt?.abort();
				this.session.beginDispose();
				this.statusLine.dispose();
			},
			saveDraft: text => this.sessionManager.saveDraft(text),
			disposeSession: async reason => {
				await this.#btwController.dispose();
				await this.session.dispose({
					mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS,
					reason,
				});
			},
		});
		// Forward the postmortem reason so `session_exit` records the real trigger (this runs before the
		// session's own recorder: postmortem callbacks run in reverse registration order).
		this.#cleanupUnsubscribe = postmortem.register("session-teardown", reason => this.#signalTeardown!(reason));

		// Process-global consent gate (subagents resolve through it); `Settings.instance` persists the decision to disk.
		setAutoQaConsentHandler(
			grievance => this.session.waitForUser(() => this.#promptAutoQaConsent(grievance)),
			Settings.instance,
		);
		// cfg:// writes are confirmed here; this session's changes get the settings panel's side effects.
		setCfgApprovalHost({
			// A timed prompt settles on its own, so it stays agent time like a timed `ask`.
			approve: (request, options) =>
				askTimeoutMs(this.session.settings) === undefined
					? this.session.waitForUser(() => this.#promptCfgChange(request, options?.signal))
					: this.#promptCfgChange(request, options?.signal),
			applied: change => {
				if (change.settings !== this.session.settings) return;
				this.#selectorController.handleSettingChange(change.path, change.value);
			},
			persistentSettings: Settings.instance,
		});

		await logger.time(
			"InteractiveMode.init:slashCommands",
			this.refreshSlashCommandState.bind(this),
			getProjectDir(),
			this.session.slashCommands,
		);

		if (cfgStartupQuiet.get(settings)) this.#frame.hideWelcome();
		else this.#frame.showWelcome();
		this.#frame.welcome.version.set(this.#version);
		this.#syncHeaderExtras();
		this.syncComposerShape();
		this.#effect(() => this.composer.setFaint(this.#extensionUiController.askHoldsKeys()));

		this.#inputController.setupKeyHandlers();
		this.#inputController.setupEditorSubmitHandler();
		this.#frame.releaseStartupInput({ replay: true });
		if (this.#eventBus) {
			this.#observerRegistry.subscribeToEventBus(this.#eventBus, this.#subagentEventBus ?? this.#eventBus);
		}
		this.#observerRegistry.setMainSession(this.sessionManager.getSessionFile() ?? undefined);
		this.syncRunningSubagentBadge();
		this.#observerRegistry.onChange(() => this.#scheduleObserverUiSync());
		// Resuming from `/pause` repaints so elapsed markers catch up immediately.
		this.#eventBusUnsubscribers.push(
			agentPauseGate.onChange(() => {
				if (!cfgDisplaySubagentLivePreview.get(settings)) return;
				this.#renderSubagentList();
			}),
		);

		await logger.time("InteractiveMode.init:todos", () => this.#loadTodoList());

		this.#syncFrameSettings();
		if (!this.#ownsStartedUi) {
			await this.#startShell(options.clearInitialTerminalHistory === true);
			this.#ownsStartedUi = true;
		}
		this.#bindShellHost();
		this.#eventBusUnsubscribers.push(
			this.shell.onTerminalState(started => {
				if (started) this.#inputController.enableEnhancedPaste();
				else this.#inputController.disableEnhancedPaste();
			}),
		);
		pushTerminalTitle();
		this.#ownsTerminalChrome = true;
		// The one path that releases the teardown latch: a late title write after shutdown cannot reach the parent tab.
		initTerminalTitleState();
		setTerminalTitleStateEnabled(cfgTuiTitleState.get(this.settings));
		setTerminalTitleSpinnerStyle(cfgTuiTitleSpinner.get(this.settings));
		setTerminalTitlePrefix(cfgTuiTitlePrefix.get(this.settings));
		setTerminalTitleSpinnerInterval(cfgMotionResolved.get(this.settings).titleSpinnerInterval);
		initProgramStatus({ startupRun: options.startupRun });
		setProgramStatusEnabled(cfgTerminalProgramStatus.get(this.settings));
		this.#probeProgramStatus();
		initProgramResume({
			sessionFile: () => (this.sessionManager.isSessionOnDisk() ? this.sessionManager.getSessionFile() : undefined),
			cwd: () => this.sessionManager.getCwd(),
		});
		setTerminalSessionSource({
			file: () => this.sessionManager.getSessionFile(),
			cwd: () => this.sessionManager.getCwd(),
		});
		setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
		this.#applyVimModeSetting();
		this.#syncVimStatus();
		void this.#syncSessionPinned();
		// Single side-effect point for title changes; registered before the init steps that can rename.
		this.#eventBusUnsubscribers.push(
			this.sessionManager.onPersistenceError(error => {
				const detail = truncateToWidth(
					replaceTabs(sanitizeText(error.message)).replace(/[\r\n]+/g, " "),
					TRUNCATE_LENGTHS.LINE,
				);
				this.showWarning(
					`Session persistence failed: ${detail}. Unsaved entries remain in memory; persistence will retry on the next entry.`,
				);
			}),
			this.sessionManager.onPersistenceNotice(notice => this.showWarning(formatPersistenceNotice(notice))),
			this.sessionManager.onSessionNameChanged(() => {
				setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
				this.#handleSessionAccentInputsChanged();
			}),
			// Fork and branch adopt a new session file without retitling.
			this.session.registerSessionChangeCallback(() => {
				reportTernSession();
				void this.#syncSessionPinned();
			}),
		);
		this.#syncEditorMaxHeight();
		this.isInitialized = true;

		const streamCwd = this.sessionManager.getCwd();
		this.#streamPublisher =
			(await StreamPublisher.connectLazy({
				cwd: streamCwd,
				sessionId: this.sessionManager.getSessionId(),
				title: path.basename(streamCwd),
				frames: this.#frameSource(),
				loadRedactor: () => StreamRedactor.load(streamCwd, cfgStreamRedactPatterns.get(this.settings)),
				onStatus: status => this.statusLine.setModes({ stream: status ?? undefined }),
				onChat: message => {
					const chat = truncateToWidth(
						replaceTabs(sanitizeText(`${message.name}: ${message.text}`)).replace(/[\r\n]+/g, " "),
						TRUNCATE_LENGTHS.LINE,
					);
					this.showStatus(chat);
				},
			})) ?? undefined;
		if (this.#streamPublisher) {
			// Only the newest `stream.redactPatterns` edit's load applies, however the async loads interleave.
			let redactorLoads = 0;
			this.#eventBusUnsubscribers.push(
				cfgStreamRedactPatterns.listen(this.settings, async patterns => {
					const load = ++redactorLoads;
					const redactor = await StreamRedactor.load(streamCwd, patterns);
					if (load === redactorLoads) this.#streamPublisher?.setRedactor(redactor);
				}),
			);
		}

		// Host before extension hooks run so a `session_start` dialog is retained for the first writer to join.
		if (options.autoStartCollab === true) this.collabController.autoStart();

		await logger.time("InteractiveMode.init:hooks", () => this.initHooksAndCustomTools());
		const extensionRunner = this.session.extensionRunner;
		if (extensionRunner) {
			const syncWidgets = () =>
				this.hud.widgets.setOwnerVisibility(owner => !extensionRunner.isExtensionSuspended(owner));
			syncWidgets();
			this.#eventBusUnsubscribers.push(
				extensionRunner.onSuspensionChange(() => {
					syncWidgets();
					this.#applyExtensionLinks();
					this.#redrawExtensionLinks();
					this.#syncTranscriptPresenters();
				}),
			);
		}
		this.#eventBusUnsubscribers.push(onTranscriptPresentersChanged(() => this.#syncTranscriptPresenters()));
		this.#applyTranscriptPresenters();

		this.session.setSessionBeforeSwitchReconciler?.(async () => {
			await this.#liveCommandController.stop();
			await this.#quiesceVibeForSessionSwitch();
			// While SessionManager still points at the source session: restore the
			// toolset a pending implementation review augmented and drop the review.
			// No entry is appended — the source file keeps its `impl_review` entry
			// for its own later resume.
			const implReview = this.session.getImplReviewState();
			if (implReview) {
				this.session.setPlanProposalHandler?.(null);
				this.session.clearImplReviewState();
				if (implReview.restoreTools) await this.session.setActiveToolsByName(implReview.restoreTools);
			}
		});
		this.session.setSessionSwitchReconciler?.(() => this.#reconcileModeFromSession({ preserveActiveGoal: true }));
		this.session.setSpawnHandler(request => this.#handleSpawnRequest(request));
		{
			// Readiness precedes the restored modes' broadcast: a `mode_changed` handler may act on them.
			using _hold = this.#holdModeChanges();
			await logger.time("InteractiveMode.init:reconcileMode", () => this.#reconcileModeFromSession());
			this.#modesRestored = true;
		}
		this.#eventBusUnsubscribers.push(cfgInboxEnabled.listen(this.settings, () => this.#syncSessionInbox()));
		this.#syncSessionInbox();

		// Brand-new sessions (no context, no explicit mode) may start in plan mode. Not part of the switch
		// reconciler: plan-approval handoffs and loop resets must never be dragged back into plan mode.
		await this.#applyPlanModeDefault();
		this.#applySpeckitAutoDefault(options.startupBlocker, options.spawnStart, options.speckitScope);

		// One-shot restore of the unsent draft; text typed during startup stays after it.
		try {
			const draft = await logger.time("InteractiveMode.init:draft", () => this.sessionManager.consumeDraft());
			if (draft) {
				const { composer } = this;
				composer.setRichText(
					[draft, composer.richText()],
					[...composer.pendingImages],
					[...composer.pendingImageLinks],
				);
				this.updateEditorBorderColor();
			}
		} catch (err) {
			logger.warn("Failed to restore session draft", { error: String(err) });
		}
		this.#eventController.composerPrediction.restore();

		this.#eventController.subscribeToAgent();

		this.#syncJobWidgetsListener();
		this.#eventBusUnsubscribers.push(() => {
			this.#jobWidgetsListener?.unsubscribe();
			this.#jobWidgetsListener = undefined;
			this.#jobSettleListener?.unsubscribe();
			this.#jobSettleListener = undefined;
			this.#jobLinesListener?.unsubscribe();
			this.#jobLinesListener = undefined;
			clearTimeout(this.#jobLinesSyncTimer);
			this.#jobLinesSyncTimer = undefined;
		});

		const publishesSpawnState = Boolean(
			(process.env.OMP_SPAWN_PARENT || process.env.OMP_PUBLISH_STATE) && process.env.ZMX_SESSION,
		);
		this.#eventBusUnsubscribers.push(this.#runScheduledPrompts());

		this.#eventBusUnsubscribers.push(
			this.session.subscribe(event => {
				this.#followTrayMain(event);
				if (event.type === "model_changed") this.session.prewarmModelConnection();
				if (event.type === "config_warnings_changed") this.#syncHeaderExtras();
				// A terminal provider failure is not a loop yield: resubmitting would only append turns.
				if (event.type === "agent_end") {
					const last = event.messages.findLast(message => message.role === "assistant");
					if (last?.stopReason === "error" && this.loopModeEnabled && this.loopPrompt) {
						this.pauseLoop();
					} else if (this.onInputCallback) {
						this.#scheduleLoopAutoSubmit();
					}
				}
				if (this.#loopFirstRunQueued && event.type === "message_start" && event.message.role === "user") {
					this.#loopFirstRunQueued = false;
					this.#loopRunStartedAt = Date.now();
				}
				void this.#handleGoalSessionEvent(event);
				this.#handleSpeckitSessionEvent(event);
				if (event.type === "message_start" && this.#spawnPreviousTools && isSpawnKickoff(event.message)) {
					this.#spawnKickoffSeen = true;
				}
				if (publishesSpawnState) this.#publishSpawnState(event);
			}),
			cfgLiveUiSettings.listen(this.settings, (next, previous) => this.#applyUiSettingChanges(next, previous)),
		);
		// A child with no start prompt is idle now, at turn 0. Its outside caller sends nothing before the first `oa-state`.
		if (!options.spawnStart && publishesSpawnState) {
			this.#spawnStatePublish = this.#spawnStatePublish.then(() => publishState("idle", undefined, 0));
		}
		this.#eventBusUnsubscribers.push(
			cfgModelRoles.listen(this.settings, () => this.#reapplyPlanModeModelOnRoleChange()),
			this.session.subscribeCommandMetadataChanged(() => {
				this.#pendingSlashCommands = this.#buildPendingSlashCommands();
				this.#rebuildSlashCommandAutocomplete(this.sessionManager.getCwd());
			}),
			onThemeChange(change => {
				this.composer.relabel();
				this.#refreshSlashCommandIcons();
				this.statusLine.refresh();
				this.updateEditorBorderColor();
				this.#warnThemeLoadError();
				// A committed theme swap replays history (not previews, not multiplexer panes).
				const replay = !change.ephemeral && !insideMultiplexer(Bun.env);
				// The header carries theme colors as text; a retired header block is only rebuilt with the replay.
				if (replay || !this.#headerBlocks.some(block => this.shell.transcript.retired(block)))
					this.#syncHeaderExtras();
				if (replay) this.shell.host?.replayHistory();
			}),
		);
		// These toggles rebuild the system prompt without an event: repaint the context figure behind the rebuild.
		const repaintAfterPromptRebuild = (): void =>
			queueMicrotask(() => {
				void this.session.runToolRegistryMutation(async () => {}).then(() => this.statusLine.refresh());
			});
		for (const cfg of [cfgComputerEnabled, cfgRatchetEnabled, cfgArchiveEnabled, cfgCommitEnabled]) {
			this.#eventBusUnsubscribers.push(cfg.listen(this.settings, repaintAfterPromptRebuild));
		}
		// The startup theme loaded before this listener existed.
		this.#warnThemeLoadError();
		// Config warnings and the symbol preset may have changed before their listeners existed.
		this.composer.relabel();
		this.#syncHeaderExtras();
		this.#refreshSlashCommandIcons();

		// Everything is wired: lift the bootstrap submit gate set in the constructor.
		this.composer.setDisableSubmit(false);
		this.#idleMaintenanceActivity.ready = true;
		if (!options.suppressWelcomeIntro) this.playWelcomeIntro();
		this.syncIdleMaintenanceView();
		this.syncComposerState();
		this.#scheduleStartupBackground(options.startupBackgroundWork);
	}

	#scheduleStartupBackground(work: (() => void) | undefined): void {
		this.#cancelStartupBackground?.();
		let lastInput = performance.now();
		const deadline = lastInput + STARTUP_BACKGROUND_MAX_DELAY_MS;
		const releaseInput = this.interceptInput(event => {
			if (event.type === "paste" || (event.type === "key" && event.key.kind !== "release")) {
				lastInput = performance.now();
			}
			return false;
		});
		let timer: NodeJS.Timeout;
		const cancel = () => {
			clearTimeout(timer);
			releaseInput();
			this.#cancelStartupBackground = undefined;
		};
		const run = (): void => {
			// Give pending input and its redraw priority, without starving discovery while typing.
			const remaining = Math.min(lastInput + STARTUP_BACKGROUND_QUIET_MS, deadline) - performance.now();
			if (remaining > 1) {
				timer = setTimeout(run, remaining).unref();
				return;
			}
			cancel();
			if (this.session.isDisposed) return;
			this.statusLine.finishStartup();
			this.#predictStatusForNextLaunch();
			work?.();
			this.composer.warmAutocomplete();
			this.session.prewarmModelConnection();
			if (!$env.PI_NO_TITLE && !this.sessionManager.getSessionName()) this.#inputController.prewarmTinyTitleModel();
			this.#selectorController
				.warmModelPicker(this.#dialogLifetime.signal)
				.catch(error => logger.warn("Model picker prewarm failed", { error: String(error) }));
		};
		this.#cancelStartupBackground = cancel;
		timer = setTimeout(run, STARTUP_BACKGROUND_QUIET_MS).unref();
	}

	/** Picker icons follow the symbol preset; a preset switch rebuilds the picker. */
	#refreshSlashCommandIcons(): void {
		if (currentTheme().symbols.preset === this.#slashIconPreset) return;
		this.#rebuildSlashCommandAutocomplete(this.sessionManager.getCwd());
	}

	/** Builtin, extension, custom, and `/skill:<name>` commands derived from live session state. */
	#buildPendingSlashCommands(): SlashCommand[] {
		this.#slashIconPreset = currentTheme().symbols.preset;
		const builtinCommands: SlashCommand[] = buildTuiBuiltinSlashCommands(
			{ ctx: this },
			(name, argument) => void this.#inputController.runInlineBuiltin(name, argument),
		).map(cmd => ({
			...cmd,
			...slashIconFields(cmd.icon ?? "action"),
		}));
		const hookCommands: SlashCommand[] = (
			this.session.extensionRunner?.getRegisteredCommands(BUILTIN_SLASH_COMMAND_RESERVED_NAMES) ?? []
		).map(cmd => ({
			name: cmd.name,
			description: cmd.description ?? "(hook command)",
			...slashIconFields("extension"),
			getArgumentCompletions: cmd.getArgumentCompletions,
		}));
		const customCommands: SlashCommand[] = this.session.customCommands.map(loaded => {
			const complete = loaded.command.getArgumentCompletions?.bind(loaded.command);
			return {
				name: loaded.command.name,
				description: `${loaded.command.description} (${loaded.source})`,
				...slashIconFields(loaded.path.startsWith("mcp:") ? "mcp" : "prompt"),
				getArgumentCompletions: complete && (prefix => complete(prefix, this.sessionManager.getCwd())),
			};
		});
		this.skillCommands.clear();
		const skillCommandList: SlashCommand[] = [];
		if (this.session.skillsSettings?.enableSkillCommands !== false) {
			const icon = slashIconFields("skill");
			for (const skill of this.session.skills) {
				const name = `skill:${skill.name}`;
				this.skillCommands.set(name, skill);
				skillCommandList.push({ name, description: skill.description, ...icon });
			}
		}
		return [...builtinCommands, ...hookCommands, ...customCommands, ...skillCommandList];
	}

	/** Reload session skills; the session's command-metadata notification rebuilds the picker. */
	async refreshSkillState(): Promise<void> {
		await this.session.refreshSkills();
	}

	/** Reload slash commands and autocomplete for `cwd`; `preloaded` reuses discovery the session already ran. */
	async refreshSlashCommandState(cwd?: string, preloaded?: ReadonlyArray<FileSlashCommand>): Promise<void> {
		const basePath = cwd ?? this.sessionManager.getCwd();
		const fileCommands = preloaded
			? [...preloaded]
			: await loadSlashCommands({ cwd: basePath, extensionRoots: this.session.effectiveExtensionRoots });
		this.session.setSlashCommands(fileCommands);
		this.#rebuildSlashCommandAutocomplete(basePath);
	}

	/** Rebuild slash-command autocomplete from the pending commands, file commands and prompt templates. */
	#rebuildSlashCommandAutocomplete(basePath: string): void {
		if (currentTheme().symbols.preset !== this.#slashIconPreset)
			this.#pendingSlashCommands = this.#buildPendingSlashCommands();
		const fileCommands = this.session.slashCommands;
		this.fileSlashCommands = new Set(fileCommands.map(cmd => cmd.name));
		const promptIcon = slashIconFields("prompt");
		const fileSlashCommands: SlashCommand[] = fileCommands.map(cmd => {
			const argumentHint = cmd.argumentHint ? replaceTabs(cmd.argumentHint).replace(/[\r\n]+/g, " ") : undefined;
			return {
				name: cmd.name,
				description: cmd.description,
				...promptIcon,
				argumentHint,
				getInlineHint: argumentHint ? buildStaticInlineHint(argumentHint) : undefined,
			};
		});
		// Commands and aliases resolve before template expansion: skip templates any command token shadows.
		const commands = [...this.#pendingSlashCommands, ...fileSlashCommands];
		const reservedNames = new Set(commands.flatMap(command => [command.name, ...(command.aliases ?? [])]));
		const promptTemplateCommands: SlashCommand[] = this.session.promptTemplates
			.filter(template => !reservedNames.has(template.name))
			.map(template => ({ name: template.name, description: template.description, ...promptIcon }));
		this.#baseAutocompleteProvider = this.#inputController.createAutocompleteProvider(
			[...commands, ...promptTemplateCommands],
			basePath,
		);
		this.#applyAutocompleteProvider();
	}

	/** The built-in provider wrapped by each extension factory in order; a broken factory is skipped. */
	#applyAutocompleteProvider(): void {
		const base = this.#baseAutocompleteProvider;
		if (!base) return;
		let provider = base;
		for (const factory of this.#autocompleteProviderFactories) {
			try {
				const wrapped = factory(provider);
				if (
					wrapped &&
					typeof wrapped.getSuggestions === "function" &&
					typeof wrapped.applyCompletion === "function"
				) {
					provider = wrapped;
				} else {
					logger.warn("Extension autocomplete provider factory returned an invalid provider; skipping it");
				}
			} catch (error) {
				logger.warn("Extension autocomplete provider factory threw; skipping it", { error: String(error) });
			}
		}
		this.composer.setAutocomplete(provider);
	}

	/** Stack extension autocomplete behavior on top of the built-in editor provider (#4919). */
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void {
		this.#autocompleteProviderFactories.push(factory);
		this.#applyAutocompleteProvider();
	}

	/**
	 * Re-point the process and every cwd-derived cache at `newCwd` (the SessionManager's cwd must already
	 * reflect it). `false` means nothing was committed; `options.onWarning` runs at most once.
	 */
	async applyCwdChange(newCwd: string, options: CwdChangeOptions): Promise<boolean> {
		const previousCwd = getProjectDir();
		const cannotChange = (error: unknown): false => {
			this.showError(`Cannot change working directory to ${newCwd}: ${errorMessage(error)}`);
			return false;
		};
		try {
			setProjectDir(newCwd);
		} catch (error) {
			return cannotChange(error);
		}
		const scopedSettings = isSettingsInitialized() ? settings : undefined;
		const rescope = async (cwd: string, restore: boolean): Promise<void> => {
			const warning = await rescopeSessionToCwd(this.session, scopedSettings, cwd, { restore });
			if (warning) options.onWarning(warning);
		};
		try {
			await rescope(newCwd, options.restore === true);
		} catch (error) {
			// Undo the whole transition so `false` reliably means nothing was committed.
			this.sessionManager.setCwdWithoutRelocation(previousCwd);
			try {
				setProjectDir(previousCwd);
				await rescope(previousCwd, true);
			} catch (restoreError) {
				const actual = this.sessionManager.getCwd();
				try {
					setProjectDir(actual);
					await rescope(actual, true);
				} catch {}
				this.showError(
					`Failed to switch to ${newCwd} (${errorMessage(error)}), and restoring the previous workspace failed: ${errorMessage(restoreError)}`,
				);
				throw new Error(
					`Failed to restore workspace after failed switch to ${newCwd}: ${errorMessage(restoreError)} (workspace may be inconsistent at ${actual})`,
				);
			}
			return cannotChange(error);
		}
		setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
		this.statusLine.invalidateVcs();
		return true;
	}

	async getUserInput(): Promise<SubmittedUserInput> {
		if (this.session.getGoalModeState()?.mode === "exiting") {
			await this.#exitGoalMode({ reason: "completed", silent: true });
		}
		const { promise, resolve } = Promise.withResolvers<SubmittedUserInput>();
		this.onInputCallback = input => {
			this.onInputCallback = undefined;
			resolve(input);
		};
		this.#scheduleLoopAutoSubmit();
		this.#scheduleGoalContinuation();
		this.#armSpeckitTick();

		return await promise;
	}

	/** The prompt the loop may run now: none while the loop is off or paused. */
	get #runnableLoopPrompt(): string | undefined {
		return this.loopModeEnabled && !this.loopModePaused ? this.loopPrompt : undefined;
	}

	#scheduleLoopAutoSubmit(): void {
		this.#cancelLoopAutoSubmit();
		const prompt = this.#runnableLoopPrompt;
		if (!prompt || this.#isShuttingDown) return;
		const loopAction = cfgLoopMode.get(settings);
		const run = () => {
			void this.#runLoopIteration(loopAction, prompt);
		};
		// A spent budget ends the loop on the next tick instead of after one more interval.
		if (
			this.loopIntervalMs === undefined ||
			this.#loopRunStartedAt === undefined ||
			isLoopLimitExhausted(this.loopLimit)
		) {
			this.#deferLoopAutoSubmit(run);
			return;
		}
		this.#armLoopDueTimer(Math.max(Date.now() + 800, this.#loopRunStartedAt + this.loopIntervalMs), run);
	}

	#deferLoopAutoSubmit(callback: () => void): void {
		// Brief delay so the user has a chance to press Esc between iterations.
		this.#loopAutoSubmitTimer = setTimeout(() => {
			this.#loopAutoSubmitTimer = undefined;
			try {
				if (!this.loopModeEnabled || !this.onInputCallback) return;
				callback();
			} finally {
				this.syncIdleMaintenanceView();
			}
		}, 800);
	}

	/**
	 * Wait for an interval run in steps of at most 1 s against the wall clock: one
	 * long timer can stall across a system sleep, and the run must start once the
	 * machine wakes past its due time. The due time shows in the status line once
	 * the session is idle; a timer armed during a turn picks that up on a later step.
	 */
	#armLoopDueTimer(dueAt: number, callback: () => void): void {
		if (this.#loopNextRunAt !== dueAt && !this.#isAutoSubmitBlocked()) {
			this.#loopNextRunAt = dueAt;
			this.#syncLoopModeStatus();
		}
		this.#loopAutoSubmitTimer = setTimeout(
			() => {
				this.#loopAutoSubmitTimer = undefined;
				if (!this.loopModeEnabled || !this.onInputCallback) return;
				if (Date.now() < dueAt) {
					this.#armLoopDueTimer(dueAt, callback);
					return;
				}
				this.#loopNextRunAt = undefined;
				this.#syncLoopModeStatus();
				callback();
			},
			Math.min(1_000, Math.max(0, dueAt - Date.now())),
		);
	}

	#cancelLoopAutoSubmit(): void {
		if (this.#loopAutoSubmitTimer) {
			clearTimeout(this.#loopAutoSubmitTimer);
			this.#loopAutoSubmitTimer = undefined;
			this.syncIdleMaintenanceView();
		}
		if (this.#loopNextRunAt !== undefined) {
			this.#loopNextRunAt = undefined;
			this.#syncLoopModeStatus();
		}
	}

	/** Goal continuation may submit: an idle prompt with an active goal, no pending input and an empty composer. */
	#goalContinuationReady(): boolean {
		if (!this.onInputCallback || !this.goalModeEnabled || this.goalModePaused) return false;
		if (this.#pendingSubmittedInput) return false;
		if (this.#composerHasDraft()) return false;
		const state = this.session.getGoalModeState();
		return state?.enabled === true && state.goal.status === "active";
	}

	#scheduleGoalContinuation(): void {
		this.cancelGoalContinuation();
		if (this.loopModeEnabled || this.#isShuttingDown) return;
		if (!cfgGoalContinuationModes.get(this.session.settings).includes("interactive")) return;
		if (this.planModeEnabled || this.#goalSuppressNextContinuation) return;
		if (!this.#goalContinuationReady()) return;
		const prompt = this.session.goalRuntime.buildContinuationPrompt();
		if (!prompt) return;
		this.#goalContinuationTimer = setTimeout(() => {
			this.#goalContinuationTimer = undefined;
			try {
				// The timer can outlive the idle window (a turn started meanwhile would raise AgentBusyError):
				// drop this tick; the next `agent_end` reschedules.
				if (this.#isShuttingDown || this.#isAutoSubmitBlocked() || !this.#goalContinuationReady()) return;
				this.#pendingGoalContinuationTurns++;
				this.onInputCallback!(
					this.startPendingSubmission({ text: prompt, customType: "goal-continuation", display: false }),
				);
			} finally {
				this.syncIdleMaintenanceView();
			}
		}, 800);
	}

	cancelGoalContinuation(): void {
		if (this.#goalContinuationTimer) {
			clearTimeout(this.#goalContinuationTimer);
			this.#goalContinuationTimer = undefined;
			this.syncIdleMaintenanceView();
		}
	}

	disableGoalMode(message?: string): void {
		const was = this.goalModeEnabled;
		this.goalModeEnabled = false;
		this.goalModePaused = false;
		this.cancelGoalContinuation();
		this.#updateGoalModeStatus();
		if (was) {
			if (message) this.showStatus(message);
			else this.showStatus("Goal mode disabled.", feedback.state);
		}
	}

	/** Loop iterations and goal continuations hold off; an open (even paused) run counts, its `agent_end` re-arms them. */
	#isAutoSubmitBlocked(): boolean {
		return (
			this.#isShuttingDown ||
			this.session.isRunActive ||
			this.session.isStreaming ||
			this.session.isCompacting ||
			this.session.hasPostPromptWork ||
			// A pending switch can still be cancelled or move to another session.
			this.session.isSessionTransitioning
		);
	}

	/**
	 * Goal and speckit-auto submissions hold while the composer has a draft.
	 * Image chips show in the text; a deleted chip's leftover `pendingImages` slot does not count.
	 */
	#composerHasDraft(): boolean {
		return this.composer.text().trim().length > 0;
	}

	#submitLoopPromptWhenReady(prompt: string): void {
		if (this.#runnableLoopPrompt !== prompt || !this.onInputCallback) return;
		if (isLoopDurationExpired(this.loopLimit)) {
			this.disableLoopMode("Loop time limit reached. Loop mode disabled.");
			return;
		}
		if (this.#isAutoSubmitBlocked()) {
			this.#deferLoopAutoSubmit(() => this.#submitLoopPromptWhenReady(prompt));
			return;
		}
		// A loop run is not the user's typing: keep the draft and attachments in the input box.
		this.onInputCallback(this.startPendingSubmission({ text: prompt }, { preserveDraft: true }));
	}

	/** One loop iteration; while it runs, idle maintenance treats the loop's next turn as scheduled. */
	async #runLoopIteration(action: "prompt" | "compact" | "reset", prompt: string): Promise<void> {
		this.#pendingLoopIterations++;
		try {
			await this.#loopIteration(action, prompt);
		} finally {
			this.#pendingLoopIterations--;
			this.syncIdleMaintenanceView();
		}
	}

	async #loopIteration(action: "prompt" | "compact" | "reset", prompt: string): Promise<void> {
		if (this.#runnableLoopPrompt !== prompt || !this.onInputCallback) return;
		const defer = (): void => this.#deferLoopAutoSubmit(() => void this.#runLoopIteration(action, prompt));
		// A reset must not run alongside vibe mode, including its in-flight entry.
		const vibeBlocksReset = (): boolean =>
			action === "reset" && (this.vibeModeEnabled || this.#vibeModeEntry !== undefined);
		const vibeResetMessage = "Exit vibe mode before using reset loops. Loop mode disabled.";
		if (this.#isAutoSubmitBlocked()) return defer();
		if (vibeBlocksReset()) return this.disableLoopMode(vibeResetMessage);
		if (action === "reset" && this.masterModeEnabled)
			return this.disableLoopMode("Exit master mode before using reset loops. Loop mode disabled.");
		// An exhausted budget ends the loop before the condition command runs one last time for nothing.
		if (isLoopLimitExhausted(this.loopLimit)) return this.disableLoopMode("Loop limit reached. Loop mode disabled.");
		// The gate precedes the budget consume (a halt never burns an iteration) and follows the blocked check.
		if (this.loopCondition && !(await this.#passesLoopCondition(prompt))) return;
		// The gate awaited a child process: a turn or /vibe may have started meanwhile.
		if (this.#isAutoSubmitBlocked()) return defer();
		if (vibeBlocksReset()) return this.disableLoopMode(vibeResetMessage);
		if (action === "reset" && this.masterModeEnabled)
			return this.disableLoopMode("Exit master mode before using reset loops. Loop mode disabled.");

		if (!consumeLoopLimitIteration(this.loopLimit)) {
			this.disableLoopMode("Loop limit reached. Loop mode disabled.");
			return;
		}
		this.#loopRunStartedAt = Date.now();
		this.#syncLoopModeStatus();

		if (action === "compact") {
			await this.handleCompactCommand();
		} else if (action === "reset") {
			// The reset switches sessions on purpose: the loop must survive it.
			const previousSessionId = this.sessionManager.getSessionId();
			this.#loopResetting = true;
			try {
				await this.handleClearCommand();
			} finally {
				this.#loopResetting = false;
			}
			// A hook cancelled the reset: the prompt must not run in the old context.
			if (this.sessionManager.getSessionId() === previousSessionId) {
				if (this.#runnableLoopPrompt === prompt) {
					this.pauseLoop();
					this.showStatus("Loop paused: the session reset was cancelled. /loop with arguments resumes it.");
				}
				return;
			}
		}
		this.#submitLoopPromptWhenReady(prompt);
	}

	/** Evaluate the `--while` / `--until` condition; false when it said stop or the loop changed meanwhile. */
	async #passesLoopCondition(prompt: string): Promise<boolean> {
		const condition = this.loopCondition;
		if (!condition) return true;

		const controller = new AbortController();
		// Drop a prior evaluation still in flight instead of leaking a child process Esc can no longer reach.
		this.#abortLoopCondition();
		this.#loopConditionAbort = controller;
		const sessionId = this.sessionManager.getSessionId();
		let verdict: LoopConditionVerdict;
		try {
			verdict = await evaluateLoopCondition(condition, {
				cwd: this.sessionManager.getCwd(),
				timeoutMs: cfgLoopConditionTimeoutMs.get(settings),
				signal: controller.signal,
				sessionId,
				sessionFile: this.sessionManager.getSessionFile(),
				isSessionCurrent: () => this.sessionManager.getSessionId() === sessionId,
			});
		} finally {
			if (this.#loopConditionAbort === controller) this.#loopConditionAbort = undefined;
		}

		// Running the condition is an await point: Esc (pauseLoop) or a second
		// /loop (disableLoopMode) can land mid-command, so re-check the same
		// guards the method entry used before acting on a now-stale verdict.
		if (this.#runnableLoopPrompt !== prompt || !this.onInputCallback) return false;
		if (verdict.kind === "continue") return true;
		if (verdict.kind === "aborted") return false;
		this.disableLoopMode(verdict.message);
		return false;
	}

	#abortLoopCondition(): void {
		this.#loopConditionAbort?.abort();
		this.#loopConditionAbort = undefined;
	}

	#syncLoopModeStatus(): void {
		const state: "waiting" | "running" | "paused" = this.loopModePaused
			? "paused"
			: this.loopPrompt
				? "running"
				: "waiting";
		this.statusLine.setModes({
			loop: this.loopModeEnabled
				? {
						state,
						...(this.loopLimit ? { limit: this.loopLimit } : {}),
						...(this.loopIntervalMs !== undefined && { intervalMs: this.loopIntervalMs }),
						...(this.#loopNextRunAt !== undefined && { nextRunAt: this.#loopNextRunAt }),
						...(this.loopCondition ? { condition: this.loopCondition } : {}),
					}
				: undefined,
		});
		this.#notifyModeChanged();
	}

	disableLoopMode(message?: string): void {
		const wasEnabled = this.loopModeEnabled;
		this.loopModeEnabled = false;
		this.loopModePaused = false;
		this.loopPrompt = undefined;
		this.loopLimit = undefined;
		this.loopCondition = undefined;
		this.loopIntervalMs = undefined;
		this.#loopRunStartedAt = undefined;
		this.#cancelLoopAutoSubmit();
		this.#abortLoopCondition();
		this.#syncLoopModeStatus();
		if (wasEnabled) {
			if (message) this.showStatus(message);
			else this.showStatus("Loop mode disabled.", feedback.state);
		}
	}

	setLoopPrompt(prompt: string): void {
		// Interview answers must not become the prompt of the loop paused for the interview.
		if (this.#guidedLoopInterviewActive) return;
		if (!this.loopModeEnabled) return;
		// A manual submit supersedes the pending gate, which was checking the previous iteration.
		this.#abortLoopCondition();
		// A user prompt replaces the armed run and restarts the interval.
		this.#cancelLoopAutoSubmit();
		this.#loopRunStartedAt = Date.now();
		this.loopPrompt = prompt;
		this.loopModePaused = false;
		this.#syncLoopModeStatus();
	}

	/** Arm the next auto-resubmit for a submission that never reached {@link getUserInput} (inline `/skill:`). */
	armLoopAutoSubmit(): void {
		this.#scheduleLoopAutoSubmit();
	}

	/**
	 * Pause the loop without exiting it: keeps the loop prompt and drops any
	 * pending auto-resubmit. Typed prompts run once and do not resume it;
	 * `/loop` with arguments resumes it.
	 */
	pauseLoop(): void {
		this.loopModePaused = true;
		this.#loopRunStartedAt = undefined;
		this.#cancelLoopAutoSubmit();
		this.#abortLoopCondition();
		this.#syncLoopModeStatus();
	}

	async handleLoopCommand(args = ""): Promise<string | undefined> {
		// A typed /loop takes manual control of the loop.
		await this.#endGuidedLoopInterview();
		if (this.loopModeEnabled && !args.trim()) {
			this.disableLoopMode();
			return undefined;
		}
		if (!this.loopModeEnabled && this.#warnSpeckitAutoBlocks()) return undefined;
		const parsed = parseLoopArgs(args);
		if (typeof parsed === "string") {
			this.showError(parsed);
			return undefined;
		}
		// `every +<duration>` arms a run one interval out; with nothing to repeat there is nothing to arm.
		if (parsed.later && !parsed.prompt && !this.loopPrompt) {
			this.showError("every +<duration> needs a prompt, for example /loop every +1h check CI.");
			return undefined;
		}
		const replacing = this.loopModeEnabled;
		this.#enableLoopMode(parsed.limit, parsed.condition, Boolean(parsed.prompt), parsed.intervalMs);
		if (parsed.later) {
			// No run now: the interval counts from this command, and the dispatcher gets no prompt.
			if (parsed.prompt) this.setLoopPrompt(parsed.prompt);
			else this.#loopRunStartedAt = Date.now();
			this.#scheduleLoopAutoSubmit();
			return undefined;
		}
		if (replacing) {
			// A new prompt goes through the dispatcher and restarts the schedule.
			// Otherwise re-arm the kept prompt; this also resumes a paused loop. During a
			// turn the due timer stays hidden and `getUserInput` re-arms it when the turn ends.
			if (!parsed.prompt) this.#scheduleLoopAutoSubmit();
			return parsed.prompt;
		}
		// Hand any inline prompt back to the dispatcher so the normal submit flow
		// runs the first iteration — it records the text as the loop prompt and
		// auto-resubmits it after each yield, identical to typing the prompt right
		// after enabling loop mode.
		return parsed.prompt;
	}

	/** The run while the mode may act on its own: mode on, run active, not paused, no hold. */
	#speckitLiveRun(): SpeckitRun | undefined {
		const run = this.#speckitRun;
		return !this.#isShuttingDown && this.speckitAutoEnabled && run && !run.paused && !run.hold ? run : undefined;
	}

	get speckitAutoActing(): boolean {
		const session = this.session;
		return (
			this.#speckitLiveRun() !== undefined &&
			((this.#speckitRun?.turnOpen === true && session.isStreaming) ||
				this.#speckitJudgeAbort !== undefined ||
				this.#speckitParked !== undefined ||
				this.#speckitAwaitingJob !== undefined ||
				// A settled turn waits for its check; compaction and retries hold that check back.
				(this.#speckitPhaseReply ?? session.getLastAssistantMessage())?.timestamp !== this.#speckitDecidedKey ||
				session.isCompacting ||
				session.isRetrying)
		);
	}

	get speckitAutoRunActive(): boolean {
		return this.speckitAutoEnabled && this.#speckitRun?.paused === false;
	}

	#saveSpeckitAutoState(): void {
		// Entries keep their data by reference; the run mutates in place.
		this.sessionManager.appendCustomEntry(
			SPECKIT_AUTO_ENTRY,
			structuredClone({ enabled: this.speckitAutoEnabled, scope: this.#speckitScope, run: this.#speckitRun }),
		);
	}

	#saveMasterModeState(): void {
		this.sessionManager.appendCustomEntry(MASTER_MODE_ENTRY, { enabled: this.masterModeEnabled });
	}

	/**
	 * Restores the latest saved state on this branch; a malformed entry means off. A session with no
	 * entry (`/new`, `/clear`, a resumed session that never used the mode) takes `carry`, the state
	 * the previous session had, so the mode stays on across session changes.
	 */
	async restoreMasterMode(carry = false): Promise<void> {
		const entry = this.sessionManager
			.getBranch()
			.findLast(candidate => candidate.type === "custom" && candidate.customType === MASTER_MODE_ENTRY);
		if (entry) {
			const data = entry.type === "custom" ? entry.data : undefined;
			if (!(typeof data === "object" && data !== null && "enabled" in data && data.enabled === true)) return;
		} else if (!carry) {
			return;
		}
		this.masterModeEnabled = true;
		this.session.setMasterModeState({ enabled: true });
		await this.#syncMasterSpawnTool();
		if (!entry) this.#saveMasterModeState();
		this.#updateMasterModeStatus();
	}

	async handleMasterModeCommand(): Promise<void> {
		if (this.masterModeEnabled) {
			await this.#exitMasterMode();
			return;
		}
		if (this.#masterEntryBlocked()) return;
		await this.#enterMasterMode();
	}

	/** Starts master mode before the first prompt of `omp --master`; a refusal leaves it off. */
	async startMasterAtStartup(planYolo: boolean): Promise<void> {
		if (this.masterModeEnabled) return;
		if (planYolo) {
			this.showWarning("Master mode stays off: --plan-yolo starts plan mode.");
			return;
		}
		if (this.#masterEntryBlocked()) return;
		await this.#enterMasterMode();
	}

	/** Shows why master mode cannot start; true when it refused. Goal and loop mode do not block; speckit-auto mode yields. */
	#masterEntryBlocked(): boolean {
		if (this.planModeEnabled || this.planModePaused) {
			this.#warnPlanModeBlocks();
			return true;
		}
		if (this.vibeModeEnabled || this.#vibeModeEntry) {
			this.showWarning("Exit vibe mode first.");
			return true;
		}
		if (this.preciseModeEnabled) {
			this.showWarning("Exit precise mode first.");
			return true;
		}
		if (!this.session.asyncJobManager) {
			this.showWarning("Master mode needs background work. This session has no background job manager.");
			return true;
		}
		return false;
	}

	/**
	 * In zmx, master mode lets the model start a sibling session by itself, so `spawn_session`
	 * is active while the mode is on. An open `/spawn` window owns the tool until it ends.
	 */
	async #syncMasterSpawnTool(): Promise<void> {
		if (this.#spawnPreviousTools) return;
		const enabled = this.session.getEnabledToolNames();
		const want = this.masterModeEnabled && Boolean(process.env.ZMX_SESSION);
		// No roster change: still rebuild, since `bash`/`task` descriptions drop their `wait` hint in master mode.
		if (want === enabled.includes("spawn_session")) return this.session.refreshBaseSystemPrompt();
		await this.session.setActiveToolsByName(
			want ? [...enabled, "spawn_session"] : enabled.filter(name => name !== "spawn_session"),
		);
	}

	#syncSessionInbox(): void {
		const want = cfgInboxEnabled.get(this.settings);
		this.#sessionInboxSync = this.#sessionInboxSync.then(() => this.#applySessionInbox(want, true));
	}

	/** Start or stop the inbox; with `syncTool`, `session_inbox` is active exactly while it runs. */
	async #applySessionInbox(want: boolean, syncTool: boolean): Promise<void> {
		try {
			if (want && !this.#sessionInbox) {
				const host = new InboxHost(this.session);
				await host.start();
				this.#sessionInbox = host;
				this.session.setSessionInbox(host);
			} else if (!want && this.#sessionInbox) {
				const host = this.#sessionInbox;
				this.#sessionInbox = undefined;
				this.session.setSessionInbox(null);
				await host.stop();
			}
		} catch (error) {
			logger.warn("session inbox failed to start", { error: String(error) });
			this.showWarning(`Session inbox is off: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!syncTool) return;
		const running = this.#sessionInbox !== undefined;
		const enabled = this.session.getEnabledToolNames();
		if (running === enabled.includes("session_inbox")) return;
		await this.session.setActiveToolsByName(
			running ? [...enabled, "session_inbox"] : enabled.filter(name => name !== "session_inbox"),
		);
	}

	// The guard in AgentSession refuses calls; the only tool change is `spawn_session` (see #syncMasterSpawnTool).
	// Master mode takes precedence over speckit-auto mode: entry turns it off and saves that.
	async #enterMasterMode(): Promise<void> {
		if (this.speckitAutoEnabled) {
			this.setSpeckitAutoMode("off");
			this.showWarning("Speckit-auto mode off: master mode takes precedence.");
		}
		this.masterModeEnabled = true;
		this.session.setMasterModeState({ enabled: true });
		await this.#syncMasterSpawnTool();
		this.#saveMasterModeState();
		this.#updateMasterModeStatus();
		this.showStatus(
			"Master mode on: the main agent delegates work to subagents and background jobs, never waits on delegated work, and does not edit files itself.",
		);
	}

	/** Does not abort a running turn: the guard stops from the next tool call. */
	async #exitMasterMode(): Promise<void> {
		this.masterModeEnabled = false;
		this.session.setMasterModeState(undefined);
		await this.#syncMasterSpawnTool();
		this.#saveMasterModeState();
		this.#updateMasterModeStatus();
		this.showStatus("Master mode off.");
	}

	#updateSpeckitAutoStatus(): void {
		const run = this.#speckitRun;
		const state = !run
			? "waiting"
			: run.paused
				? "paused"
				: (run.hold?.kind ?? (this.#speckitJudgeAbort || this.#speckitParked ? "next" : "running"));
		this.statusLine.setModes({
			speckitAuto: this.speckitAutoEnabled
				? {
						phase: run?.phase,
						state,
						reason: run?.hold?.reason,
						stopAfter:
							(run ? speckitRunScope(run, this.#speckitScope) : this.#speckitScope) === "tasks"
								? "analyze"
								: undefined,
					}
				: null,
		});
		// The title and the IDE stay `working` while the mode acts between phases (event-controller); show the
		// settled state once it stops. An own submission waiting for its turn still acts. A hold waits for the user,
		// even while the agent's own background jobs still run.
		if (
			!this.speckitAutoActing &&
			!this.#speckitOwnTurn &&
			!this.session.isStreaming &&
			(!this.session.hasPendingAsyncWork() || run?.hold !== undefined) &&
			!this.planReviewActive
		) {
			const ideState = ideTurnState(this.session.messages, this.interviewActive || run?.hold !== undefined);
			// Same mapping as a settled turn: a finished reply (including a held question) reads `done`, keeping the title idle.
			setRunStatus({ state: ideState === "failed" ? "error" : ideState === "idle" ? "idle" : "done" });
			publishIdeSessionState(this.mcpManager, ideState);
		}
	}

	/** Drops every pending speckit-auto step: the check, the tick, the parked start, and the own-turn marker. */
	#bumpSpeckitGeneration(): void {
		this.#speckitGeneration++;
		this.#speckitJudgeAbort?.abort();
		this.#speckitJudgeAbort = undefined;
		clearTimeout(this.#speckitTimer);
		this.#speckitTimer = undefined;
		this.#speckitParked = undefined;
		this.#speckitAwaitingJob = undefined;
		this.#speckitOwnTurn = undefined;
	}

	/** Stops the in-memory mode and appends no entry, so the old session keeps its saved state. True when it was on. */
	#resetSpeckitAuto(): boolean {
		const wasEnabled = this.speckitAutoEnabled;
		this.#bumpSpeckitGeneration();
		this.speckitAutoEnabled = false;
		this.#speckitScope = "full";
		this.#speckitRun = undefined;
		this.#speckitDecidedKey = undefined;
		this.#speckitPhaseReply = undefined;
		this.#speckitRequest = undefined;
		this.#updateSpeckitAutoStatus();
		return wasEnabled;
	}

	/** Restores the latest saved state on this branch with the run paused; never checks or submits. */
	restoreSpeckitAuto(): void {
		const entry = this.sessionManager
			.getBranch()
			.findLast(candidate => candidate.type === "custom" && candidate.customType === SPECKIT_AUTO_ENTRY);
		const state = parseSpeckitAutoState(entry?.type === "custom" ? entry.data : undefined);
		if (!state?.enabled) return;
		// Master mode takes precedence; the saved entry stays, so the mode comes back once master mode is off.
		if (this.masterModeEnabled) {
			this.showWarning("Speckit-auto mode stays off: master mode takes precedence.");
			return;
		}
		this.speckitAutoEnabled = true;
		this.#speckitScope = state.scope;
		const run = state.run && { ...state.run, paused: true };
		this.#speckitRun = run;
		if (run) this.#replaySpeckitTurns(run);
		this.#updateSpeckitAutoStatus();
	}

	/**
	 * Replays the turn starts as the live events read them, so a check reads the same reply with the same request.
	 * Returns the last reply before the latest user turn: the decided key at that turn's start.
	 */
	#replaySpeckitTurns(run: SpeckitRun): AssistantMessage | undefined {
		let last: AssistantMessage | undefined;
		let beforeTurn: AssistantMessage | undefined;
		let opens = false;
		for (const message of this.session.messages) {
			if (isSpeckitPrelude(message)) continue;
			// Only a message after a finished reply opens a run; tool results and mid-run messages stay inside it.
			const opener = opens && (message.role === "user" || message.role === "developer" || message.role === "custom");
			opens = message.role === "assistant" && message.stopReason !== "toolUse";
			if (isSpeckitUserTurn(message)) {
				beforeTurn = last;
				this.#speckitPhaseReply = undefined;
				const text = speckitTurnText(message);
				// The mode's own texts carry no request; its continue keeps the request of the turn it resumes.
				if (text !== renderSpeckitContinue(run.phase)) {
					const own =
						text === SPECKIT_ANSWER_TEXT ||
						text === SPECKIT_REMEDIATION_TEXT ||
						parseSpeckitPhaseCommand(text)?.phase !== undefined;
					this.#speckitRequest = own ? undefined : text;
				}
			} else if (opener) {
				this.#speckitPhaseReply = isSpeckitSideTraffic(message) ? (this.#speckitPhaseReply ?? last) : undefined;
			} else if (message.role === "assistant") {
				last = message;
			}
		}
		return beforeTurn;
	}

	/**
	 * The mode turned on after a phase command started (another mode blocked it at that time): the run follows
	 * that turn as if the mode had been on at its start. A settled turn gets its check at once.
	 */
	#adoptSpeckitTurn(): void {
		const opener = this.session.messages.findLast(isSpeckitUserTurn);
		const phase = opener && parseSpeckitPhaseCommand(speckitTurnText(opener))?.phase;
		if (!phase) return;
		const run = newSpeckitRun(phase, normalizeConvergeRounds(cfgSpeckitAutoConvergeRounds.get(this.settings)));
		run.turnOpen = true;
		// Turning the mode on picks its scope: a tasks turn-on stops this run like a cycle to tasks does.
		run.editing = false;
		this.#speckitRun = run;
		this.#speckitTurnStartedAt = opener.timestamp;
		this.#speckitDecidedKey = this.#replaySpeckitTurns(run)?.timestamp;
		this.showStatus(`Speckit-auto mode on. Following /speckit.${phase}.`);
		this.#saveSpeckitAutoState();
		this.#updateSpeckitAutoStatus();
		// A running turn arms the tick at its own end.
		if (!this.session.isStreaming) this.#armSpeckitTick();
	}

	#notifySpeckitAuto(title: string, body: string): void {
		// The gates of the completion notification this replaces while a run is active.
		if (cfgCompletionNotify.get(settings) === "off" || isWarpCliAgentProtocolActive()) return;
		notifyTerminal({ title, body, type: "completion", actions: "focus" });
	}

	/** `note` joins the summary line: a status right after it would replace it. */
	#finishSpeckitRun(run: SpeckitRun, result: SpeckitEndResult, note?: string): void {
		this.#speckitRun = undefined;
		const summary = formatSpeckitSummary(run, result);
		this.showStatus(note ? `${summary} ${note}` : summary);
		this.#notifySpeckitAuto("Speckit auto finished", summary);
		this.#saveSpeckitAutoState();
		this.#updateSpeckitAutoStatus();
	}

	/** The mode that keeps speckit-auto mode off (research R10). */
	#speckitAutoBlocker(): "loop" | "plan" | "goal" | "vibe" | "master" | "precise" | undefined {
		if (this.loopModeEnabled || this.#guidedLoopInterviewActive) return "loop";
		if (this.planModeEnabled || this.planModePaused) return "plan";
		if (this.goalModeEnabled || this.goalModePaused || this.isGuidedGoalInterviewActive()) return "goal";
		if (this.vibeModeEnabled || this.#vibeModeEntry) return "vibe";
		if (this.masterModeEnabled) return "master";
		if (this.preciseModeEnabled) return "precise";
		return undefined;
	}

	/**
	 * Turns the mode on in a brand-new session when `speckitAuto.defaultOnStartup` asks for it.
	 * Brand-new means no conversation and no saved speckit-auto entry on the branch, so a
	 * resumed session keeps its own state. A `/spawn` child that starts work counts as new
	 * even when it forks A's conversation. Called at launch, after `/new`, and after `/delete`.
	 */
	#applySpeckitAutoDefault(
		startupBlocker?: "goal" | "plan" | "master",
		spawnStart = false,
		scopeOverride?: "full" | "tasks",
	): void {
		if (this.speckitAutoEnabled) return;
		const scope = scopeOverride ?? cfgSpeckitAutoDefaultOnStartup.get(this.session.settings);
		if (scope === "off") return;
		if (!spawnStart) {
			if (this.sessionManager.buildSessionContext().messages.length > 0) return;
			const saved = this.sessionManager
				.getBranch()
				.some(entry => entry.type === "custom" && entry.customType === SPECKIT_AUTO_ENTRY);
			if (saved) return;
		}
		// A global default stays quiet in projects without spec-kit.
		if (SPECKIT_PHASE_COMMANDS.some(phase => !this.fileSlashCommands.has(`speckit.${phase}`))) return;
		const blocker = startupBlocker ?? this.#speckitAutoBlocker();
		if (blocker) {
			this.showStatus(`Speckit-auto mode stays off: ${blocker} mode is on.`);
			return;
		}
		this.#speckitScope = scope;
		this.#turnOnSpeckitAuto();
	}

	#turnOnSpeckitAuto(): boolean {
		const missing = SPECKIT_PHASE_COMMANDS.filter(phase => !this.fileSlashCommands.has(`speckit.${phase}`));
		if (missing.length > 0) {
			this.showWarning(
				`Speckit-auto mode needs these commands: ${missing.map(phase => `/speckit.${phase}`).join(", ")}.`,
			);
			return false;
		}
		const blocker = this.#speckitAutoBlocker();
		if (blocker) {
			if (blocker === "plan") this.#warnPlanModeBlocks();
			else if (blocker === "loop" && this.#guidedLoopInterviewActive) {
				this.showWarning("Finish the guided loop interview first.");
			} else if (blocker === "goal" && this.isGuidedGoalInterviewActive()) {
				this.showWarning("Finish the guided goal interview first.");
			} else this.showWarning(`Exit ${blocker} mode first.`);
			return false;
		}
		this.speckitAutoEnabled = true;
		this.showStatus("Speckit-auto mode on. Run /speckit.specify <feature> to start.");
		this.#saveSpeckitAutoState();
		this.#updateSpeckitAutoStatus();
		return true;
	}

	/** Cycles off → on (every phase) → on, stopping before implement → off. */
	toggleSpeckitAutoMode(): void {
		this.setSpeckitAutoMode(!this.speckitAutoEnabled ? "full" : this.#speckitScope === "full" ? "tasks" : "off");
	}

	/** Moves the mode to `target`; true when the mode ends in that state. */
	setSpeckitAutoMode(target: "off" | SpeckitAutoScope): boolean {
		if (!this.speckitAutoEnabled) {
			if (target === "off") {
				this.showStatus("Speckit-auto mode off.");
				return true;
			}
			this.#speckitScope = target;
			if (this.#turnOnSpeckitAuto()) {
				this.#adoptSpeckitTurn();
				return true;
			}
			this.#speckitScope = "full";
			return false;
		}
		if (target === this.#speckitScope) {
			this.showStatus(
				target === "tasks" ? "Speckit-auto mode on. Runs stop before /speckit.implement." : "Speckit-auto mode on.",
			);
			return true;
		}
		if (target === "tasks") {
			this.#speckitScope = "tasks";
			const run = this.#speckitRun;
			const parked = this.#speckitParked;
			// An explicit cycle to tasks wins over an earlier user-started implement.
			if (run) run.editing = false;
			// A parked start past analyze ends the run now; a run past analyze otherwise ends at its next check.
			if (run && parked && !speckitScopeAllows("tasks", parked.phase)) {
				this.#bumpSpeckitGeneration();
				this.#finishSpeckitRun(run, "planned");
				return true;
			}
			this.showStatus("Speckit-auto mode on. Runs stop before /speckit.implement.");
			this.#saveSpeckitAutoState();
			this.#updateSpeckitAutoStatus();
			return true;
		}
		if (target === "full") {
			this.#speckitScope = "full";
			this.showStatus("Speckit-auto mode on. Runs go through every phase.");
			this.#saveSpeckitAutoState();
			this.#updateSpeckitAutoStatus();
			return true;
		}
		// A running turn finishes; only the mode's own pending steps drop.
		this.#bumpSpeckitGeneration();
		this.speckitAutoEnabled = false;
		this.#speckitScope = "full";
		const run = this.#speckitRun;
		if (run) {
			// The summary is the off message; a second status line would replace it.
			this.#finishSpeckitRun(run, "stopped");
		} else {
			this.#saveSpeckitAutoState();
			this.#updateSpeckitAutoStatus();
			this.showStatus("Speckit-auto mode off.");
		}
		return true;
	}

	async handleSpeckitAutoCommand(args: string): Promise<string | undefined> {
		const arg = args.trim();
		if (!arg) {
			this.showStatus(
				`Usage: /speckit-auto <feature description> | resume | next. ${this.getSpeckitAutoDescription()}.`,
			);
			return undefined;
		}
		if (arg !== "resume" && arg !== "next") {
			// The dispatcher submits it, so the run starts at its turn start like a typed command.
			return this.speckitAutoEnabled || this.#turnOnSpeckitAuto() ? `/speckit.specify ${arg}` : undefined;
		}
		const run = this.#speckitRun;
		if (!this.speckitAutoEnabled || !run) {
			this.showWarning(this.speckitAutoEnabled ? "No speckit-auto run is active." : "Speckit-auto mode is off.");
			return undefined;
		}
		if (arg === "resume") {
			if (!run.paused) {
				this.showWarning("The run is not paused.");
				return undefined;
			}
			this.#bumpSpeckitGeneration();
			run.paused = false;
			// A restored run can carry its hold; resume decides again about the latest turn (FR-029).
			run.hold = undefined;
			// An interrupted turn continues and is never checked; a settled one gets its check.
			if (run.turnOpen) {
				this.#speckitDecidedKey = (this.#speckitPhaseReply ?? this.session.getLastAssistantMessage())?.timestamp;
				this.#speckitSubmit(
					{ text: renderSpeckitContinue(run.phase), phase: run.phase, generation: this.#speckitGeneration },
					SPECKIT_COMMAND_SUBMITS,
				);
			} else {
				this.#speckitDecidedKey = undefined;
			}
			this.#saveSpeckitAutoState();
			this.#updateSpeckitAutoStatus();
			this.#armSpeckitTick();
			return undefined;
		}
		// next: stop a running turn, then start the successor at once, with no grace period (FR-003).
		this.#bumpSpeckitGeneration();
		const generation = this.#speckitGeneration;
		run.hold = undefined;
		run.paused = false;
		this.#speckitNextInFlight = true;
		try {
			if (this.session.isStreaming) await this.session.abort({ reason: USER_INTERRUPT_LABEL });
		} finally {
			this.#speckitNextInFlight = false;
		}
		if (generation !== this.#speckitGeneration || this.#speckitRun !== run || !this.speckitAutoEnabled) {
			return undefined;
		}
		const successor = SPECKIT_SUCCESSOR[run.phase];
		if (!successor || !speckitScopeAllows(speckitRunScope(run, this.#speckitScope), successor)) {
			this.#finishSpeckitRun(run, successor ? "planned" : "stopped");
			return undefined;
		}
		// The skipped turn is never checked.
		this.#speckitDecidedKey = (this.#speckitPhaseReply ?? this.session.getLastAssistantMessage())?.timestamp;
		run.turnOpen = false;
		this.#saveSpeckitAutoState();
		this.#speckitSubmit({ text: `/speckit.${successor}`, phase: successor, generation }, SPECKIT_COMMAND_SUBMITS);
		return undefined;
	}

	pauseSpeckitAuto(): void {
		const run = this.#speckitRun;
		if (!run) return;
		this.#bumpSpeckitGeneration();
		run.paused = true;
		this.#saveSpeckitAutoState();
		this.#updateSpeckitAutoStatus();
	}

	getSpeckitAutoDescription(): string {
		const run = this.#speckitRun;
		if (this.speckitAutoEnabled) {
			const on = run ? speckitRunScope(run, this.#speckitScope) : this.#speckitScope;
			const label = on === "tasks" ? "on to analyze" : "on";
			return run
				? `Speckit auto: ${run.paused ? "paused" : label} (${run.phase})`
				: `Speckit auto: ${label} (waiting)`;
		}
		const blocker = this.#speckitAutoBlocker();
		return blocker ? `Speckit auto: blocked by ${blocker} mode` : "Speckit auto: off";
	}

	/** Research R2: every reason a speckit-auto start must wait. `ownSubmits` excludes the caller's own submit. */
	#isSpeckitStartBlocked(ownSubmits = 0): boolean {
		const session = this.session;
		return (
			this.#isAutoSubmitBlocked() ||
			session.hasAdmittedSubmission ||
			session.queuedMessageCount > 0 ||
			this.compactionQueuedMessages.length > 0 ||
			session.isRetrying ||
			// Only an imminent wake turn blocks; a running background job (a watcher) is not main-session work.
			session.hasPendingAsyncDelivery() ||
			this.#pendingSubmittedInput !== undefined ||
			this.speckitSubmitInFlight > ownSubmits ||
			this.#composerHasDraft() ||
			this.#inputOwnedByDialog()
		);
	}

	/** An overlay, a focused component other than the editor, or a dialog in the editor slot owns input. */
	#inputOwnedByDialog(): boolean {
		return (
			this.shell.overlays.open() ||
			this.shell.focused() !== this.composer.field ||
			this.#editorAreaDialog !== undefined
		);
	}

	/** Runs a `pi:action;<name>` packet from the IDE. Unknown names do nothing. */
	#handleIdeAction(name: string): void {
		if (name !== "fork-spawn") return;
		if (this.#inputOwnedByDialog()) {
			this.showWarning("Fork request ignored: close the open dialog first.");
			return;
		}
		void this.handleForkSpawnCommand(false);
	}

	/** Tail of the `pi:send` chain: each follow-up starts after the one before it was admitted. */
	#sendChain: Promise<void> = Promise.resolve();

	/**
	 * Set by main.ts for a Session with a start prompt; resolves once that prompt is
	 * admitted. `pi:send` follow-ups wait for it, so the start prompt goes first.
	 * main.ts sets it right after the constructor, before the chain's first step runs.
	 */
	spawnStartAdmitted: Promise<void> | undefined;

	/** `queue` and `guide` follow-ups this handler put in omp's queues, with the messages it queued. */
	#sendQueued: { text: string; queued: readonly AgentMessage[] }[] = [];

	/** `pi:send` prompts that have not settled. A `stop` waits for them after its abort. */
	#sendPending = new Set<Promise<void>>();

	/** Tail of the `notice` sends: each waits until the session is idle, in arrival order. */
	#noticeChain: Promise<void> = Promise.resolve();

	/**
	 * Runs a `pi:send` follow-up (contracts/omp-send-packet.md). It needs no editor,
	 * so an open dialog does not block it. Packets run in one chain, so one that
	 * arrives during a `stop` waits for it (research D6). A step ends when its
	 * prompt is admitted, not when the turn ends, so `guide` can still steer.
	 * A `stop` keeps arrival order (FR-031): after its abort, the earlier follow-ups
	 * that did not run go first, then the stop text.
	 * A `notice` is a display-only custom message that starts no turn. It waits
	 * until the session is idle. When the session is busy, it leaves the chain,
	 * so a later `stop` or `guide` does not wait for the turn to end.
	 */
	#handleIdeSend(mode: SendMode, text: string): void {
		this.#sendChain = this.#sendChain
			.then(async () => {
				await this.spawnStartAdmitted;
				if (mode === "notice") {
					// Idle: wait here, so a later packet keeps its order behind this notice.
					const busy = this.session.isStreaming;
					this.#noticeChain = this.#noticeChain
						.then(async () => {
							await this.session.waitForIdle();
							// ponytail: a turn that starts between waitForIdle and this call takes the notice as a steer.
							await this.session.sendCustomMessage({
								customType: "intake-notice",
								content: text,
								display: true,
								attribution: "agent",
							});
						})
						.catch(error => this.showError(error instanceof Error ? error.message : String(error)));
					if (!busy) await this.#noticeChain;
					return;
				}
				// Our queued follow-ups that omp has not taken from its queues yet.
				const stillQueued = () => {
					const queued = [...this.session.agent.peekSteeringQueue(), ...this.session.agent.peekFollowUpQueue()];
					return this.#sendQueued.filter(entry => queued.includes(entry.queued.at(-1)!));
				};
				this.#sendQueued = stillQueued();
				if (mode === "stop") {
					const earlier = [...this.#sendPending];
					// Take ours out before the abort, or its drain runs a queued steer ahead of an earlier follow-up.
					const stranded = stillQueued();
					this.#sendQueued = [];
					this.session.dropQueuedMessages(stranded.flatMap(entry => entry.queued));
					await this.session.abort({ reason: USER_INTERRUPT_LABEL });
					await this.session.waitForIdle();
					// A follow-up that the abort dropped in its turn setup is sent again (#sendIde).
					await Promise.all(earlier);
					for (const entry of stranded) await this.#sendIde(entry.text, "followUp").done;
				}
				await this.#sendIde(text, mode === "queue" ? "followUp" : mode === "guide" ? "steer" : undefined).admitted;
			})
			.catch(error => this.showError(error instanceof Error ? error.message : String(error)));
	}

	/**
	 * Prompts one `pi:send` follow-up. `admitted` resolves once omp admits it.
	 * `done` settles with the prompt and never rejects. A drop with no reason (an
	 * abort or a session change) sends the text again once the session is idle,
	 * up to {@link IDE_SEND_ATTEMPTS} times. Other failures show one error line.
	 * The text never goes into the editor.
	 */
	#sendIde(text: string, streamingBehavior: "steer" | "followUp" | undefined) {
		const admitted = Promise.withResolvers<void>();
		const done = (async () => {
			for (let attempt = 1; ; attempt++) {
				try {
					// As with the start prompt, file commands expand, but extension and custom commands never run.
					await this.session.prompt(text, {
						streamingBehavior,
						runCommands: false,
						throwOnDrop: true,
						onPromptAdmitted: admitted.resolve,
						onPromptQueued: queued => {
							if (streamingBehavior) this.#sendQueued.push({ text, queued });
						},
					});
					return;
				} catch (error) {
					if (!(error instanceof PromptDroppedError) || error.reason || attempt === IDE_SEND_ATTEMPTS) throw error;
				}
				await this.session.waitForIdle();
			}
		})()
			.catch(error =>
				this.showError(
					error instanceof PromptDroppedError
						? `Follow-up dropped before it started${error.reason ? `: ${error.reason}` : "."}`
						: error instanceof Error
							? error.message
							: String(error),
				),
			)
			.finally(() => {
				admitted.resolve();
				this.#sendPending.delete(done);
			});
		this.#sendPending.add(done);
		return { admitted: admitted.promise, done };
	}

	#armSpeckitTick(): void {
		if (this.#speckitTimer || !this.#speckitLiveRun()) return;
		this.#speckitTimer = setTimeout(() => {
			this.#speckitTimer = undefined;
			void this.#speckitTick();
		}, SPECKIT_TICK_MS);
	}

	/** Research R3: wait for the guard, then submit the parked start or check the settled turn and decide. */
	async #speckitTick(): Promise<void> {
		const run = this.#speckitLiveRun();
		if (!run || this.#speckitNextInFlight || this.#speckitJudgeAbort) return;
		const message = this.#speckitPhaseReply ?? this.session.getLastAssistantMessage();
		const undecided = message !== undefined && message.timestamp !== this.#speckitDecidedKey;
		if (!this.#speckitParked && !this.#speckitOwnTurn && !undecided) {
			const awaited = this.#speckitAwaitingJob;
			if (!awaited) return;
			// The phase waits for its own job: the wake reply decides. A job that ends without one leaves the hold.
			if (this.session.hasPendingAsyncWork() || this.#isSpeckitStartBlocked()) {
				this.#armSpeckitTick();
			} else {
				this.#speckitAwaitingJob = undefined;
				this.#applySpeckitAction(run, awaited);
			}
			return;
		}
		if (this.#isSpeckitStartBlocked()) {
			this.#armSpeckitTick();
			return;
		}
		const failed = this.#speckitOwnTurn;
		if (failed) {
			// A settled session with the own-turn marker still set: the submission failed before its turn started.
			this.#speckitOwnTurn = undefined;
			const label = failed.text.startsWith("/") ? failed.text : "the automatic message";
			this.#applySpeckitAction(run, {
				kind: "hold",
				hold: { kind: "needs-you", reason: `${label} failed to start` },
			});
			return;
		}
		if (this.#speckitParked) {
			// A turn that omp started after the decision voids the parked start: decide on its reply.
			if (!undecided) {
				this.#speckitSubmit(this.#speckitParked);
				return;
			}
			this.#speckitParked = undefined;
		}
		if (!undecided) return;
		this.#speckitDecidedKey = message.timestamp;
		this.#speckitAwaitingJob = undefined;
		run.turnOpen = false;
		const abort = new AbortController();
		this.#speckitJudgeAbort = abort;
		this.#saveSpeckitAutoState();
		this.#updateSpeckitAutoStatus();
		const timeout = setTimeout(() => abort.abort(), SPECKIT_JUDGE_TIMEOUT_MS);
		let verdict: SpeckitVerdict;
		let current: boolean;
		try {
			verdict = await classifySpeckitTurn(
				run.phase,
				message,
				{
					settings: this.settings,
					registry: this.session.modelRegistry,
					sessionId: this.session.sessionId,
					model: this.session.model,
					metadataResolver: provider => this.session.agent.metadataForProvider(provider),
					onUsage: journalJudgmentUsage(this.sessionManager),
					telemetry: this.session.agent.telemetry,
					signal: abort.signal,
				},
				{
					request: this.#speckitRequest,
					answers: run.answering,
					earlier: speckitEarlierText(this.session.messages, message),
				},
			);
		} finally {
			clearTimeout(timeout);
			// A user turn, a pause, or a phase wake took the check away; its own timeout keeps it.
			current = this.#speckitJudgeAbort === abort;
			if (current) this.#speckitJudgeAbort = undefined;
		}
		if (!current || this.#speckitRun !== run) return;
		const action = decideSpeckitStep(run, verdict, this.#speckitScope);
		// An unfinished reply while a job this phase started still runs: the agent waits to be woken, not the user.
		// A `user` hold (the judge's `waits` answer) holds at once, even while the job runs.
		if (
			action.kind === "hold" &&
			action.hold.kind === "needs-you" &&
			!verdict.failed &&
			this.session.hasRunningAsyncJobs(this.#speckitTurnStartedAt)
		) {
			this.#speckitAwaitingJob = action;
			this.#updateSpeckitAutoStatus();
			this.#armSpeckitTick();
			return;
		}
		this.#applySpeckitAction(run, action);
	}

	/** Applies a decision; a start only parks, so the next clear tick submits it after the grace period. */
	#applySpeckitAction(run: SpeckitRun, action: SpeckitAction): void {
		const generation = this.#speckitGeneration;
		switch (action.kind) {
			case "notice":
				this.showStatus(action.text);
				this.#applySpeckitAction(run, action.after);
				return;
			case "end":
				this.#finishSpeckitRun(run, action.result);
				return;
			case "hold":
				run.hold = action.hold;
				this.showStatus(
					`Speckit auto holds in ${run.phase}: ${action.hold.reason}. Reply, or run /speckit-auto next to advance.`,
				);
				this.#notifySpeckitAuto("Speckit auto needs you", action.hold.reason);
				break;
			case "start":
				this.#speckitParked = { text: `/speckit.${action.phase}`, phase: action.phase, generation };
				break;
			case "answer":
				this.#speckitParked = { text: SPECKIT_ANSWER_TEXT, phase: run.phase, generation };
				break;
			case "remediate":
				this.#speckitParked = { text: SPECKIT_REMEDIATION_TEXT, phase: "remediation", generation };
				break;
		}
		this.#saveSpeckitAutoState();
		this.#updateSpeckitAutoStatus();
		this.#armSpeckitTick();
	}

	/** Research R12: the only speckit-auto submit path. Submits when the guard is clear, else parks for the tick. */
	#speckitSubmit(start: SpeckitStart, ownSubmits = 0): void {
		if (start.generation !== this.#speckitGeneration) return;
		const onInput = this.onInputCallback;
		if (!onInput || this.#isSpeckitStartBlocked(ownSubmits)) {
			this.#speckitParked = start;
			this.#armSpeckitTick();
		} else {
			this.#speckitParked = undefined;
			this.#speckitOwnTurn = start;
			onInput(this.startPendingSubmission({ text: start.text }));
		}
		this.#updateSpeckitAutoStatus();
	}

	/** Phase turn start (data-model.md): the run moves to `phase`; the pause ends. */
	#enterSpeckitPhase(run: SpeckitRun, phase: SpeckitPhase): void {
		run.phase = phase;
		run.history.push(phase);
		run.autoAnswered = false;
		run.paused = false;
	}

	/** A typed `/speckit.specify`, or a phase start with no run: the old run ends (its summary gets `note`), a new one starts. */
	#startSpeckitRun(phase: SpeckitPhase, note?: string): SpeckitRun {
		if (this.#speckitRun) this.#finishSpeckitRun(this.#speckitRun, "stopped", note);
		const run = newSpeckitRun(phase, normalizeConvergeRounds(cfgSpeckitAutoConvergeRounds.get(this.settings)));
		this.#speckitRun = run;
		return run;
	}

	/** The agent loaded a phase's instructions itself (data-model.md): the run follows it, or the tasks scope stops it. */
	#applySpeckitPhaseLoad(phase: SpeckitPhase): void {
		let run = this.#speckitRun;
		if (
			run &&
			!run.paused &&
			speckitRunScope(run, this.#speckitScope) === "tasks" &&
			!speckitScopeAllows("tasks", phase)
		) {
			this.#bumpSpeckitGeneration();
			this.#finishSpeckitRun(run, "planned", `The agent started /speckit.${phase}, so the turn stopped.`);
			// The user's scope choice stops the turn, so no automatic resume may restart it.
			if (this.session.isStreaming) void this.session.abort({ reason: USER_INTERRUPT_LABEL });
			return;
		}
		const notice = `Speckit auto: the agent started ${phase}.`;
		// The old run's summary carries the notice; a second status line would replace that summary.
		let noted = false;
		if (phase === "specify" || !run) {
			// The user drives a paused run's turns, so a new feature started in one stays paused.
			const paused = run?.paused ?? false;
			noted = run !== undefined;
			run = this.#startSpeckitRun(phase, notice);
			run.paused = paused;
		} else if (phase === run.phase) {
			return;
		} else {
			if (phase === "implement" && run.phase === "converge") run.convergeRounds++;
			// Unlike a typed command, the agent's move keeps the pause and the editing flag.
			run.phase = phase;
			run.history.push(phase);
			run.autoAnswered = false;
		}
		// The same as a typed phase command: steps that the old phase left pending no longer apply.
		this.#bumpSpeckitGeneration();
		run.turnOpen = true;
		run.hold = undefined;
		// The reply now belongs to the agent's phase, so it must show that phase's report.
		run.answering = undefined;
		if (!noted) this.showStatus(notice);
		this.#saveSpeckitAutoState();
		this.#updateSpeckitAutoStatus();
	}

	/** Research R4/R5: every turn start (`message_start`) moves the run; `agent_end` arms the tick. */
	#handleSpeckitSessionEvent(event: AgentSessionEvent): void {
		if (event.type === "tool_execution_end") {
			// The end always drops the entry, so a load the mode no longer follows cannot stay behind.
			const phase = this.#speckitPendingLoads.get(event.toolCallId);
			this.#speckitPendingLoads.delete(event.toolCallId);
			if (phase && this.speckitAutoEnabled && event.isError !== true) this.#applySpeckitPhaseLoad(phase);
			return;
		}
		if (!this.speckitAutoEnabled) return;
		if (event.type === "tool_execution_start") {
			const phase = speckitPhaseLoad(event.toolName, event.args);
			if (phase) this.#speckitPendingLoads.set(event.toolCallId, phase);
			return;
		}
		if (event.type === "agent_end") {
			this.#armSpeckitTick();
			return;
		}
		if (event.type === "agent_start") {
			this.#speckitAwaitOpener = true;
			return;
		}
		if (event.type !== "message_start") return;
		const message = event.message;
		// A /spawn kickoff (idle, or as a follow-up inside a phase run) is not part of the run: the phase reply stays.
		if (isSpawnKickoff(message)) {
			this.#speckitPhaseReply ??= this.session.getLastAssistantMessage();
			this.#speckitAwaitOpener = false;
			return;
		}
		// Preludes come before the opener of the run, so the message after them decides.
		if (this.#speckitAwaitOpener && !isSpeckitPrelude(message)) {
			this.#speckitAwaitOpener = false;
			// A side-traffic turn keeps the phase reply as the one to check; any other opener ends that.
			if (isSpeckitSideTraffic(message)) {
				this.#speckitPhaseReply ??= this.session.getLastAssistantMessage();
			} else {
				this.#speckitPhaseReply = undefined;
				// The phase goes on (a wake, a continuation): a check of its earlier reply is stale; its new reply decides.
				if (this.#speckitJudgeAbort) {
					this.#speckitJudgeAbort.abort();
					this.#speckitJudgeAbort = undefined;
					this.#speckitDecidedKey = undefined;
					this.#updateSpeckitAutoStatus();
				}
			}
		}
		if (!isSpeckitUserTurn(message)) return;
		const text = speckitTurnText(message);
		// Only the reply of this turn is checked, never the one before it.
		this.#speckitPhaseReply = undefined;
		this.#speckitTurnStartedAt = Date.now();
		this.#speckitDecidedKey = this.session.getLastAssistantMessage()?.timestamp;
		const own = this.#speckitOwnTurn;
		let run = this.#speckitRun;
		if (run && own?.generation === this.#speckitGeneration && own.text === text) {
			this.#speckitOwnTurn = undefined;
			// Answer and continue turns keep the phase; a continue also keeps the request of the turn it resumes.
			const resumes = text === renderSpeckitContinue(own.phase);
			if (!resumes) {
				this.#speckitRequest = undefined;
				run.answering = undefined;
			}
			if (text === SPECKIT_ANSWER_TEXT) run.autoAnswered = true;
			else if (!resumes) {
				// Rounds count when their phase turn starts, so a dropped start costs none.
				// An analyze start inside analyze re-checks a user-requested fix: that fix was the round.
				if (own.phase === "remediation" || (own.phase === "analyze" && run.phase === "analyze")) {
					run.remediationRounds++;
				} else if (own.phase === "implement" && run.phase === "converge") run.convergeRounds++;
				this.#enterSpeckitPhase(run, own.phase);
			}
		} else {
			this.#bumpSpeckitGeneration();
			const phase = parseSpeckitPhaseCommand(text)?.phase;
			this.#speckitRequest = phase ? undefined : text;
			// Free text while the phase waits on its own question answers it; the reply goes on with the phase.
			const answers = !phase && run?.hold?.kind === "user" ? true : undefined;
			// Every user turn replaces the mark, also in a paused run: resume checks this turn's reply.
			const marked = run !== undefined && run.answering !== answers;
			if (run) run.answering = answers;
			if (phase === "specify" || (phase && !run)) {
				run = this.#startSpeckitRun(phase);
			} else if (phase && run) {
				// A phase command the user types past analyze starts editing: the run goes on as `full`.
				if (!speckitScopeAllows("tasks", phase)) run.editing = true;
				this.#enterSpeckitPhase(run, phase);
			} else if (!run || run.paused) {
				// A paused run stays paused through other turns; a changed mark is saved, so a reload keeps it.
				if (marked) this.#saveSpeckitAutoState();
				return;
			}
		}
		run.turnOpen = true;
		run.hold = undefined;
		this.#saveSpeckitAutoState();
		this.#updateSpeckitAutoStatus();
	}

	/** Turns loop mode on, or replaces the limit, interval, and condition of a running loop. */
	#enableLoopMode(
		limit: LoopLimitConfig | undefined,
		condition: LoopConditionConfig | undefined,
		hasPrompt: boolean,
		intervalMs?: number,
	): void {
		const replacing = this.loopModeEnabled;
		this.loopModePaused = false;
		if (!replacing) {
			this.loopModeEnabled = true;
			this.loopPrompt = undefined;
		}
		this.loopLimit = createLoopLimitRuntime(limit);
		this.loopCondition = condition;
		this.loopIntervalMs = intervalMs;
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		this.#syncLoopModeStatus();
		const limitSuffix = limit ? ` Limited to ${describeLoopLimit(limit)}.` : "";
		const remainingSuffix = this.loopLimit ? ` ${describeLoopLimitRuntime(this.loopLimit)}.` : "";
		const intervalText = intervalMs === undefined ? "" : describeLoopInterval(intervalMs);
		const intervalSuffix = intervalText ? ` ${intervalText[0].toUpperCase()}${intervalText.slice(1)}.` : "";
		// The condition is a *continuation* signal: the first iteration always
		// runs, and it is re-evaluated before each subsequent one.
		const conditionSuffix = condition ? ` Continuing ${describeLoopCondition(condition)}.` : "";
		const settingsText = `${limitSuffix}${remainingSuffix}${intervalSuffix}${conditionSuffix}`;
		if (replacing) {
			this.showStatus(`Loop updated.${settingsText}`);
			return;
		}
		const tail = hasPrompt ? "Repeating it after each turn." : "Your next prompt will repeat after each turn.";
		this.showStatus(
			`Loop mode enabled.${settingsText} ${tail} ${actionKey("app.interrupt", this.keybindings)} pauses the loop; /loop with arguments resumes it; a bare /loop disables it.`,
			feedback.state,
		);
	}

	#getSessionModeState(): SessionModeState {
		const goalState = this.session.getGoalModeState();
		// A completed goal keeps its tool until the turn ends; it stays active until #exitGoalMode tears it down.
		const goalActive = this.goalModeEnabled || goalState?.mode === "exiting";
		return {
			plan: this.planModeEnabled
				? { status: "active", planFilePath: this.session.getPlanModeState()?.planFilePath }
				: { status: "inactive" },
			vibe: { status: this.vibeModeEnabled ? "active" : "inactive" },
			precise: { status: this.preciseModeEnabled ? "active" : "inactive" },
			goal:
				goalActive || this.goalModePaused
					? {
							status: goalActive ? "active" : "paused",
							objective: goalState?.goal.objective,
							tokenBudget: goalState?.goal.tokenBudget,
						}
					: { status: "inactive" },
			loop: { status: !this.loopModeEnabled ? "inactive" : this.loopModePaused ? "paused" : "active" },
		};
	}

	/** Report a committed mode change; during a session switch it waits so handlers see the restored modes. */
	#notifyModeChanged(): void {
		if (this.#modeChangeHolds > 0) return;
		if (this.session.isSessionTransitioning) {
			if (this.#modeChangeAwaitsSessionTransition) return;
			this.#modeChangeAwaitsSessionTransition = true;
			void this.session.waitForSessionTransition().then(() => {
				this.#modeChangeAwaitsSessionTransition = false;
				this.#notifyModeChanged();
			});
			return;
		}
		const state = this.#getSessionModeState();
		const key = JSON.stringify(state);
		if (key === this.#reportedModeKey) return;
		const previous = this.#reportedModeState;
		this.#reportedModeState = state;
		this.#reportedModeKey = key;
		void this.session.extensionRunner?.emit({ type: "mode_changed", previous, state: structuredClone(state) });
	}

	/** Defer `mode_changed` until a multi-step transition (goal entry/exit, session restore) settles. */
	#holdModeChanges(): Disposable {
		this.#modeChangeHolds++;
		return {
			[Symbol.dispose]: () => {
				this.#modeChangeHolds--;
				this.#notifyModeChanged();
			},
		};
	}

	async #setSessionMode(request: SessionModeRequest): Promise<SessionModeResult> {
		const refuse = (code: Extract<SessionModeResult, { ok: false }>["code"], message: string): SessionModeResult => ({
			ok: false,
			code,
			message,
			state: this.#getSessionModeState(),
		});
		if (!cfgExtensionHandlersModeControl.get(this.session.settings)) {
			return refuse("disabled", "Extension mode control is disabled in settings (extensionHandlers.modeControl).");
		}
		// Refuse rather than queue: a call from a handler of this transition's own events would deadlock.
		if (this.#modeSetInFlight || this.#modeChangeHolds > 0) {
			return refuse("busy", "Another mode transition is running; retry after it settles.");
		}
		if (!this.#modesRestored || this.session.isSessionTransitioning) {
			return refuse("busy", "The session's saved modes are still being restored; retry after the switch settles.");
		}
		if (this.session.getGoalModeState()?.mode === "exiting") {
			return refuse("busy", "The completed goal is still being torn down; retry after its `mode_changed`.");
		}
		const transition = this.#planSessionModeTransition(request);
		if (transition === undefined) return { ok: true, changed: false, state: this.#getSessionModeState() };
		if (typeof transition !== "function") return refuse(transition.code, transition.message);
		if (this.session.isBusyForSnapshot) {
			return refuse("busy", "The session is busy with a turn or compaction; retry once it is idle.");
		}
		const before = JSON.stringify(this.#getSessionModeState());
		this.#modeSetInFlight = true;
		const hold = this.#holdModeChanges();
		try {
			await transition();
		} finally {
			this.#modeSetInFlight = false;
			hold[Symbol.dispose]();
		}
		const state = this.#getSessionModeState();
		return { ok: true, changed: JSON.stringify(state) !== before, state };
	}

	/** Resolve a request against the slash commands' gates: `undefined` when it already holds, a refusal, or the transition. */
	#planSessionModeTransition(
		request: SessionModeRequest,
	): { code: "conflict" | "disabled" | "invalid_request"; message: string } | (() => Promise<void>) | undefined {
		const invalid = (message: string) => ({ code: "invalid_request" as const, message });
		const conflict = (mode: string) => ({ code: "conflict" as const, message: `Exit ${mode} mode first.` });
		const goalDisabled = { code: "disabled" as const, message: "Goal mode is disabled in settings (goal.enabled)." };
		const goalBlocks = this.goalModeEnabled || this.goalModePaused;
		const masterBlocks = this.masterModeEnabled;
		// Speckit-auto mode keeps every other mode off, as the slash commands do.
		if (this.speckitAutoEnabled && (request?.action === "enter" || request?.action === "resume")) {
			return conflict("speckit-auto");
		}
		switch (request?.mode) {
			case "plan":
				if (request.action === "exit") {
					if (this.planModePaused) return async () => this.#disablePausedPlanMode();
					return this.planModeEnabled ? () => this.#exitPlanMode() : undefined;
				}
				if (request.action !== "enter") break;
				if (this.planModeEnabled) return undefined;
				if (!cfgPlanEnabled.get(this.session.settings)) {
					return { code: "disabled", message: "Plan mode is disabled in settings (plan.enabled)." };
				}
				if (goalBlocks) return conflict("goal");
				if (this.vibeModeEnabled) return conflict("vibe");
				if (masterBlocks) return conflict("master");
				if (this.preciseModeEnabled) return conflict("precise");
				return () => this.#enterPlanMode();
			case "vibe":
				if (request.action === "exit") return this.vibeModeEnabled ? () => this.#exitVibeMode() : undefined;
				if (request.action !== "enter") break;
				if (this.vibeModeEnabled) return undefined;
				if (this.planModeEnabled || this.planModePaused) return conflict("plan");
				if (this.preciseModeEnabled) return conflict("precise");
				if (goalBlocks) return conflict("goal");
				if (masterBlocks) return conflict("master");
				return () => this.#enterVibeMode();
			case "precise":
				if (request.action === "exit") return this.preciseModeEnabled ? () => this.#exitPreciseMode() : undefined;
				if (request.action !== "enter") break;
				if (this.preciseModeEnabled) return undefined;
				if (this.planModeEnabled || this.planModePaused) return conflict("plan");
				if (this.vibeModeEnabled || this.#vibeModeEntry) return conflict("vibe");
				if (masterBlocks) return conflict("master");
				if (this.session.hasPendingImplReview) return conflict("implementation review");
				if (goalBlocks) return conflict("goal");
				return () => this.#enterPreciseMode();
			case "goal":
				switch (request.action) {
					case "enter": {
						const objective = typeof request.objective === "string" ? request.objective.trim() : "";
						if (!objective) return invalid("Goal objective must be a non-empty string.");
						const budget = request.tokenBudget;
						if (budget !== undefined && !(Number.isInteger(budget) && budget > 0)) {
							return invalid("Goal tokenBudget must be a positive integer.");
						}
						if (this.goalModeEnabled) {
							const current = this.session.getGoalModeState()?.goal;
							if (current?.objective === objective && current.tokenBudget === budget) return undefined;
							return invalid("A goal is already active; drop it before setting a new objective.");
						}
						if (this.goalModePaused) return invalid("Resume or drop the paused goal first.");
						if (!cfgGoalEnabled.get(this.session.settings)) return goalDisabled;
						if (this.planModeEnabled || this.planModePaused) return conflict("plan");
						if (this.vibeModeEnabled) return conflict("vibe");
						if (this.preciseModeEnabled) return conflict("precise");
						return () => this.#enterGoalMode({ objective, tokenBudget: budget });
					}
					case "pause":
						if (this.goalModeEnabled) return () => this.#pauseGoalAction();
						return this.goalModePaused ? undefined : invalid("There is no active goal to pause.");
					case "resume":
						if (this.goalModeEnabled) return undefined;
						if (!this.#getPausedGoalState()) return invalid("There is no paused goal to resume.");
						if (!cfgGoalEnabled.get(this.session.settings)) return goalDisabled;
						if (this.planModeEnabled || this.planModePaused) return conflict("plan");
						if (this.vibeModeEnabled) return conflict("vibe");
						if (this.preciseModeEnabled) return conflict("precise");
						return () => this.#enterGoalMode({ resume: true });
					case "drop":
						if (!goalBlocks) return undefined;
						return async () => {
							await this.session.goalRuntime.dropGoal();
							await this.#exitGoalMode({ reason: "dropped" });
						};
				}
				break;
			case "loop": {
				if (request.action === "exit") return this.loopModeEnabled ? async () => this.disableLoopMode() : undefined;
				if (request.action !== "enter") break;
				const { limit, condition } = request;
				const prompt = typeof request.prompt === "string" ? request.prompt.trim() : request.prompt;
				if (prompt !== undefined && (typeof prompt !== "string" || !prompt)) {
					return invalid("Loop prompt must be a non-empty string.");
				}
				const validLimit =
					limit === undefined ||
					(limit?.kind === "iterations" && Number.isSafeInteger(limit.iterations) && limit.iterations > 0) ||
					(limit?.kind === "duration" && Number.isFinite(limit.durationMs) && limit.durationMs > 0);
				if (!validLimit)
					return invalid("Loop limit needs a positive integer `iterations` or positive `durationMs`.");
				if (
					condition !== undefined &&
					(typeof condition?.command !== "string" ||
						!condition.command.trim() ||
						typeof condition.until !== "boolean")
				) {
					return invalid("Loop condition needs a non-empty `command` and a boolean `until`.");
				}
				if (this.loopModeEnabled) {
					if (limit !== undefined || condition !== undefined) {
						return invalid("Loop mode is already active; exit it before changing its bounds.");
					}
					if (prompt !== undefined && (prompt !== this.loopPrompt || this.loopModePaused)) {
						return async () => this.setLoopPrompt(prompt);
					}
					if (!this.loopModePaused) return undefined;
					// A paused loop resumes with its kept prompt.
					return async () => {
						this.loopModePaused = false;
						this.#syncLoopModeStatus();
						this.#scheduleLoopAutoSubmit();
					};
				}
				return async () => {
					this.#enableLoopMode(limit, condition, prompt !== undefined);
					if (prompt !== undefined) this.setLoopPrompt(prompt);
				};
			}
		}
		return invalid("Unknown mode or action.");
	}

	recordLocalSubmission(text: string, imageCount = 0, richText?: readonly RichTextPart[]): () => void {
		if (this.isKnownSlashCommand(text)) return () => {};
		const display = richText ? richTextToPlainCopy(obfuscateRichText(richText, this.session.obfuscator)) : text;
		return this.#recordLocalSubmissionSignature(`${display}\u0000${imageCount}`);
	}

	#recordLocalSubmissionSignature(signature: string): () => void {
		this.locallySubmittedUserSignatures.add(signature);
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			this.locallySubmittedUserSignatures.delete(signature);
		};
	}

	async withLocalSubmission<T>(
		text: string,
		fn: () => Promise<T>,
		options?: { imageCount?: number; richText?: readonly RichTextPart[] },
	): Promise<T> {
		const dispose = this.recordLocalSubmission(text, options?.imageCount ?? 0, options?.richText);
		try {
			return await fn();
		} catch (err) {
			dispose();
			throw err;
		}
	}
	clearOptimisticUserMessage(): void {
		this.optimisticUserMessageSignature = undefined;
		this.#pendingSubmissionDispose?.();
		this.#pendingSubmissionDispose = undefined;
		this.#finalizeOptimisticUserMessage();
	}

	/** A raw command stays removable until message_start can replace it with its canonical card. */
	#finalizeOptimisticUserMessage(): void {
		for (const block of this.#optimisticUserMessageBlocks) this.shell.transcript.settle(block);
		this.#optimisticUserMessageBlocks = [];
	}

	replaceOptimisticUserMessage(
		message: AgentMessage,
		options?: { imageLinks?: readonly (string | undefined)[] },
	): void {
		for (const block of this.#optimisticUserMessageBlocks) this.shell.transcript.remove(block);
		this.clearOptimisticUserMessage();
		this.addMessageToChat(message, options);
	}

	/** Render a `/skill:` row before its awaited dispatch so a slow preflight does not hide it (#8895). */
	renderOptimisticSkillMessage(
		message: AgentMessage,
		options?: { imageLinks?: readonly (string | undefined)[] },
	): void {
		this.clearOptimisticSkillMessage();
		this.optimisticSkillMessagePending = true;
		// Held live so it stays removable until reconcile instead of retiring mid-preflight (#11217).
		this.#optimisticSkillMessageBlocks = this.#uiHelpers.addMessageToChat(message, { ...options, live: true });
		this.ensureWorkingRow();
	}

	/**
	 * Reconcile the optimistic `/skill:` row with the canonical message: a row that already retired into
	 * scrollback is adopted in place (#11217); otherwise it is replaced by the appended canonical message.
	 */
	reconcileOptimisticSkillMessage(message: AgentMessage): void {
		this.optimisticSkillMessagePending = false;
		const blocks = this.#optimisticSkillMessageBlocks;
		this.#optimisticSkillMessageBlocks = [];
		const transcript = this.shell.transcript;
		const present = blocks.filter(block => transcript.blocks().includes(block));
		if (present.length > 0 && present.every(block => transcript.retired(block))) {
			for (const block of present) transcript.settle(block);
			// The adopted card now stands for the canonical message (rewind, presenters, link lookups).
			const card = present.at(-1)!;
			this.transcriptBlocks.set(message, card);
			this.#presenter.register(card, { kind: "message", message });
			return;
		}
		for (const block of blocks) transcript.remove(block);
		this.addMessageToChat(message);
	}

	/** Drop the optimistic `/skill:` row when dispatch fails or bails before the message reaches the agent. */
	clearOptimisticSkillMessage(): void {
		const wasPending = this.optimisticSkillMessagePending;
		this.optimisticSkillMessagePending = false;
		if (wasPending && !this.viewSession.isStreaming && this.viewSession.runStartedAt === undefined) {
			this.clearWorking("turn");
		}
		if (this.#optimisticSkillMessageBlocks.length === 0) return;
		for (const block of this.#optimisticSkillMessageBlocks) this.shell.transcript.remove(block);
		this.#optimisticSkillMessageBlocks = [];
	}

	startPendingSubmission(
		input: {
			text: string;
			richText?: readonly RichTextPart[];
			images?: ImageContent[];
			imageLinks?: (string | undefined)[];
			audios?: AudioContent[];
			customType?: string;
			display?: boolean;
			streamingBehavior?: "steer" | "followUp";
			followUps?: PromptFollowUp[];
		},
		options?: { preserveDraft?: boolean; clearEditor?: boolean },
	): SubmittedUserInput {
		const submission = {
			submittedAt: Date.now(),
			text: input.text,
			richText: input.richText,
			images: input.images,
			imageLinks: input.imageLinks,
			audios: input.audios,
			customType: input.customType,
			display: input.display,
			streamingBehavior: input.streamingBehavior,
			followUps: input.followUps,
			cancelled: false,
			started: false,
		};
		if (submission.customType !== "goal-continuation") {
			this.#pendingGoalContinuationTurns = 0;
			this.syncIdleMaintenanceView();
		}
		this.#pendingSubmittedInput = submission;
		this.#pendingSubmissionPreservesDraft = options?.preserveDraft === true;
		// Known `/skill:` text dispatches as a custom message with its own canonical row: no optimistic user row.
		if (!submission.customType && !isKnownSkillCommand(this, submission.text, submission.richText)) {
			this.#resetGoalContinuationSuppression();
			const preview = obfuscateRichText(submission.richText ?? submission.text, this.session.obfuscator);
			const display = richTextToPlainCopy(preview);
			const signature = `${display}\u0000${submission.images?.length ?? 0}`;
			this.optimisticUserMessageSignature = signature;
			if (!this.isKnownSlashCommand(submission.text))
				this.#pendingSubmissionDispose = this.#recordLocalSubmissionSignature(signature);
			this.#replayOptimisticUserMessage(preview, display);
		} else {
			this.clearOptimisticUserMessage();
		}
		if (!options?.preserveDraft && options?.clearEditor !== false) this.composer.setDraft("");
		this.ensureWorkingRow();
		return submission;
	}

	cancelPendingSubmission(): boolean {
		const submission = this.#pendingSubmittedInput;
		if (!submission || submission.started) return false;
		const preserveDraft = this.#pendingSubmissionPreservesDraft;

		submission.cancelled = true;
		this.#pendingSubmittedInput = undefined;
		this.clearOptimisticUserMessage();
		this.#working.setMessage(undefined);
		if (submission.customType === "goal-continuation") this.#releaseGoalContinuationTurn();
		this.clearWorking("turn");
		if (!submission.customType && !preserveDraft) {
			// Keep anything typed or attached since Enter cleared the draft, after the recovered input.
			const composer = this.composer;
			const restored = recoveredPrompt(submission);
			const later = composer.richText();
			const images = [...restored.images, ...composer.pendingImages];
			const links = [...restored.images.map((_, i) => restored.links?.[i]), ...composer.pendingImageLinks];
			this.rebuildChatFromMessages();
			composer.setRichText(
				later.length
					? [restored.richText, "\n", shiftImageAtoms(later, restored.images.length)]
					: restored.richText,
				images,
				links,
			);
		}
		this.updateEditorBorderColor();
		return true;
	}

	/**
	 * Esc on a turn whose model has not answered yet — no text, reasoning, or tool call:
	 * withdraw it like a cancelled submission so its prompt returns to the editor. False once
	 * any output exists, leaving the press to stop the turn the ordinary way.
	 */
	restoreUnstartedTurn(beforeAbort?: () => void): boolean {
		if (this.focusedAgentId || this.collabGuest) return false;
		if (!this.session.isStreaming || this.#turnProducedOutput()) return false;
		beforeAbort?.();
		void this.#selectorController.restoreUnstartedTurn();
		return true;
	}

	/** Whether the running turn emitted any assistant content yet: text, reasoning, a tool call, an image. */
	#turnProducedOutput(): boolean {
		const hasOutput = (message: AgentMessage | null): boolean =>
			message?.role === "assistant" &&
			message.content.some(block => {
				switch (block.type) {
					case "text":
						return block.text.trim().length > 0;
					case "thinking":
						return block.thinking.trim().length > 0;
					case "fallback":
						return false;
					default:
						return true;
				}
			});
		const state = this.session.state;
		if (hasOutput(state.streamMessage)) return true;
		for (let i = state.messages.length - 1; i >= 0; i--) {
			const message = state.messages[i]!;
			if (message.role === "assistant") return hasOutput(message);
			if (message.role === "toolResult") return true;
			if (message.role === "user") return false;
		}
		return false;
	}

	/** Hand a prompt the session dropped before dispatch (never persisted) back to the editor. */
	restoreDroppedPrompt(prompt: DroppedPrompt): void {
		this.clearOptimisticUserMessage();
		this.#working.setMessage(undefined);
		this.clearWorking("turn");
		this.rebuildChatFromMessages();
		// A /btw inject keeps its own retry.
		if (this.#btwController.reclaimDroppedPrompt(prompt)) return;
		// The rebuild drops transient notices, including the one that refused this prompt.
		if (prompt.reason) this.showError(prompt.reason);
		// The drop arrives asynchronously: never clobber a draft typed meanwhile.
		if (!this.composer.text().trim()) {
			const restored = recoveredPrompt(prompt);
			this.composer.setRichText(restored.richText, restored.images, restored.links);
		}
	}

	markPendingSubmissionStarted(input: SubmittedUserInput): boolean {
		if (this.#pendingSubmittedInput !== input || input.cancelled) return false;
		input.started = true;
		this.#pendingSubmissionPreservesDraft = false;
		const annotationStateKey = this.#planReviewAnnotationStateBySubmission.get(input);
		if (annotationStateKey) {
			this.#planReviewAnnotationStateBySubmission.delete(input);
			this.#planReviewAnnotationState.delete(annotationStateKey);
		}
		return true;
	}

	finishPendingSubmission(input: SubmittedUserInput): void {
		// A started continuation the session refused or dropped gets no `agent_end` to release its reservation.
		if (input.customType === "goal-continuation" && input.started && !input.dispatched) {
			this.#releaseGoalContinuationTurn();
		}
		if (this.#pendingSubmittedInput !== input) return;
		this.#pendingSubmittedInput = undefined;
		if (this.session.isStreaming || this.streaming) {
			this.#pendingSubmissionDispose = undefined;
			return;
		}
		this.clearOptimisticUserMessage();
		this.#working.setMessage(undefined);
		this.clearWorking("turn");
	}

	#releaseGoalContinuationTurn(): void {
		this.#pendingGoalContinuationTurns = Math.max(0, this.#pendingGoalContinuationTurns - 1);
		this.syncIdleMaintenanceView();
	}

	#syncEditorMaxHeight(): void {
		// The terminal's attachment band (the chips' card) takes rows above the editor; reserve them
		// so a draft with attached images cannot push the composer past the screen's bottom. Tern
		// draws attachments itself.
		const native = this.shell.native();
		const lines = computeEditorMaxHeight(this.shell.size().rows, native ? 0 : this.composer.chipsBandRows());
		// The terminal composer's two border rows come out of the budget; Tern's editor has none.
		this.composer.setMaxLines(native ? lines : Math.max(1, lines - 2));
	}

	/** Charts under tables per `tui.autoGraph`: `smart` asks the judge; `auto` only while it is native (checked per table). */
	#applyAutoGraphSetting(): void {
		const mode = cfgTuiAutoGraph.get(this.settings);
		if (mode === "off" || mode === "always") {
			setTableCharts(mode);
			return;
		}
		setTableCharts("smart", request =>
			mode === "auto" && !hasNativeJudge(this.settings, this.session.modelRegistry, this.session.model)
				? undefined
				: pickTableChart(request, this.session.tableChartJudge()),
		);
	}

	#syncTranscriptDisplaySettings(): void {
		const display = this.#display;
		display.showImages.set(cfgTerminalShowImages.get(this.settings));
		display.renderSvg.set(cfgTuiRenderSvg.get(this.settings));
		display.renderEmbeds.set(cfgTuiRenderEmbeds.get(this.settings));
		display.shellVisualization.set(cfgDisplayShellVisualization.get(this.settings));
		display.mcpMarkdown.set(cfgMcpRenderMarkdownResults.get(this.settings));
		display.readPreview.set(cfgReadToolResultPreview.get(this.settings));
		display.usageItems.set(usageItems(this.settings));
		setMarkdownLook({
			colorful: cfgTuiColorfulMarkdown.get(this.settings),
			mermaid: cfgTuiRenderMermaid.get(this.settings),
			linkUrls: cfgTuiShowLinkUrl.get(this.settings),
			codeFrame: cfgTuiCodeFrame.get(this.settings),
		});
	}

	/** Live UI side effects for settings changed through any path; a bulk reload rebuilds the transcript at most once. */
	#applyUiSettingChanges(next: LiveUiSettings, previous: LiveUiSettings): void {
		const any = (...ids: (keyof LiveUiSettings)[]) => ids.some(id => !Bun.deepEquals(next[id], previous[id]));
		const anyPrefixed = (prefix: string): boolean => {
			for (const id in next) if (id.startsWith(prefix) && any(id as keyof LiveUiSettings)) return true;
			return false;
		};
		let rebuildChat = false;
		let resetDisplay = false;

		if (any("showHardwareCursor"))
			this.composer.setCaret(cfgShowHardwareCursor.get(this.settings) ? "terminal" : "drawn");
		if (any("tui.imeSafeCursor")) this.#frame.setImeSafeCursor(cfgTuiImeSafeCursor.get(this.settings));
		if (any("tui.pinComposerBottom", "tui.completeScrollback", "display.streamingScrollback"))
			this.#syncFrameSettings();
		if (any("tui.workingTimer", "tui.workingTimerMinSeconds")) this.statusLine.refresh();
		if (any("tui.resizeScrollback")) this.#frame.setResizeScrollback(cfgTuiResizeScrollback.get(this.settings));
		if (any("autocompleteMaxVisible"))
			this.composer.setAutocompleteMaxVisible(cfgAutocompleteMaxVisible.get(this.settings));
		if (any("composer.shape", "composerStyle.footerMode")) this.syncComposerShape();
		if (any("spelling.autocomplete")) this.#wordCompletion.setMethod(cfgSpellingAutocomplete.get(this.settings));
		if (anyPrefixed("tui.vim")) this.#applyVimModeSetting();
		if (any("display.pinnedAgents")) this.applyPinnedAgentsSetting();
		if (any("todo.hud")) this.applyTodoHudSetting();
		if (any("display.subagentLivePreview")) this.#renderSubagentList();
		const composerPrediction = this.#eventController.composerPrediction;
		if (
			(any("composer.predictions") && !next["composer.predictions"]) ||
			// Alternatives already offered would keep their list until the next turn.
			(any("composer.predictionAlternatives") &&
				!next["composer.predictionAlternatives"] &&
				(composerPrediction.choices?.length ?? 0) > 1)
		) {
			composerPrediction.cancel();
		}
		if (any("compaction.enabled", "compaction.methodOrder")) {
			this.statusLine.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		}
		if (
			any(
				"compaction.idleEnabled",
				"compaction.idleThresholdTokens",
				"compaction.idleMethodOrder",
				"compaction.spotlightTargetTokens",
				// The model's own trigger lowers the idle threshold for a pending switch.
				"compaction.enabled",
				"compaction.thresholdPercent",
				"compaction.thresholdTokens",
				"compaction.reserveTokens",
				"compaction.modelOverrides",
				"compaction.modelThresholds",
				"compaction.modelThresholdsEnabled",
			)
		) {
			this.syncComposerState();
		}

		// Field comparisons skip effects the keybinding toggles already applied. The blocks read
		// these flags reactively; rows already in scrollback change only with a replay.
		const toolActivity = cfgDisplayToolActivity.get(this.settings);
		if (any("display.toolActivity") && toolActivity !== this.toolActivity) {
			this.toolActivity = toolActivity;
			// A new mode starts folded: Ctrl+O left on would draw every concise row as its full card.
			this.toolOutputExpanded = false;
			resetDisplay = true;
		}
		if (any("terminal.showImages", "display.shellVisualization", "display.usage.enabled", "display.usage.items")) {
			this.#syncTranscriptDisplaySettings();
		}
		if (any("tui.autoGraph")) {
			this.#applyAutoGraphSetting();
			rebuildChat = true;
		}
		if (any("terminal.showImages")) resetDisplay = true;
		// Images in scrollback were committed under the old budget; the replay redraws them under the new one.
		if (any("tui.maxInlineImages")) {
			this.shell.host?.driver.images.setBudget(next["tui.maxInlineImages"]);
			resetDisplay = true;
		}
		// Thinking flags named as their settings; prose-only changes the built rows, so it rebuilds.
		for (const id of ["hideThinkingBlock", "proseOnlyThinking", "expandThinkingBlocks"] as const) {
			if (!any(id) || next[id] === this[id]) continue;
			this[id] = next[id];
			if (id === "proseOnlyThinking") rebuildChat = true;
			else resetDisplay = true;
		}

		// These are baked in at build time: rebuild, then retire rows already in native scrollback.
		if (
			any(
				"display.advisorCollapsedLines",
				"display.collapseCommandCards",
				"display.shellVisualization",
				"display.cacheMissMarker",
				"display.collapseCompacted",
				"display.stepSummaries",
				"display.usage.enabled",
				"display.usage.items",
			)
		) {
			rebuildChat = true;
		}
		if (
			any(
				"tui.colorfulMarkdown",
				"tui.showLinkUrl",
				"tui.renderMermaid",
				"tui.codeFrame",
				"tui.renderSvg",
				"tui.renderEmbeds",
			)
		) {
			this.#syncTranscriptDisplaySettings();
			resetDisplay = true;
		}
		// The rebuild keeps the streaming reply's components, so hand them the new renderers directly.
		if (any("extensionRenderers.assistantText")) {
			this.closeLinkBrowser();
			this.#applyExtensionLinks();
			this.#presenter.refreshRenderers();
			this.#eventController.applyAssistantTextRenderers();
			rebuildChat = true;
		}
		if (any("extensionRenderers.transcriptPresenters")) this.#syncTranscriptPresenters();
		// Rows in scrollback were written with the old link and heading forms.
		if (any("tui.hyperlinks", "tui.textSizing")) {
			this.#syncFrameSettings();
			resetDisplay = true;
		}
		if (
			any(
				"tui.screen",
				"tui.copyOnSelect",
				"tui.wheelLines",
				"tui.scrollbar",
				"tui.exitTranscript",
				"tui.fullscreenMouse",
			)
		)
			this.#syncFrameSettings();
		if (any("tui.titleState")) setTerminalTitleStateEnabled(cfgTuiTitleState.get(this.settings));
		if (any("tui.titleSpinner")) setTerminalTitleSpinnerStyle(cfgTuiTitleSpinner.get(this.settings));
		if (any("tui.titlePrefix")) setTerminalTitlePrefix(cfgTuiTitlePrefix.get(this.settings));
		if (any("terminal.programStatus")) setProgramStatusEnabled(cfgTerminalProgramStatus.get(this.settings));
		if (any("motion")) {
			setTerminalTitleSpinnerInterval(next.motion.titleSpinnerInterval);
			this.#syncFrameSettings();
		}

		if (anyPrefixed("statusLine.") || any("git.enabled")) this.statusLine.reloadSettings();
		if (any("git.childRepoDiscovery")) this.statusLine.invalidateVcs();
		if (any("statusLine.sessionAccent")) this.#handleSessionAccentInputsChanged();
		// Advisor runtime start/stop has no session event; repaint its status segment.
		if (any("advisor.enabled", "advisor.maxNotesPerUpdate", "tier.advisor")) this.statusLine.refresh();

		if (rebuildChat) this.rebuildChatFromMessages();
		else if (resetDisplay) this.shell.host?.replayHistory();
	}

	syncComposerShape(): void {
		this.#frame.setShape(cfgComposerShape.get(settings));
		this.#frame.footerMode.set(cfgComposerStyleFooterMode.get(settings));
		this.updateEditorBorderColor();
	}

	/** The viewed session's extension link schemes, as last pushed to the Markdown painter. */
	#linkSchemes: readonly string[] = [];

	/** Push the viewed session's link schemes to the Markdown painter (only while links route here); true when changed. */
	#applyExtensionLinks(): boolean {
		const viewed = this.viewSession.extensionRunner;
		viewed?.followSuspension(this.session.extensionRunner);
		const schemes = this.#extensionLinkClicksAvailable() ? [...(viewed?.getLinkSchemes() ?? [])].sort() : [];
		const changed =
			schemes.length !== this.#linkSchemes.length || schemes.some((scheme, i) => scheme !== this.#linkSchemes[i]);
		this.#linkSchemes = schemes;
		setLinkSchemes(schemes);
		return changed;
	}

	/** Schemes are registered, Tern does not route clicks itself, and a hint key or `tui.mouse` can pick links. */
	#extensionLinkClicksAvailable(): boolean {
		const schemes = this.viewSession.extensionRunner?.getLinkSchemes() ?? [];
		if (schemes.length === 0 || this.shell.native()) return false;
		return this.#mouseCapture || this.keybindings.keysFor("app.links.hint").length > 0;
	}

	/** Re-evaluate link routing (mouse capture, native rendering, bindings, schemes changed). */
	syncExtensionLinks(): void {
		if (this.#applyExtensionLinks()) this.#redrawExtensionLinks();
	}

	/** Close the stale link browser and replay scrollback so retired rows draw the new links. */
	#redrawExtensionLinks(): void {
		this.closeLinkBrowser();
		this.#presenter.refreshRenderers();
		this.#eventController.applyAssistantTextRenderers();
		this.shell.host?.replayHistory();
	}

	/** Raise `link_activate` for `url` on the extension runner of the transcript it was drawn in. */
	#activateLink(url: string, runner: ExtensionRunner | undefined): boolean {
		if (!runner) return false;
		// A focused subagent's runner is headless: hand its handler the UI drawing that transcript.
		runner.emitLinkActivate(url, this.session.extensionRunner?.getUIContext()).catch((error: unknown) => {
			logger.warn("link_activate dispatch failed", { url, error: String(error) });
		});
		return true;
	}

	#onTranscriptSelect(href: string): void {
		const colon = href.indexOf(":");
		if (colon <= 0 || !this.#linkSchemes.includes(href.slice(0, colon).toLowerCase())) return;
		this.#activateLink(href, this.viewSession.extensionRunner);
	}

	/** Link-hint mode: the link browser tags every extension link of the viewed transcript. */
	startLinkHints(): boolean {
		if (this.#linkSchemes.length === 0) return false;
		if (!this.openLinkBrowser() && !this.#linkBrowser) this.showStatus("No extension links in the transcript");
		return true;
	}

	/** Tags are typed into the link browser, which holds the keys while open. */
	get linkHintsActive(): boolean {
		return false;
	}

	typeLinkHint(_letter: string): void {
		this.closeLinkBrowser();
	}

	cancelLinkHints(): void {
		this.closeLinkBrowser();
	}

	/** The viewed branch's replies as the link browser reads them (a streaming reply as far as it came). */
	#linkReplies(): LinkReply[] {
		const view = this.viewSession;
		const replies: LinkReply[] = [];
		const renderers = view.extensionRunner?.getAssistantTextRenderers() ?? [];
		// A reply as the transcript draws it: the extensions' text renderers may add links.
		const drawn = (message: AssistantMessage, streaming: boolean): string => {
			if (renderers.length === 0) return this.extractAssistantText(message);
			const copy = structuredClone(message);
			let text = "";
			message.content.forEach((content, index) => {
				if (content.type === "text") text += renderAssistantText(renderers, copy, index, content.text, streaming);
			});
			return text.trim();
		};
		for (const entry of view.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const text = drawn(entry.message, false);
			if (text) replies.push({ id: entry.id, text });
		}
		const streaming = view.isStreaming ? this.streamingMessage : undefined;
		if (streaming) replies.push({ id: "omp:link-browser-streaming-reply", text: drawn(streaming, true) });
		return replies;
	}

	openLinkBrowser(): boolean {
		if (this.#linkBrowser || this.#linkSchemes.length === 0) return false;
		const runner = this.viewSession.extensionRunner;
		const replies = signal<readonly LinkReply[]>(this.#linkReplies());
		if (!hasExtensionLinks(replies.peek(), this.#linkSchemes)) return false;
		const schemes = this.#linkSchemes;
		const handle = this.shell.overlays.show(
			() =>
				jsx(LinkBrowser, {
					replies,
					schemes,
					rows: () => this.shell.size().rows,
					onActivate: (url: string) => {
						this.closeLinkBrowser();
						this.#activateLink(url, runner);
					},
					onClose: () => this.closeLinkBrowser(),
				}),
			{ onClose: () => (this.#linkBrowser = undefined) },
		);
		this.#linkBrowser = { replies, handle };
		return true;
	}

	closeLinkBrowser(): void {
		const open = this.#linkBrowser;
		if (!open) return;
		this.#linkBrowser = undefined;
		open.handle.close();
	}

	rerenderInLinkBrowser(_timestamp: number): void {
		this.#linkBrowser?.replies.set(this.#linkReplies());
	}

	/** Install the main session's transcript presenters (subagent views and collab guests draw stock cards); true when changed. */
	#applyTranscriptPresenters(): boolean {
		const runner = this.viewSession === this.session && !this.collabGuest ? this.session.extensionRunner : undefined;
		return this.#presenter.setPresenters(runner?.getTranscriptPresenters() ?? []);
	}

	#syncTranscriptPresenters(): void {
		if (this.#applyTranscriptPresenters()) this.refreshTranscriptPresentation();
	}

	refreshTranscriptPresentation(ids?: ReadonlySet<string>): void {
		this.#presenter.refreshPresentation(ids);
	}

	redrawTranscriptBlocks(
		blocks: Iterable<TranscriptBlock>,
		redraw: (block: TranscriptBlock, entry: TranscriptEntry | undefined) => boolean,
	): void {
		this.shell.transcript.redraw(blocks, block => redraw(block, this.#presenter.transcriptEntry(block)));
	}

	#handleSessionAccentInputsChanged(): void {
		this.statusLine.refresh();
		this.updateEditorBorderColor();
	}

	updateEditorBorderColor(): void {
		const accentEnabled = !isSettingsInitialized() || cfgStatusLineSessionAccent.get(settings) !== false;
		const sessionName = accentEnabled ? this.sessionManager.getSessionName() : undefined;
		const inputMode = this.isBashMode ? "bash" : this.isPythonMode ? "python" : this.isBtwMode ? "btw" : undefined;
		const color = composerBorderColor({
			inputMode,
			vimMode: this.composer.vimMode(),
			sessionName,
			thinkingLevel: this.viewSession.thinkingLevel ?? ThinkingLevel.Off,
		});
		// A focused subagent's view fades the outline so the borrowed session reads as such.
		this.composer.setBorderColor(color, this.focusedAgentId !== undefined);
		this.syncComposerState();
	}

	/** Refresh the composer's mode chips and pending cold-resume/model-switch compaction indicator. */
	syncComposerState(): void {
		this.#composerHintRevision.set(this.#composerHintRevision.peek() + 1);
		const draft = untrack(this.composer.text).trimStart();
		const viewing = this.#viewingLineage();
		const tangent = untrack(this.#tangents.focused);
		const pendingCompaction = this.viewSession.getPendingColdCompaction?.();
		// The preview may have started a Spotlight access probe; its answer can change the chip's method.
		const probe = this.viewSession.spotlightAccessProbe?.();
		if (probe && probe !== this.#watchedSpotlightProbe) {
			this.#watchedSpotlightProbe = probe;
			void probe.then(() => this.syncComposerState());
		}
		this.composer.setState({
			running: this.#working.kind !== undefined || this.session.isStreaming,
			...(this.isBashMode
				? { shell: { kind: "bash", excluded: draft.startsWith("!!") } }
				: this.isPythonMode
					? { shell: { kind: "python", excluded: draft.startsWith("$$") } }
					: this.isBtwMode
						? { shell: { kind: "btw", excluded: false } }
						: {}),
			...(untrack(() => this.isBtwFocused) ? { btw: true } : {}),
			...(tangent !== undefined ? { tangent } : {}),
			...(viewing ? { viewing } : {}),
			...(untrack(() => this.#extensionUiController.composerAsk()) === "skip" ? { skipsAsk: true } : {}),
			...(pendingCompaction
				? {
						pendingCompaction: {
							method: pendingCompaction.method,
							reason: pendingCompaction.reason,
							...(pendingCompaction.targetTokens !== undefined
								? { targetTokens: pendingCompaction.targetTokens }
								: {}),
						},
					}
				: {}),
		});
	}

	/** The focused subagent and its live ancestors below main, outermost first; undefined on the main session. */
	#viewingLineage(): string[] | undefined {
		const id = this.focusedAgentId;
		if (!id) return undefined;
		const registry = AgentRegistry.global();
		const lineage = [id];
		for (
			let parent = registry.get(id)?.parentId;
			parent && parent !== MAIN_AGENT_ID && !lineage.includes(parent) && registry.get(parent);
			parent = registry.get(parent)?.parentId
		) {
			lineage.unshift(parent);
		}
		return lineage;
	}

	#subagentTreeCost = 0;
	#subagentTreeAiu: AiuTotals | undefined;

	/** Refresh the running-subagents badge and (locally) the subagent-tree spend; true when anything changed. */
	syncRunningSubagentBadge(): boolean {
		const registry = getRunningSubagentBadgeRegistry(this.collabGuest, AgentRegistry.global());
		if (this.#agentRegistrySubscriptionTarget !== registry) {
			this.#agentRegistryUnsubscribe?.();
			this.#agentRegistrySubscriptionTarget = registry;
			// A roster restore emits one event per agent: coalesce through the observer scheduler.
			this.#agentRegistryUnsubscribe = registry.onChange(() => this.#scheduleObserverUiSync());
		}
		const agentIds = getRunningSubagentBadgeAgentIds(registry);
		if (this.#runningSubagentCount !== agentIds.length) {
			this.#runningSubagentCount = agentIds.length;
			this.#composerHintRevision.set(this.#composerHintRevision.peek() + 1);
		}
		const inspectable = getInspectableSubagentCount(registry);
		const inspectableChanged = inspectable !== this.#inspectableSubagentCount;
		this.#inspectableSubagentCount = inspectable;
		const agentsChanged = this.statusLine.setRunningSubagents(agentIds);
		let tree: AgentTreeSpend | undefined;
		if (!this.collabGuest) {
			// Registers a resumed root's persisted subagents once per stay; the registry changes it makes re-sync this.
			void this.session.hydratePersistedSubagents();
			tree = this.session.getSubagentTreeSpend();
		}
		const treeCost = tree?.cost ?? 0;
		const treeAiu = tree ? sessionAiu(tree.aiu) : undefined;
		const costChanged = this.#subagentTreeCost !== treeCost;
		const aiuChanged =
			this.#subagentTreeAiu?.nano !== treeAiu?.nano || this.#subagentTreeAiu?.unknownCalls !== treeAiu?.unknownCalls;
		this.#subagentTreeCost = treeCost;
		this.#subagentTreeAiu = treeAiu;
		if (costChanged || aiuChanged) this.statusLine.setModes({ subagentTreeCost: treeCost, subagentTreeAiu: treeAiu });
		const changed = agentsChanged || costChanged || aiuChanged || inspectableChanged;
		if (changed) this.#syncHudPills();
		return changed;
	}

	/** Placeholder for the empty composer; see `COMPOSER_HINTS` for the registered hints. */
	#composerHint(): TspText | undefined {
		this.#composerHintRevision();
		// An ask above holding the keys: its key hints; the keys here: what typing does.
		if (this.#extensionUiController.composerAsk()) {
			const keys = this.#extensionUiController.askKeyHints();
			return keys === undefined ? ASK_COMPOSER_HINT : [{ t: keys, s: "dim" }];
		}
		return resolveComposerHint({
			runningAgents: this.#runningSubagentCount,
			focusedOnAgent: this.focusedAgentId !== undefined,
			conversationStarted: this.viewSession.messages.length > 0,
			keybindings: this.keybindings,
			uses: id => hintUsage.get(id),
		});
	}

	/** Tern's empty-composer text: `/btw`, the ask above, the focused subagent, else the session title in italics. */
	#nativeComposerPlaceholder(): TspText | undefined {
		this.#composerHintRevision();
		if (this.isBtwFocused) return "Ask about this…";
		const tangent = this.#tangents.focused();
		if (tangent !== undefined) return `Message ${tangent}`;
		if (this.#extensionUiController.composerAsk()) return NATIVE_ASK_PLACEHOLDER;
		const agent = this.focusedAgentId;
		if (agent !== undefined) return `Message ${agent}`;
		const title = this.sessionManager.getSessionName();
		return title ? [{ t: title, s: "em" }] : undefined;
	}

	rebuildChatFromMessages(): void {
		this.#uiHelpers.discardParkedView();
		// Mid-stream rebuilds replay committed messages only: the in-flight reply and its pending tool calls keep
		// their live blocks in place, the replay lands above them (#3656).
		const transcript = this.shell.transcript;
		const live = new Set<TranscriptBlock>();
		const livePendingTools = new Map<string, PendingTool>();
		if (this.viewSession?.isStreaming) {
			if (this.streaming) live.add(this.streaming.block);
			for (const segment of this.#eventController.liveAssistantSegments()) live.add(segment.block);
			for (const reply of this.#eventController.liveToolReplies()) live.add(reply.block);
			for (const [id, tool] of this.pendingTools) {
				livePendingTools.set(id, tool);
				live.add(tool.block);
			}
		}
		for (const tool of this.#eventController.takeDisplaceableComponents()) {
			tool.seal();
		}
		const context = this.viewSession.buildTranscriptSessionContext({
			collapseCompactedHistory: cfgDisplayCollapseCompacted.get(settings),
		});
		const preservedLiveToolCallIds = new Set<string>();
		// A call whose result already landed in the replay is drawn by the replay (#6516), except a running
		// background job's (later frames still fill its block, unless it follows the viewport only) and a read
		// group another pending read still shares.
		const native = this.shell.native();
		for (const message of context.messages) {
			if (message.role !== "toolResult") continue;
			const resolved = livePendingTools.get(message.toolCallId);
			if (!resolved) continue;
			const details = message.details as { async?: { state?: string } } | undefined;
			if (details?.async?.state === "running" && !followsViewportOnly(message.toolName, native)) {
				preservedLiveToolCallIds.add(message.toolCallId);
				continue;
			}
			livePendingTools.delete(message.toolCallId);
			if ([...livePendingTools.values()].includes(resolved)) {
				preservedLiveToolCallIds.add(message.toolCallId);
				continue;
			}
			live.delete(resolved.block);
		}
		this.transcriptBlocks = new WeakMap();
		this.#frame.welcomeBlock = undefined;
		// One update for the whole replay: in Tern each update walks the whole transcript.
		batch(() => {
			transcript.retain(live);
			this.#headerBlocks = [];
			const anchor = transcript.blocks()[0];
			transcript.setInsertionPoint(anchor);
			try {
				if (!cfgStartupQuiet.get(settings)) this.#frame.showWelcome();
				this.#syncHeaderExtras();
				this.renderSessionContext(context, { preservedLiveToolCallIds });
			} finally {
				transcript.setInsertionPoint(undefined);
			}
		});
		// `renderSessionContext` clears `pendingTools`: restore the in-flight entries so deltas route into them.
		for (const [id, tool] of livePendingTools) this.pendingTools.set(id, tool);
		this.#eventController.reconcileReadGroupAfterRebuild();
		void this.#btwController.placeNotes();
		// Before its `message_start`, the just-submitted message lives only in the optimistic row (#2372).
		this.#replayOptimisticUserMessage();
	}

	#replayOptimisticUserMessage(preview?: readonly RichTextPart[], display?: string): void {
		if (!this.optimisticUserMessageSignature) return;
		const submission = this.#pendingSubmittedInput;
		if (!submission || submission.cancelled || submission.customType) return;
		const parts = preview ?? obfuscateRichText(submission.richText ?? submission.text, this.session.obfuscator);
		this.#finalizeOptimisticUserMessage();
		this.#optimisticUserMessageBlocks = this.addMessageToChat(
			{
				role: "user",
				content: [{ type: "text", text: display ?? richTextToPlainCopy(parts) }, ...(submission.images ?? [])],
				richText: submission.richText || parts.some(part => typeof part !== "string") ? parts : undefined,
				attribution: "user",
				timestamp: submission.submittedAt,
			},
			{ imageLinks: submission.imageLinks, live: true },
		);
	}

	#getActiveSubagentDescriptions(): string[] {
		return this.#observerRegistry.getSessions().flatMap(session => {
			if (session.kind !== "subagent" || session.status !== "active") return [];
			const candidate =
				session.description?.trim() || session.progress?.description?.trim() || session.label?.trim();
			return candidate ? [candidate] : [];
		});
	}

	#cancelTodoAutoClearTimer(): void {
		this.#todoAutoClearGeneration++;
		if (this.#todoAutoClearTimer) {
			clearTimeout(this.#todoAutoClearTimer);
			this.#todoAutoClearTimer = undefined;
		}
	}

	#syncTodoHudState(owner: AgentViewSession): void {
		this.#cancelTodoAutoClearTimer();
		const phases = this.todoPhases;
		const persisted = getTodoHudVisibility(owner.sessionManager.getBranch(), phases);
		this.#todoHudHidden = persisted === "dismissed";
		if (persisted || phases.length === 0) return;
		const tasks = phases.flatMap(phase => phase.tasks);
		if (tasks.length === 0 || tasks.some(task => !isClosedTodo(task))) return;
		const delaySeconds = cfgTasksTodoClearDelay.get(owner.settings);
		if (!Number.isFinite(delaySeconds) || delaySeconds < 0) return;
		const isCurrent = this.#todoHudSnapshot(owner);
		const persistAndHide = async (): Promise<void> => {
			this.#todoAutoClearTimer = undefined;
			await owner.settleInFlightMessagePersistence();
			if (!isCurrent()) return;
			const data = createTodoHudStateData(owner.sessionManager.getBranch(), this.todoPhases, "dismissed");
			if (!data) return;
			owner.sessionManager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, data);
			await owner.sessionManager.flush();
			if (!isCurrent()) return;
			this.#todoHudHidden = true;
			this.#renderTodoList();
		};
		this.#todoAutoClearTimer = setTimeout(() => {
			void persistAndHide().catch(error => logger.warn("Failed to persist TODO HUD dismissal", { error }));
		}, delaySeconds * 1000);
		this.#todoAutoClearTimer.unref?.();
	}

	/** A check that the todo HUD state captured now (owner, session, plan, timer generation) is still current. */
	#todoHudSnapshot(owner: AgentViewSession): () => boolean {
		const generation = this.#todoAutoClearGeneration;
		const snapshotKey = JSON.stringify(this.todoPhases);
		const sessionId = owner.sessionManager.getSessionId();
		const sessionFile = owner.sessionManager.getSessionFile();
		return () =>
			generation === this.#todoAutoClearGeneration &&
			this.#todoPhasesOwner === owner &&
			owner.sessionManager.getSessionId() === sessionId &&
			owner.sessionManager.getSessionFile() === sessionFile &&
			JSON.stringify(this.todoPhases) === snapshotKey;
	}

	/** The ctrl+p model-role chip track above the composer; it clears itself after a few seconds. */
	showModelCycleTrack(segments: readonly TrackSegment[], activeIndex: number): void {
		this.hud.modelCycle.show(
			segments.map(segment => segment.label),
			activeIndex,
		);
	}

	#scheduleObserverUiSync(): void {
		if (this.#observerUiSyncTimer) return;
		this.#observerUiSyncTimer = setTimeout(() => {
			this.#observerUiSyncTimer = undefined;
			this.#flushObserverUiSync();
		}, SUBAGENT_OBSERVER_UI_COALESCE_MS);
		this.#observerUiSyncTimer.unref?.();
	}

	#flushObserverUiSync(): void {
		this.syncRunningSubagentBadge();
		// Only the pending-todo highlight reads subagent descriptions: repaint, but never re-sync HUD state
		// (that would re-arm the auto-clear timer).
		const descriptionsChanged = this.#getActiveSubagentDescriptions().join("\n") !== this.#todoHudSubagentKey;
		if (descriptionsChanged) this.#renderTodoList();
		this.#renderSubagentList();
		if (this.#trayShown()) this.#syncTray();
	}

	#cancelObserverUiSyncTimer(): void {
		if (this.#observerUiSyncTimer) {
			clearTimeout(this.#observerUiSyncTimer);
			this.#observerUiSyncTimer = undefined;
		}
		clearTimeout(this.#subagentRateTimer);
		this.#subagentRateTimer = undefined;
	}

	#renderTodoList(): void {
		const descriptions = this.#getActiveSubagentDescriptions();
		this.#todoHudSubagentKey = descriptions.join("\n");
		const todo = this.hud.todo;
		batch(() => {
			todo.phases.set(this.todoPhases);
			todo.layout.set(this.todoLayout);
			todo.hidden.set(this.#todoHudHidden);
			todo.descriptions.set(descriptions);
		});
		setActiveTodoDescriptions(descriptions);
	}

	async #loadTodoList(source: AgentViewSession = this.session): Promise<void> {
		this.todoPhases = source.getTodoPhases();
		this.#todoPhasesOwner = source;
		this.#syncTodoHudState(source);
		this.#renderTodoList();
	}

	async #getPlanFilePath(): Promise<string> {
		return this.session.getPlanReferencePath() || "local://PLAN.md";
	}

	/** Plan-file resolution options for the current session (local:// root and cwd). */
	#planFileOptions(): { localProtocolOptions: LocalProtocolOptions; cwd: string } {
		return {
			localProtocolOptions: {
				getArtifactsDir: () => this.sessionManager.getArtifactsDir(),
				getSessionId: () => this.sessionManager.getSessionId(),
			},
			cwd: this.sessionManager.getCwd(),
		};
	}

	#resolvePlanFilePath(planFilePath: string): string {
		return resolvePlanFilePath(planFilePath, this.#planFileOptions());
	}

	#readPlanFile(planFilePath: string): Promise<string | null> {
		return readPlanFile(planFilePath, this.#planFileOptions());
	}

	#updatePlanModeStatus(): void {
		this.statusLine.setModes({
			plan: this.planModeEnabled,
			planPaused: this.planModePaused,
			planWorkflow: this.session.getPlanModeState()?.workflow ?? this.#pausedPlanModeState?.workflow,
		});
		this.#notifyModeChanged();
	}

	#updateVibeModeStatus(): void {
		this.statusLine.setModes({ vibe: this.vibeModeEnabled });
		this.#notifyModeChanged();
	}

	#updateMasterModeStatus(): void {
		this.statusLine.setModes({ master: this.masterModeEnabled });
		setTerminalTitleMaster(this.masterModeEnabled);
		this.#notifyModeChanged();
	}

	#updatePreciseModeStatus(): void {
		this.statusLine.setModes({ precise: this.preciseModeEnabled });
		this.#notifyModeChanged();
	}

	/** Anchored HUD of in-flight subagents, driven by observer-registry change events. */
	#renderSubagentList(): void {
		const hud = this.hud.subagents;
		const mode = cfgDisplayPinnedAgents.get(settings);
		this.#subagentHudRates.clear();
		clearTimeout(this.#subagentRateTimer);
		this.#subagentRateTimer = undefined;
		let anyLive = false;
		const rateOf = cfgComposerTokenRate.get(settings)
			? (id: string): SubagentRate | undefined => {
					// One reading per agent and render: rows, header sum and the focused working row agree.
					if (this.#subagentHudRates.has(id)) return this.#subagentHudRates.get(id);
					const session = AgentRegistry.global().get(id)?.session;
					const meter = session && isAgentViewSession(session) ? session.tokenRate : undefined;
					if (meter?.live) anyLive = true;
					const rate = meter?.rate();
					const reading = meter && rate != null ? { rate, live: meter.live } : undefined;
					this.#subagentHudRates.set(id, reading);
					return reading;
				}
			: undefined;
		const entries =
			mode === "off"
				? []
				: subagentEntries(
						this.#observerRegistry.getSessions(),
						cfgTaskShowResolvedModelBadge.get(settings),
						rateOf,
					);
		batch(() => {
			hud.entries.set(entries);
			hud.expanded.set(this.#pinnedHudOverride ?? mode === "full");
			hud.livePreview.set(cfgDisplaySubagentLivePreview.get(settings) && !agentPauseGate.paused);
			hud.hubKey.set(actionKey("app.agents.hub", this.keybindings) || undefined);
		});
		if (anyLive) {
			this.#subagentRateTimer = setTimeout(() => {
				this.#subagentRateTimer = undefined;
				this.#renderSubagentList();
			}, SUBAGENT_HUD_RATE_REFRESH_MS);
			this.#subagentRateTimer.unref?.();
		}
	}

	#vibeParentSession(): VibeParentSession {
		return {
			getAgentId: () => this.session.getAgentId() ?? null,
			getSessionId: () => this.sessionManager.getSessionId(),
			getSessionFile: () => this.sessionManager.getSessionFile() ?? null,
			sessionManager: this.sessionManager,
			asyncJobManager: this.session.asyncJobManager,
			settings: this.session.settings,
			// Resolve restored/switched-to workers against this session's active model
			// (same as the spawn-path ToolSession), not the settings default. This is
			// the primary fallback in resolveAgentModelPatterns, so the `good` worker's
			// pi/task inheritance tracks the reopened session's model.
			getActiveModelString: () =>
				this.session.model
					? formatModelSelectorValue(formatModelStringWithRouting(this.session.model), this.session.thinkingLevel)
					: undefined,
			getReviewPlan: () => this.session.reviewPlan,
		};
	}

	async #quiesceVibeForSessionSwitch(): Promise<void> {
		const ownerScope = this.#vibeModeOwnerScope;
		if (!this.vibeModeEnabled || !ownerScope) return;
		await VibeSessionRegistry.global().suspendScope(ownerScope, this.session.asyncJobManager);
		this.#vibeScopeSuspendedForSwitch = true;
	}

	#updateGoalModeStatus(): void {
		const enabled = this.goalModeEnabled;
		const paused = this.goalModePaused;
		this.statusLine.setModes({ goal: enabled || paused ? { enabled, paused } : undefined });
		this.#notifyModeChanged();
	}

	#resetGoalContinuationSuppression(): void {
		this.#goalSuppressNextContinuation = false;
		this.#previousGoalContinuationActivity = undefined;
	}

	#getPausedGoalState(): GoalModeState | undefined {
		const state = this.session.getGoalModeState();
		return !state?.goal || state.enabled || state.goal.status !== "paused" ? undefined : state;
	}

	async #handleGoalSessionEvent(event: AgentSessionEvent): Promise<void> {
		if (event.type === "agent_start") {
			this.cancelGoalContinuation();
			return;
		}
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			this.#resetGoalContinuationSuppression();
			return;
		}
		if (event.type === "goal_updated") {
			if (event.state) this.#guidedGoalInterviewActive = false;
			// Before clearing goalModeEnabled, so #exitGoalMode can still restore the previous tools.
			if (event.state?.goal?.status === "dropped") {
				await this.#exitGoalMode({ reason: "dropped", silent: true });
				return;
			}
			this.goalModeEnabled = event.state?.enabled === true;
			this.goalModePaused = event.state?.enabled !== true && event.state?.goal?.status === "paused";
			this.interviewActive = this.#guidedLoopInterviewActive;
			if (!event.state?.enabled) this.cancelGoalContinuation();
			this.#updateGoalModeStatus();
			return;
		}
		if (event.type !== "agent_end") return;
		if (this.#guidedGoalInterviewActive && event.messages.some(hasAssistantToolCall)) {
			this.#guidedGoalInterviewActive = false;
			this.interviewActive = this.#guidedLoopInterviewActive;
		}
		if (
			this.#guidedLoopInterviewActive &&
			event.messages.some(
				message =>
					message.role === "assistant" &&
					message.content.some(block => block.type === "toolCall" && block.name !== "loop"),
			)
		) {
			void this.#endGuidedLoopInterview();
		}
		if (this.#spawnPreviousTools) {
			// An aborted run leaves its queued follow-ups for the next prompt, which would start this /spawn late.
			const aborted = event.messages.findLast(message => message.role === "assistant")?.stopReason === "aborted";
			if ((aborted && this.#takeQueuedSpawnKickoff()) || this.#spawnWindowEnds(event.messages)) {
				void this.#endSpawnWindow();
			}
		}
		if (this.#pendingGoalContinuationTurns > 0) {
			this.#pendingGoalContinuationTurns--;
			const activity = goalContinuationActivity(event.messages);
			this.#goalSuppressNextContinuation =
				activity.length === 0 || activity === this.#previousGoalContinuationActivity;
			this.#previousGoalContinuationActivity = activity;
		} else {
			this.#resetGoalContinuationSuppression();
		}
		if (this.session.getGoalModeState()?.mode === "exiting") {
			await this.#exitGoalMode({ reason: "completed", silent: true });
			return;
		}
		this.#scheduleGoalContinuation();
		this.syncIdleMaintenanceView();
	}

	async #applyPlanModeModel(): Promise<void> {
		const currentModel = this.session.model;
		const resolved = this.session.resolveRoleModelWithThinking("plan");
		if (!resolved.model) return;
		// Only an entry captures this; role changes while planning must not overwrite it.
		this.#planModePreviousModelState = {
			...(currentModel ? { model: currentModel, identity: formatModelStringWithRouting(currentModel) } : {}),
			thinkingLevel: this.session.configuredThinkingLevel(),
		};

		await this.#applyPlanModelTransition(currentModel, resolved);
	}

	/** A plan-role reassignment during plan mode moves the active model onto it (#5657). */
	async #reapplyPlanModeModelOnRoleChange(): Promise<void> {
		if (!this.planModeEnabled) return;
		const resolved = this.session.resolveRoleModelWithThinking("plan");
		if (!resolved.model) {
			this.#clearPendingPlanModelSwitch();
			return;
		}
		await this.#applyPlanModelTransition(this.session.model, resolved);
	}

	/** Drop a stale deferred switch queued for a previous plan-role assignment (others stay). */
	#clearPendingPlanModelSwitch(): void {
		if (!this.#pendingPlanModelSwitch) return;
		this.#pendingModelSwitch = undefined;
		this.#pendingPlanModelSwitch = false;
	}

	/** Apply (or defer) the model/thinking change implied by the resolved plan role. */
	async #applyPlanModelTransition(currentModel: Model | undefined, resolved: ResolvedModelRoleValue): Promise<void> {
		const transition = resolvePlanModelTransition(currentModel, resolved, this.session.isStreaming);
		if (transition.kind !== "apply" || !transition.deferred) this.#clearPendingPlanModelSwitch();
		if (transition.kind === "thinking") {
			this.session.setThinkingLevel(transition.thinkingLevel);
		} else if (transition.kind === "apply" && transition.deferred) {
			this.#pendingModelSwitch = { model: transition.model, thinkingLevel: transition.thinkingLevel };
			this.#pendingPlanModelSwitch = true;
		} else if (transition.kind === "apply") {
			try {
				await this.session.setModelTemporary(transition.model, transition.thinkingLevel);
			} catch (error) {
				this.showWarning(`Failed to switch to plan model for plan mode: ${errorMessage(error)}`);
			}
		}
	}

	/** Apply any deferred model switch after the current stream ends. */
	async flushPendingModelSwitch(): Promise<void> {
		const pending = this.#pendingModelSwitch;
		this.#pendingModelSwitch = undefined;
		this.#pendingPlanModelSwitch = false;
		if (!pending) return;
		try {
			await this.session.setModelTemporary(pending.model, pending.thinkingLevel);
		} catch (error) {
			this.showWarning(`Failed to switch model after streaming: ${errorMessage(error)}`);
		}
	}

	async #clearTransientModeState(options?: {
		preserveVibe?: boolean;
		vibeScopeAlreadySuspended?: boolean;
		restorePlanModel?: boolean;
	}): Promise<void> {
		if (this.planModeEnabled || this.planModePaused) {
			const previousModel = this.#planModePreviousModelState;
			this.session.setPlanModeState(undefined);
			try {
				await this.#restorePrePlanToolPresentation();
			} finally {
				this.session.setPlanProposalHandler?.(null);
				this.planModeEnabled = false;
				this.planModePaused = false;
				this.#pausedPlanModeState = undefined;
				this.planModePlanFilePath = undefined;
				this.#planModePreviousToolPresentation = undefined;
				this.#planModePreviousModelState = undefined;
				this.#pendingModelSwitch = undefined;
				this.#pendingPlanModelSwitch = false;
				this.#planModeHasEntered = false;
				this.#updatePlanModeStatus();
			}
			if (options?.restorePlanModel) await this.#restorePlanPreviousModel(previousModel ?? {});
		}

		if (this.goalModeEnabled || this.goalModePaused) {
			await this.#removeGoalToolPreservingRoster();
			this.session.setGoalModeState(undefined);
			this.#resetGoalMode(false);
		}

		// A guided-goal interview that never reached `goal create` leaves this
		// set; a session switch always ends that interview's relevance to the
		// newly attached session, whether or not a goal was ever enabled here.
		this.interviewActive = false;

		if (this.session.getImplReviewState()) {
			// In-memory backstop only. Never apply `restoreTools` here: this runs
			// after switchSession already loaded the target session's tools, and a
			// source-session snapshot must not clobber them (the vibe teardown
			// below documents the same rule).
			this.session.setPlanProposalHandler?.(null);
			this.session.clearImplReviewState();
		}

		if (this.vibeModeEnabled && !options?.preserveVibe) {
			const ownerScope = this.#vibeModeOwnerScope;
			// The target session's tools are already restored; the snapshot belongs to the source: strip only vibe tools.
			await this.session.removeVibeToolsPreservingActive();
			this.session.setVibeModeState(undefined);
			this.vibeModeEnabled = false;
			this.#vibeModePreviousTools = undefined;
			this.#vibeModeOwnerScope = undefined;
			if (ownerScope && !options?.vibeScopeAlreadySuspended) {
				await VibeSessionRegistry.global().suspendScope(ownerScope, this.session.asyncJobManager);
			}
			this.#updateVibeModeStatus();
		}
		this.#resetSpeckitAuto();
		if (this.masterModeEnabled) {
			this.session.setMasterModeState(undefined);
			this.masterModeEnabled = false;
			await this.#syncMasterSpawnTool();
			this.#updateMasterModeStatus();
		}

		if (this.preciseModeEnabled) {
			this.session.setPreciseModeState(undefined);
			this.preciseModeEnabled = false;
			this.#updatePreciseModeStatus();
		}
	}

	/** Reconcile mode state from session entries on resume/switch. */
	async #reconcileModeFromSession(options?: { preserveActiveGoal?: boolean }): Promise<void> {
		// Report only the restored result, not the cleared state in between.
		using _hold = this.#holdModeChanges();
		const vibeScopeAlreadySuspended = this.#vibeScopeSuspendedForSwitch;
		this.#vibeScopeSuspendedForSwitch = false;
		this.#guidedGoalInterviewActive = false;
		await this.#endGuidedLoopInterview();
		await this.#endSpawnWindow();
		const sessionContext = this.sessionManager.buildSessionContext();
		const vibeSession = this.#vibeParentSession();
		const targetVibeScope = VibeSessionRegistry.global().ownerScope(vibeSession);
		const preserveVibe =
			this.vibeModeEnabled &&
			sessionContext.mode === "vibe" &&
			this.#vibeModeOwnerScope?.ownerId === targetVibeScope.ownerId &&
			this.#vibeModeOwnerScope.parentSessionId === targetVibeScope.parentSessionId &&
			this.#vibeModeOwnerScope.parentSessionFile === targetVibeScope.parentSessionFile;
		// Only a vibe -> vibe switch needs the persisted pre-vibe snapshot: the live toolset is already reduced.
		const vibeToolsetLostToTeardown = this.vibeModeEnabled && !preserveVibe;
		// Master mode follows the user into a session that records no master state, unless that
		// session restores a mode master mode cannot run with. An implementation review needs
		// `propose` and edit tools, which the master guard refuses. A saved
		// speckit-auto state does not stop it: master mode takes precedence (restoreSpeckitAuto).
		const carryMaster =
			this.masterModeEnabled &&
			sessionContext.mode !== "vibe" &&
			sessionContext.mode !== "precise" &&
			sessionContext.mode !== "plan" &&
			sessionContext.mode !== "plan_paused" &&
			sessionContext.mode !== "impl_review";
		// A session that records no model (a `/new` boundary) keeps the live model,
		// which during plan mode is the transient plan-role model; hand it the
		// pre-plan model instead. A recorded model was already restored by switchSession.
		await this.#clearTransientModeState({
			preserveVibe,
			vibeScopeAlreadySuspended,
			restorePlanModel: Object.keys(sessionContext.models).length === 0,
		});
		await VibeSessionRegistry.global().rehydrate(vibeSession);
		await this.restoreMasterMode(carryMaster);
		this.restoreSpeckitAuto();
		if (sessionContext.mode === "goal" || sessionContext.mode === "goal_paused") {
			if (!cfgGoalEnabled.get(this.session.settings)) {
				this.session.goalRuntime.clearAccounting();
				this.sessionManager.appendModeChange("none");
				return;
			}
			const goal = goalFromModeData(sessionContext.modeData);
			if (!goal) {
				this.sessionManager.appendModeChange("none");
				return;
			}
			// A --no-tools session cannot run the goal; leave it journaled for a session that can.
			if (this.session.restrictToolNames) {
				this.session.goalRuntime.clearAccounting();
				return;
			}
			this.session.setGoalModeState({ enabled: sessionContext.mode === "goal", mode: "active", goal });
			const restored = await this.session.goalRuntime.onThreadResumed({
				preserveActiveGoal: options?.preserveActiveGoal,
			});
			this.goalModeEnabled = restored?.enabled === true;
			this.goalModePaused = restored?.enabled !== true && restored?.goal.status === "paused";
			// The initial active tool set never includes "goal": re-add it for this goal.
			if (restored?.goal) {
				const enabledTools = this.session.getEnabledToolNames();
				if (!enabledTools.includes("goal")) this.#goalToolAddedByMode = true;
				await this.session.setActiveToolsByName([...new Set([...enabledTools, "goal"])]);
			}
			this.#updateGoalModeStatus();
			return;
		}
		this.session.goalRuntime.clearAccounting();
		if (sessionContext.mode === "vibe") {
			if (!preserveVibe) {
				await this.#enterVibeMode({
					persistModeChange: false,
					previousTools: vibeToolsetLostToTeardown
						? readPersistedToolNames(sessionContext.modeData?.previousTools)
						: undefined,
				});
			}
			return;
		}
		if (sessionContext.mode === "precise") {
			await this.#enterPreciseMode({ persistModeChange: false });
			return;
		}
		if (!cfgPlanEnabled.get(this.session.settings)) {
			// Clear stale plan/plan_paused/impl_review mode so re-enabling the
			// setting later doesn't unexpectedly restore an old plan session.
			if (
				sessionContext.mode === "plan" ||
				sessionContext.mode === "plan_paused" ||
				sessionContext.mode === "impl_review"
			) {
				this.sessionManager.appendModeChange("none");
			}
			return;
		}
		if (sessionContext.mode === "plan") {
			const restored = parsePlanModeState(sessionContext.modeData, true);
			if (!restored) {
				this.sessionManager.appendModeChange("none");
				return;
			}
			const prePlan = restored.prePlan;
			const previousModel = prePlan
				? resolveExactModelIdentity(prePlan.identity, this.session.modelRegistry)
				: undefined;
			await this.#enterPlanMode({
				planFilePath: restored.planFilePath,
				workflow: restored.workflow,
				restoredState: restored,
				preserveRestoredModel: true,
				previousModelState: prePlan
					? {
							...(previousModel ? { model: previousModel } : {}),
							identity: prePlan.identity,
							thinkingLevel: prePlan.thinkingLevel,
						}
					: undefined,
			});
		} else if (sessionContext.mode === "plan_paused") {
			const restored = parsePlanModeState(sessionContext.modeData, false);
			if (!restored) {
				this.sessionManager.appendModeChange("none");
				return;
			}
			this.#pausedPlanModeState = { ...restored, enabled: false };
			this.planModePaused = true;
			this.#planModeHasEntered = true;
			this.#updatePlanModeStatus();
		} else if (sessionContext.mode === "impl_review") {
			if (!cfgPlanImplReview.get(this.session.settings)) {
				// The feature was toggled off: drop the stale contract instead of
				// restoring an enforcement loop the user disabled.
				this.sessionManager.appendModeChange("none");
				return;
			}
			const restored = parseImplReviewState(sessionContext.modeData);
			if (!restored) {
				this.sessionManager.appendModeChange("none");
				return;
			}
			this.session.restoreImplReviewState(restored);
			this.#installImplReviewProposalHandler();
			const nonterminal =
				restored.phase === "implementing" || restored.phase === "changes_requested" || restored.phase === "failed";
			// The tool partition exposes `propose` only while review is active.
			if (nonterminal) {
				const active = this.session.getEnabledToolNames();
				if (!restored.restoreTools) this.session.setImplReviewState({ ...restored, restoreTools: active });
				await this.session.setActiveToolsByName(active);
			}
		}
	}

	/** Routes `propose` calls to the implementation-review gate. Re-entering
	 *  plan mode overwrites this slot with the plan handler (mutual exclusion). */
	#installImplReviewProposalHandler(): void {
		this.session.setPlanProposalHandler?.(async (_title, context) => this.session.prepareImplReviewProposal(context));
	}

	/**
	 * Enters plan mode when `plan.defaultOnStartup` applies to the current session
	 * (see {@link shouldEnterPlanModeOnStartup}). Called at launch and after `/new`.
	 * #enterPlanMode is idempotent and self-guards against an active plan/goal/vibe
	 * mode; plan.enabled is checked by shouldEnterPlanModeOnStartup.
	 */
	async #applyPlanModeDefault(): Promise<void> {
		if (shouldEnterPlanModeOnStartup(this.sessionManager, this.session.settings)) {
			await this.#enterPlanMode();
		}
	}
	async #enterPlanMode(options?: {
		planFilePath?: string;
		workflow?: PlanWorkflow;
		restoredState?: PlanModeState;
		preserveRestoredModel?: boolean;
		previousModelState?: PlanPreModelState;
	}): Promise<void> {
		if (this.planModeEnabled) return;
		if (this.goalModeEnabled || this.goalModePaused) return this.showWarning("Exit goal mode first.");
		if (this.vibeModeEnabled) return this.showWarning("Exit vibe mode first.");
		if (this.preciseModeEnabled) return this.showWarning("Exit precise mode first.");
		// Plan mode ends by `propose`, which a --no-tools session does not register.
		if (this.session.restrictToolNames) {
			return this.showWarning("Plan mode is unavailable in a --no-tools session.");
		}
		if (this.#warnSpeckitAutoBlocks()) return;
		if (this.masterModeEnabled) {
			this.showWarning("Exit master mode first.");
			return;
		}

		this.planModePaused = false;
		this.#pausedPlanModeState = undefined;
		// Plan mode supersedes a pending implementation review. Run before the
		// previousTools snapshot below so it cannot capture the review's augmented
		// `propose` and leak it past plan exit.
		await this.session.supersedeImplReview();

		const workflow = options?.workflow ?? options?.restoredState?.workflow ?? "parallel";
		const planFilePath =
			options?.planFilePath ?? options?.restoredState?.planFilePath ?? (await this.#getPlanFilePath());
		const previousTools = this.session.getEnabledToolNames();
		const previousMountedTools = this.session.getMountedToolCommandNames();
		// The plan is drafted with `write`: activate it only as the built-in (#3165); an extension `write` would
		// break plan mode's read-only guard, so it is dropped (#14030).
		const builtInWrite = this.session.hasBuiltInTool("write");
		if (!builtInWrite && previousTools.includes("write")) {
			this.showWarning("Plan mode: the `write` tool is provided by an extension and stays disabled while planning.");
		}
		const uniquePlanTools = [
			...new Set([...previousTools.filter(name => name !== "write"), ...(builtInWrite ? ["write"] : [])]),
		];

		this.#planModePreviousToolPresentation = {
			enabled: previousTools.filter(name => !isMCPToolName(name)),
			mounted: previousMountedTools.filter(name => !isMCPToolName(name)),
			registered: this.session.getAllToolNames(),
		};
		this.planModePlanFilePath = planFilePath;
		this.planModeEnabled = true;
		// The system prompt changes: suppress the predictable cache-miss marker on the next turn.
		this.lastAssistantUsage = undefined;

		// Plan mode state lands before the tool partition (it decides how `propose` is presented).
		const previousPlanModeState = this.session.getPlanModeState();
		const planModeState: PlanModeState = options?.restoredState
			? { ...options.restoredState, enabled: true, planFilePath, workflow }
			: {
					enabled: true,
					planFilePath,
					workflow,
					reentry: this.#planModeHasEntered,
				};
		this.session.setPlanModeState(planModeState);
		try {
			await this.session.setActiveToolsByName(uniquePlanTools);
		} catch (error) {
			this.session.setPlanModeState(previousPlanModeState);
			this.planModeEnabled = false;
			throw error;
		}
		this.session.setPlanProposalHandler?.(async (title, context) => {
			const outcome = await this.session.preparePlanProposal(title, context);
			if (outcome.outcome === "ready_for_approval") {
				return {
					content: [{ type: "text", text: "Plan ready for review." }],
					details: { outcome: outcome.outcome, ...outcome.approval },
				};
			}
			return {
				content: [{ type: "text", text: outcome.guidance }],
				details: { outcome: outcome.outcome, planHash: outcome.planHash },
			};
		});
		if (this.session.isStreaming) {
			await this.session.sendPlanModeContext({ deliverAs: "steer" });
		}
		this.#planModeHasEntered = true;
		if (options?.previousModelState) this.#planModePreviousModelState = options.previousModelState;
		else if (options?.preserveRestoredModel) {
			// Resume keeps the persisted plan model active. Seed the exit target
			// from the restored role layer because the in-memory pre-plan snapshot
			// did not survive the process boundary.
			const resolved = this.session.resolveRoleModelWithThinking("default");
			this.#planModePreviousModelState = resolved.model
				? { model: resolved.model, thinkingLevel: resolved.thinkingLevel }
				: undefined;
		} else {
			await this.#applyPlanModeModel();
		}
		const previous = this.#planModePreviousModelState;
		const identity =
			previous?.identity ?? (previous?.model ? formatModelStringWithRouting(previous.model) : undefined);
		if (identity) planModeState.prePlan = { identity, thinkingLevel: previous?.thinkingLevel };
		this.#updatePlanModeStatus();
		this.sessionManager.appendModeChange("plan", serializePlanModeState(planModeState));
		this.showStatus(
			`${workflow === "debate" ? "Debate" : "Plan"} mode enabled. Plan file: ${planFilePath}`,
			feedback.state,
		);
	}

	#warnPlanModeBlocks(): void {
		this.showWarning(
			this.planModePaused ? "Plan mode is paused. Use /plan to disable it first." : "Exit plan mode first.",
		);
	}

	async #restorePlanPreviousModel(prev: PlanPreModelState): Promise<void> {
		if (!prev.model) return;
		if (
			this.session.model &&
			formatModelStringWithRouting(this.session.model) === formatModelStringWithRouting(prev.model)
		) {
			// Same model: setModelTemporary() would reset provider-side sessions.
			this.session.setThinkingLevel(prev.thinkingLevel);
		} else if (this.session.isStreaming) {
			this.#pendingModelSwitch = { model: prev.model, thinkingLevel: prev.thinkingLevel };
			this.#pendingPlanModelSwitch = false;
		} else {
			await this.session.setModelTemporary(prev.model, prev.thinkingLevel);
		}
	}

	async #restorePrePlanToolPresentation(): Promise<void> {
		const previous = this.#planModePreviousToolPresentation;
		if (previous) {
			await this.session.restoreNonMCPToolPresentation(previous.enabled, previous.mounted, previous.registered);
		}
	}

	async #exitPlanMode(pause = false): Promise<void> {
		this.#hidePlanReview();
		// Abort while the queue drain is paused so a queued turn starts with the normal tools.
		if (this.session.isStreaming) {
			await this.session.withQueueDrainPaused(async () => {
				await this.session.abort({ reason: USER_INTERRUPT_LABEL });
				await this.#tearDownPlanMode(undefined, pause);
			});
		} else {
			await this.#tearDownPlanMode(undefined, pause);
		}
		this.showStatus(pause ? "Plan mode paused." : "Plan mode disabled.", feedback.state);
	}

	async #tearDownPlanMode(approval?: { deferModelRestore: boolean }, paused = false): Promise<void> {
		if (!this.planModeEnabled) return;
		const planModeState = this.session.getPlanModeState();
		const planModeTools = this.session.getEnabledToolNames();
		const planModeMountedTools = this.session.getMountedToolCommandNames();
		const planModeModelState = this.session.model
			? { model: this.session.model, thinkingLevel: this.session.configuredThinkingLevel() }
			: undefined;
		this.session.setPlanModeState(undefined);
		try {
			await this.#restorePrePlanToolPresentation();
			if (this.#planModePreviousModelState && !approval?.deferModelRestore) {
				await this.#restorePlanPreviousModel(this.#planModePreviousModelState);
			}
			// A queued plan-role switch must not land after leaving plan mode, deferred restore or not (#816).
			if (this.#planModePreviousModelState) this.#clearPendingPlanModelSwitch();
		} catch (error) {
			this.session.setPlanModeState(planModeState);
			if (
				planModeModelState &&
				(!routedModelsAreEqual(this.session.model, planModeModelState.model) ||
					this.session.configuredThinkingLevel() !== planModeModelState.thinkingLevel)
			) {
				try {
					await this.#restorePlanPreviousModel(planModeModelState);
				} catch (rollbackError) {
					logger.warn("Failed to restore plan model after plan exit failure", { error: String(rollbackError) });
				}
			}
			if (
				!Bun.deepEquals(this.session.getEnabledToolNames(), planModeTools) ||
				!Bun.deepEquals(this.session.getMountedToolCommandNames(), planModeMountedTools)
			) {
				try {
					await this.session.setActiveToolPresentation(planModeTools, planModeMountedTools);
				} catch (rollbackError) {
					logger.warn("Failed to restore plan tools after plan exit failure", { error: String(rollbackError) });
				}
			}
			throw error;
		}
		this.session.setPlanProposalHandler?.(null);
		this.planModeEnabled = false;
		// The system prompt changes: suppress the predictable cache-miss marker on the next turn.
		this.lastAssistantUsage = undefined;
		this.planModePaused = paused;
		this.#pausedPlanModeState = paused && planModeState ? { ...planModeState, enabled: false } : undefined;
		this.planModePlanFilePath = undefined;
		this.#planModePreviousToolPresentation = undefined;
		if (!approval && !paused) this.#planModeHasEntered = false;
		if (!approval?.deferModelRestore || !this.#planModePreviousModelState?.model) {
			this.#planModePreviousModelState = undefined;
		}
		this.sessionManager.appendModeChange(
			paused ? "plan_paused" : "none",
			this.#pausedPlanModeState ? serializePlanModeState(this.#pausedPlanModeState) : undefined,
		);
		this.#updatePlanModeStatus();
	}

	/** Refuses another mode while speckit-auto mode is on; true when it refused. */
	#warnSpeckitAutoBlocks(): boolean {
		if (this.speckitAutoEnabled) this.showWarning("Turn off speckit-auto mode first (/speckit-auto-mode).");
		return this.speckitAutoEnabled;
	}

	async #enterGoalMode(options: {
		objective?: string;
		tokenBudget?: number;
		resume?: boolean;
		silent?: boolean;
	}): Promise<void> {
		using _hold = this.#holdModeChanges();
		if (this.goalModeEnabled) return;
		if (this.vibeModeEnabled) return this.showWarning("Exit vibe mode first.");
		if (this.preciseModeEnabled) return this.showWarning("Exit precise mode first.");
		// Goal mode runs through the `goal` tool, which a --no-tools session does not register.
		if (this.session.restrictToolNames) {
			return this.showWarning("Goal mode is unavailable in a --no-tools session.");
		}
		if (this.#warnSpeckitAutoBlocks()) return;
		if (this.planModeEnabled || this.planModePaused) {
			this.#warnPlanModeBlocks();
			return;
		}
		// Goal mode supersedes a pending implementation review.
		await this.session.supersedeImplReview();
		const enabledTools = this.session.getEnabledToolNames();
		const goalTools = [...new Set([...enabledTools, "goal"])];
		const ownedGoalTool = this.#goalToolAddedByMode;
		if (!enabledTools.includes("goal")) this.#goalToolAddedByMode = true;
		let state: GoalModeState | undefined;
		try {
			state = options.resume
				? await this.session.goalRuntime.resumeGoal()
				: await this.session.goalRuntime.createGoal({
						objective: options.objective ?? "",
						tokenBudget: options.tokenBudget,
					});
			await this.session.setActiveToolsByName(goalTools);
		} catch (error) {
			this.#goalToolAddedByMode = ownedGoalTool;
			// The journaled goal must not stay active without its tool, or every later entry is refused.
			if (state) {
				const runtime = this.session.goalRuntime;
				await (options.resume ? runtime.pauseGoal() : runtime.dropGoal()).catch((rollbackError: unknown) =>
					logger.warn("Failed to roll back goal after tool activation failed", { error: String(rollbackError) }),
				);
			}
			throw error;
		}
		this.goalModePaused = false;
		this.session.setGoalModeState(state);
		this.goalModeEnabled = true;
		this.interviewActive = this.#guidedLoopInterviewActive;
		this.#resetGoalContinuationSuppression();
		this.#updateGoalModeStatus();
		if (this.session.isStreaming) await this.session.sendGoalModeContext({ deliverAs: "steer" });
		if (!options.silent)
			this.showStatus(options.resume ? "Goal mode resumed." : "Goal mode enabled.", feedback.state);
	}

	/** Undo only goal mode's own tool change; tools registered or enabled after entry stay live. */
	async #removeGoalToolPreservingRoster(): Promise<void> {
		if (!this.#goalToolAddedByMode) return;
		const liveTools = this.session.getEnabledToolNames();
		if (liveTools.includes("goal")) {
			await this.session.setActiveToolsByName(liveTools.filter(name => name !== "goal"));
		}
	}

	async #exitGoalMode(options?: {
		silent?: boolean;
		paused?: boolean;
		reason?: "completed" | "paused" | "dropped";
	}): Promise<void> {
		using _hold = this.#holdModeChanges();
		// Not gated on goalModeEnabled: a pause's goal_updated clears that flag before this runs.
		await this.#removeGoalToolPreservingRoster();
		const currentState = this.session.getGoalModeState();
		if (options?.reason === "completed") {
			this.session.setGoalModeState(undefined);
			this.sessionManager.appendModeChange("none");
			this.sessionManager.appendCustomEntry("goal-completed", {
				objective: currentState?.goal?.objective,
				tokensUsed: currentState?.goal?.tokensUsed,
				tokenBudget: currentState?.goal?.tokenBudget,
				timeUsedSeconds: currentState?.goal?.timeUsedSeconds,
			});
		}
		this.#resetGoalMode(options?.paused ?? false);
		if (options?.silent) return;
		if (options?.reason === "completed") this.showStatus("Goal mode completed.", feedback.receipt);
		else if (options?.reason === "dropped") this.showStatus("Goal dropped.", feedback.state);
		else this.showStatus(options?.paused ? "Goal mode paused." : "Goal mode disabled.", feedback.state);
	}

	/** Leave goal mode (optionally paused): continuation state cleared, status refreshed. */
	#resetGoalMode(paused: boolean): void {
		this.goalModeEnabled = false;
		this.goalModePaused = paused;
		this.#goalToolAddedByMode = false;
		this.#pendingGoalContinuationTurns = 0;
		this.#resetGoalContinuationSuppression();
		this.cancelGoalContinuation();
		this.syncIdleMaintenanceView();
		this.#updateGoalModeStatus();
	}

	async #hasPlanModeDraftContent(planFilePath: string): Promise<boolean> {
		const candidates = new Set<string>([planFilePath, ...(await listPlanFiles(this.#planFileOptions()))]);
		for (const candidate of candidates) {
			const content = await this.#readPlanFile(candidate);
			if (content !== null && content.trim().length > 0) return true;
		}
		return false;
	}

	/** Show the plan review; resolves with the picked choice id, or undefined when cancelled. */
	showPlanReview(
		planContent: string,
		title: string,
		options: readonly PlanReviewOverlayChoice[],
		dialogOptions?: {
			helpText?: string;
			/** Refine, offered while the plan has feedback. */
			refine?: { id: string; label: string };
			/** Save with the overlay's current plan text; the review stays open. */
			onSave?: (content: string) => void;
			onExternalEditor?: () => void;
			onPlanEdited?: (content: string) => void;
			onFeedbackChange?: (feedback: string) => void;
			annotationState?: PlanReviewAnnotationState;
			onAnnotationStateChange?: (state: PlanReviewAnnotationState) => void;
			initialIndex?: number;
			/** Called once, with the settled choice, when the review overlay is hidden. */
			onClose?: (choice: string | undefined) => void;
		},
		extra?: { slider?: HookSelectorSlider },
	): Promise<string | undefined> {
		this.#hidePlanReview();
		const pending = this.#pendingPlanReview;
		const owner = pending ?? {};
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		let settled = false;
		let picked: string | undefined;
		const finish = (choice: string | undefined): void => {
			if (settled) return;
			settled = true;
			picked = choice;
			if (this.#planReviewOwner === owner) {
				this.#planReviewCancel = undefined;
				this.#planReviewPick = undefined;
			}
			if (pending && this.#pendingPlanReview === pending) this.#pendingPlanReview = undefined;
			this.syncIdleMaintenanceView();
			resolve(choice);
		};
		this.#planReviewOwner = owner;
		this.#planReviewCancel = () => finish(undefined);
		this.#planReviewPick = choice => model.selectOption(choice);
		const onClose = dialogOptions?.onClose;
		this.#planReviewOnHide = onClose ? () => onClose(picked) : undefined;
		const externalEditorKey = this.keybindings.keysFor("app.editor.external")[0];
		const model = new PlanReviewModel(
			planContent,
			{
				promptTitle: title,
				options,
				...(dialogOptions?.refine ? { refine: dialogOptions.refine } : {}),
				...(dialogOptions?.helpText ? { helpText: dialogOptions.helpText } : {}),
				...(dialogOptions?.initialIndex !== undefined ? { initialIndex: dialogOptions.initialIndex } : {}),
				...(extra?.slider ? { slider: extra.slider } : {}),
				...(externalEditorKey
					? { externalEditorLabel: actionKey("app.editor.external", this.keybindings), externalEditorKey }
					: {}),
				...(dialogOptions?.annotationState ? { annotationState: dialogOptions.annotationState } : {}),
				cancelKey: appInterruptKeys(this.keybindings)[0] ?? "escape",
			},
			{
				onPick: choice => finish(choice),
				onCancel: () => finish(undefined),
				onSave: dialogOptions?.onSave,
				onCopyPlan: content => void this.#copyPlanToClipboard(content),
				onExternalEditor: dialogOptions?.onExternalEditor,
				onAnnotationExternalEditor: (draft, commit) => void this.#openPlanAnnotationInExternalEditor(draft, commit),
				onPlanEdited: dialogOptions?.onPlanEdited,
				onFeedbackChange: dialogOptions?.onFeedbackChange,
				onAnnotationStateChange: dialogOptions?.onAnnotationStateChange,
			},
			{ theme: currentTheme, size: () => this.shell.size() },
		);
		this.#planReview = model;
		this.#planReviewOverlayHandle = showSheet(this.shell, planReviewSheet(model), () => jsx(PlanReview, { model }), {
			mouse: "any",
		});
		this.syncIdleMaintenanceView();
		if (cfgAskNotify.get(this.session.settings) !== "off") {
			notifyTerminal({
				title: this.sessionManager.getSessionName() || "Oh My Pi",
				body: "Plan ready for review",
				type: "ask",
				urgency: "normal",
				actions: "focus",
			});
		}
		publishIdeSessionState(this.mcpManager, "needs-input");
		return promise;
	}

	/** Non-nil while the plan review overlay is on screen; the IDE reads `needs-input`. */
	get planReviewActive(): boolean {
		return this.#planReviewOverlayHandle !== undefined;
	}

	#hidePlanReview(owner?: object): void {
		if (owner !== undefined && this.#planReviewOwner !== owner) return;
		this.#planReviewCancel?.();
		const onHide = this.#planReviewOnHide;
		this.#planReviewCancel = undefined;
		this.#planReviewPick = undefined;
		this.#planReviewOnHide = undefined;
		const handle = this.#planReviewOverlayHandle;
		handle?.close();
		this.#planReviewOverlayHandle = undefined;
		this.#planReview = undefined;
		this.#planReviewOwner = undefined;
		// Only a review that was on screen re-announces the settled state.
		if (handle) {
			const awaitingReply = this.eventController.jobWaitNeedsInput;
			publishIdeSessionState(
				this.mcpManager,
				this.session.isStreaming || (this.session.hasPendingAsyncWork() && !awaitingReply)
					? "working"
					: ideTurnState(this.session.messages, this.interviewActive || awaitingReply),
			);
		}
		onHide?.();
	}

	/** The open plan review awaiting an answer, as `plan_review_requested` reported it: backs `ctx.getPendingPlanReview`. */
	getPendingPlanReview(): PlanReviewRequestedEvent | undefined {
		const request = this.#pendingPlanReview?.request;
		return request ? structuredClone(request) : undefined;
	}

	/**
	 * Answer the open plan review as if the operator picked `choice` (backs `ctx.resolvePlanReview`). `input.role`
	 * moves an approval's execution tier first; `save` writes the plan and leaves the review open.
	 */
	resolvePlanReview(
		reviewId: string,
		choice: PlanReviewChoice,
		input?: { feedback?: string; role?: string },
	): boolean {
		const pending = this.#pendingPlanReview;
		const pick = this.#planReviewPick;
		if (!pending || pending.request.reviewId !== reviewId || !pick) return false;
		const option = pending.request.options.find(item => item.id === choice);
		if (!option) return false;
		const feedback = input?.feedback;
		if (choice === "refine" && !feedback?.trim()) return false;
		if (input?.role !== undefined) {
			// The tier decides availability (keep-context is measured against its window).
			const approves = choice === "execute" || choice === "compact" || choice === "keep";
			if (!approves || !pending.selectTier?.(input.role, choice)) return false;
		} else if (option.disabled) {
			return false;
		}
		if (choice === "save") {
			pending.save();
			return true;
		}
		pending.remote = { choice, feedback };
		if (pick(choice)) return true;
		pending.remote = undefined;
		return false;
	}

	/** The keep-context approval, measured against `executionModel`'s window; disabled past the threshold. */
	#planKeepContextChoice(executionModel: Model | undefined): {
		option: PlanReviewOption;
		choice: PlanReviewOverlayChoice;
	} {
		const contextWindow = executionModel?.contextWindow;
		const usage =
			typeof contextWindow === "number"
				? this.session.getContextUsage({ contextWindow })
				: this.session.getContextUsage();
		// The context carried over (`~378k / 1m`), when known.
		const meta = usage
			? `~${formatContextTokenCount(usage.tokens)} / ${formatContextTokenCount(usage.contextWindow)}`
			: undefined;
		const disabled = usage !== undefined && usage.percent > PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT;
		return {
			option: {
				id: "keep",
				label: meta ? `Approve and keep context (${meta})` : "Approve and keep context",
				disabled,
			},
			choice: {
				id: "keep",
				label: "Approve and keep context",
				meta,
				disabled: disabled ? `Context is over ${PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT}% full` : undefined,
			},
		};
	}

	/** Apply the `tui.vimMode` settings to the composer and route its clipboard registers and history search. */
	#applyVimModeSetting(): void {
		const composer = this.composer;
		const vim = this.dialogVim();
		composer.onYank =
			vim &&
			((text, register, payload) => {
				if (register !== "+" && register !== "*" && !cfgTuiVimYankToClipboard.get(settings)) return;
				void this.#inputController.copyRichText(payload?.richText ?? text, payload?.images).catch(error => {
					logger.debug("Vim yank clipboard copy failed", { error: errorMessage(error) });
				});
			});
		composer.readRichClipboard =
			vim &&
			(async () => {
				const payload = await this.#inputController.readRichClipboard();
				return payload && { richText: payload.richText, images: payload.images ?? [] };
			});
		composer.onHistorySearch = () => this.showHistorySearch();
		composer.onUpFromTop = () => this.focusAsk();
		composer.setVimStartMode(cfgTuiVimStartMode.get(settings));
		composer.setVim(cfgTuiVimMode.get(settings));
		this.#vimSettings.set(this.#vimSettings.peek() + 1);
	}

	/** Bumped when a Vim setting changes, so the status line re-reads them. */
	readonly #vimSettings = signal(0);

	/** Vim for a dialog's text box while `tui.vimMode` is on: the start mode and the clipboard registers. */
	dialogVim(): DialogVim | undefined {
		if (!cfgTuiVimMode.get(settings)) return undefined;
		return {
			startMode: () => cfgTuiVimStartMode.get(settings),
			onYank: (text, register) => {
				if (register === "+" || register === "*" || cfgTuiVimYankToClipboard.get(settings))
					void this.#copyYankToClipboard(text);
			},
			readClipboard: readTextFromClipboard,
		};
	}

	/** Follow the composer's Vim mode into the status line's `vim` segment, the border and the cursor shape. */
	#syncVimStatus(): void {
		this.#effect(() => {
			this.#vimSettings();
			const mode = this.composer.vimMode();
			const pending = this.composer.vimPendingText();
			const selectedLines = this.composer.vimSelectedLines();
			const display = cfgTuiVimModeDisplay.get(settings);
			const showCommand = cfgTuiVimShowCommand.get(settings);
			untrack(() => {
				this.statusLine.setModes({
					vim: mode === null ? undefined : { mode, pending: showCommand ? pending : "", selectedLines, display },
				});
				this.shell.host?.driver.setCursorShape(mode === null ? "default" : mode === "insert" ? "bar" : "block");
				this.updateEditorBorderColor();
			});
		});
	}

	/** Bumped by every pin-state write so a slower pins-file read can't overwrite a newer update. */
	#pinStateGeneration = 0;

	/** Reload the pinned set from disk (startup and session switch). */
	async #syncSessionPinned(): Promise<void> {
		const generation = ++this.#pinStateGeneration;
		const pinnedIds = await loadPinnedSessionIds();
		if (generation !== this.#pinStateGeneration) return;
		this.#pinnedSessionIds = new Set(pinnedIds);
		this.#syncPinned();
	}

	applySessionPin(sessionId: string, pinned: boolean): void {
		this.#pinStateGeneration++;
		const next = new Set(this.#pinnedSessionIds);
		if (pinned) next.add(sessionId);
		else next.delete(sessionId);
		this.#pinnedSessionIds = next;
		this.#syncPinned();
	}

	#pinnedSessionIds: ReadonlySet<string> = new Set();

	get #sessionPinned(): boolean {
		return this.#pinnedSessionIds.has(this.sessionManager.getSessionId());
	}

	#syncPinned(): void {
		this.statusLine.setModes({ pinned: this.#sessionPinned });
	}

	async #copyYankToClipboard(content: string): Promise<void> {
		try {
			await copyToClipboard(content);
		} catch (error) {
			// Best-effort (the internal register has it); a per-yank warning would spam headless sessions.
			logger.debug("Vim yank clipboard copy failed", { error: errorMessage(error) });
		}
	}

	async #copyPlanToClipboard(content: string): Promise<void> {
		try {
			await copyToClipboard(content);
			this.showStatus("Copied plan to clipboard", feedback.receipt);
		} catch (error) {
			this.showWarning(`Failed to copy plan to clipboard: ${errorMessage(error)}`);
		}
	}

	async #promptPlanSavePath(planContent: string, title: string): Promise<string | undefined> {
		let suggestedPath = planSaveFileName(title);
		const suggested = signal(suggestedPath);
		const excerpt = planSaveTitleExcerpt(planContent);
		if (excerpt) {
			void this.session
				.generateTitle(excerpt, PLAN_FILENAME_SYSTEM_PROMPT)
				.then(generatedTitle => {
					if (!generatedTitle) return;
					suggestedPath = planSaveFileName(generatedTitle);
					suggested.set(suggestedPath);
				})
				.catch(error => logger.debug("plan-save: filename generation failed", { error: errorMessage(error) }));
		}
		const { promise, resolve } = Promise.withResolvers<PlanSaveOverlayResult | undefined>();
		let result: PlanSaveOverlayResult | undefined;
		const handle = showSheet(
			this.shell,
			PLAN_SAVE_SHEET,
			() =>
				jsx(PlanSave, {
					suggestedPath: suggested,
					onDone: (value: PlanSaveOverlayResult | undefined) => {
						result = value;
						handle.close();
					},
				}),
			{
				focus: root => root.children().find(node => node.kind === "input") ?? root,
				onClose: () => resolve(result),
			},
		);
		return (await promise)?.path;
	}

	/** Export the plan to a chosen or preset path without resolving the review. */
	async #savePlan(planContent: string, title: string, presetPath?: string): Promise<void> {
		const review = presetPath === undefined ? this.#planReview : undefined;
		const selectedPath = presetPath ?? (await this.#promptPlanSavePath(planContent, title));
		if (!selectedPath) return;

		let destination: string;
		try {
			destination = resolveToCwd(selectedPath, this.sessionManager.getCwd());
		} catch (error) {
			this.showError(`Invalid plan save path: ${errorMessage(error)}`);
			return;
		}
		try {
			await Bun.write(destination, planContent);
		} catch (error) {
			this.showError(`Failed to save plan to ${shortenPath(destination)}: ${errorMessage(error)}`);
			return;
		}
		const message = `Saved plan to ${shortenPath(destination)}`;
		if (review && this.#planReview === review && !this.shell.native()) review.setSaveNotice(message);
		this.showStatus(message, feedback.receipt);
	}

	async #openPlanInExternalEditor(planFilePath: string): Promise<void> {
		const origin = takeEditorOrigin() ?? "";
		const resolvedPath = this.#resolvePlanFilePath(planFilePath);
		let currentText: string;
		try {
			currentText = await Bun.file(resolvedPath).text();
		} catch (error) {
			if (isEnoent(error)) {
				this.showError(`Plan file not found at ${planFilePath}`);
				return;
			}
			this.showWarning(`Failed to open external editor: ${errorMessage(error)}`);
			return;
		}

		try {
			const result = await openInEditor(this, currentText, {
				origin,
				extension: path.extname(resolvedPath) || ".md",
				trimTrailingNewline: false,
				apply: async text => {
					await Bun.write(resolvedPath, text);
					this.#planReview?.setPlanContent(text);
					this.showStatus("Plan updated in external editor.", feedback.state);
				},
			});
			if (result === undefined) {
				this.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			}
		} catch (error) {
			this.showWarning(`Failed to open external editor: ${errorMessage(error)}`);
		}
	}

	async #openPlanAnnotationInExternalEditor(draft: string, commit: (text: string | null) => void): Promise<void> {
		const origin = takeEditorOrigin() ?? "";
		try {
			const result = await openInEditor(this, draft, { origin, extension: ".md", apply: commit });
			if (result === undefined) {
				this.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			}
		} catch (error) {
			this.showWarning(`Failed to open external editor: ${errorMessage(error)}`);
		}
	}

	async #applyPlanExecutionModel(entry: ResolvedRoleModel | undefined): Promise<void> {
		if (!entry) return;
		try {
			await this.session.applyRoleModel(entry);
			this.statusLine.refresh();
			this.updateEditorBorderColor();
			this.showStatus(`Continuing with ${entry.role}: ${entry.model.name || entry.model.id}`);
		} catch (error) {
			this.showWarning(`Could not switch to the ${entry.role} model: ${errorMessage(error)}`);
		}
	}

	#resolveLocalRoot(): string {
		return path.resolve(resolveLocalRoot(this.#planFileOptions().localProtocolOptions));
	}

	async #approvePlan(
		planContent: string,
		options: {
			planFilePath: string;
			title: string;
			preserveContext?: boolean;
			compactBeforeExecute?: boolean;
			executionModel?: ResolvedRoleModel;
			debate?: boolean;
			reviewOwner: object;
		},
	): Promise<boolean> {
		const previousPresentation = this.#planModePreviousToolPresentation ?? {
			enabled: this.session.getEnabledToolNames().filter(name => !isMCPToolName(name)),
			mounted: this.session.getMountedToolCommandNames().filter(name => !isMCPToolName(name)),
			registered: this.session.getAllToolNames(),
		};

		// Silence the abort the compaction transition raises; the `finally` clears the flag on every outcome.
		if (options.compactBeforeExecute) this.session.markPlanInternalAbortPending();
		let compactOutcome: CompactionOutcome | undefined;
		// One-shot post-compaction model transition: the picked tier, else the deferred pre-plan restore. A failed
		// compaction stays on the plan model (the context is intact). The tier applies even when plan mode
		// recorded no pre-plan model, e.g. without a plan role (#22392).
		let modelTransitioned = false;
		const transitionModel = async (outcome: CompactionOutcome | undefined): Promise<void> => {
			if (modelTransitioned || outcome === "failed") return;
			modelTransitioned = true;
			const deferredPrev = this.#planModePreviousModelState;
			this.#planModePreviousModelState = undefined;
			if (options.executionModel) await this.#applyPlanExecutionModel(options.executionModel);
			else if (deferredPrev) await this.#restorePlanPreviousModel(deferredPrev);
		};
		try {
			await this.#tearDownPlanMode({ deferModelRestore: options.compactBeforeExecute === true });

			if (!options.preserveContext) {
				const oldLocalRoot = this.#resolveLocalRoot();
				await this.handleClearCommand();
				const newLocalRoot = this.#resolveLocalRoot();
				await copyLocalArtifacts(oldLocalRoot, newLocalRoot);
				const newLocalPath = this.#resolvePlanFilePath(options.planFilePath);
				await fs.mkdir(path.dirname(newLocalPath), { recursive: true });
				await fs.writeFile(newLocalPath, planContent);
			} else if (options.compactBeforeExecute) {
				// Distill the plan-mode transcript so the plan-approved prompt lands as a fresh cache anchor.
				const compactionPrompt = prompt.render(planModeCompactInstructionsPrompt, {
					planFilePath: options.planFilePath,
				});
				// Pinned before compaction so messages queued during it see the approved plan.
				this.session.setPlanReferencePath(options.planFilePath);
				// `internalGuidance`, not `customInstructions`, which extensions read as user focus (#4359).
				const readerModel =
					options.executionModel?.model ?? this.#planModePreviousModelState?.model ?? this.session.model;
				compactOutcome = await this.handleCompactCommand(undefined, undefined, transitionModel, {
					internalGuidance: compactionPrompt,
					readerModel,
				});
			}
		} finally {
			this.session.clearPlanInternalAbortPending();
		}

		// Force-enable `read` so the durable local:// plan stays reachable.
		const executionTools = previousPresentation.enabled.includes("read")
			? previousPresentation.enabled
			: [...previousPresentation.enabled, "read"];
		const implReview = options.debate && cfgPlanImplReview.get(this.session.settings);
		await this.session.restoreNonMCPToolPresentation(
			executionTools,
			previousPresentation.mounted,
			previousPresentation.registered,
		);
		this.session.setPlanReferencePath(options.planFilePath);
		this.sessionManager.appendModeChange("none", { approvedPlanFilePath: options.planFilePath });
		if (implReview) {
			// After handleClearCommand/compaction, so the `impl_review` mode_change
			// entry lands in the surviving session file.
			const restoreTools = this.session.getEnabledToolNames();
			this.session.beginImplReview(options.planFilePath, {
				planHash: hashPlanContent(planContent),
				planTitle: options.title,
				restoreTools,
			});
			this.#installImplReviewProposalHandler();
			// Rebuild after setting the review state so the partition exposes `propose`.
			await this.session.setActiveToolsByName(restoreTools);
		}
		try {
			const autosaved = await autosaveApprovedPlan({
				settings: this.session.settings,
				cwd: this.sessionManager.getCwd(),
				title: options.title,
				planContent,
			});
			if (autosaved) {
				const displayPath = truncateToWidth(replaceTabs(shortenPath(autosaved)), TRUNCATE_LENGTHS.CONTENT);
				this.showStatus(`Saved plan to ${displayPath}.`, feedback.receipt);
			}
		} catch (error) {
			const detail = truncateToWidth(
				shortenEmbeddedPaths(
					replaceTabs(errorMessage(error))
						.replace(/[\r\n]+/g, " ")
						.trim(),
				),
				TRUNCATE_LENGTHS.CONTENT,
			);
			this.showWarning(`Failed to autosave plan: ${detail}`);
		}

		// Idempotent re-run of the compact path's before-flush transition (covers compaction never running); a
		// cancelled compaction still leaves the plan model, only the approval stands.
		if (options.compactBeforeExecute) {
			await transitionModel(compactOutcome);
		} else {
			await this.#applyPlanExecutionModel(options.executionModel);
		}

		if (compactOutcome === "cancelled") {
			// Honor the abort; the plan reference stays unsent so the next prompt injects it.
			this.showWarning(
				"Plan approved, but compaction was cancelled — execution not dispatched. Submit a turn to continue.",
			);
			return false;
		}

		// The synthetic prompt bypasses title generation: seed an auto-name from the plan title.
		const seededName = humanizePlanTitle(options.title);
		if (!$env.PI_NO_TITLE && seededName && !this.sessionManager.getSessionName()) {
			await this.sessionManager.setSessionName(seededName, "auto");
		}

		this.session.markPlanReferenceSent();
		const planModePrompt = prompt.render(planModeApprovedPrompt, {
			planFilePath: options.planFilePath,
			planContent,
			contextPreserved: options.preserveContext === true,
			implReview,
			tools: this.session.getEnabledToolNames(),
		});
		// Hide right before the execution turn queues (#5688): the prompt blocks for the whole run, and earlier
		// restored focus could let keystrokes submit ahead of it. The owner-bound hide is idempotent.
		this.#hidePlanReview(options.reviewOwner);
		// A turn queued during compaction may already run: queue the directive behind it as a follow-up.
		if (this.session.isStreaming) {
			await this.session.followUp(planModePrompt, undefined, { synthetic: true });
		} else {
			try {
				await this.session.prompt(planModePrompt, { synthetic: true });
			} catch (error) {
				if (!(error instanceof AgentBusyError)) throw error;
				await this.session.followUp(planModePrompt, undefined, { synthetic: true });
			}
		}
		return true;
	}
	async #abortPlanApprovalTurnSilently(): Promise<void> {
		this.session.markPlanInternalAbortPending();
		try {
			await this.session.abort();
		} finally {
			this.session.clearPlanInternalAbortPending();
		}
	}

	/**
	 * Paused plan → off. Tools, model, and plan state were already restored by the
	 * prior #exitPlanMode(true); only the paused flag, the reentry
	 * marker, and the session mode entry remain. The draft file is kept.
	 */
	#disablePausedPlanMode(): void {
		this.planModePaused = false;
		this.#pausedPlanModeState = undefined;
		this.#planModeHasEntered = false;
		this.#updatePlanModeStatus();
		this.sessionManager.appendModeChange("none");
		this.showStatus("Plan mode disabled.", feedback.state);
	}

	async handlePlanModeCommand(
		initialPrompt?: string,
		input?: ModePromptInput,
		requestedWorkflow: PlanWorkflow = "parallel",
	): Promise<boolean> {
		if (this.#warnSpeckitAutoBlocks()) return false;
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning("Exit goal mode first.");
			return false;
		}
		if (this.vibeModeEnabled) {
			this.showWarning("Exit vibe mode first.");
			return false;
		}
		if (this.masterModeEnabled) {
			this.showWarning("Exit master mode first.");
			return false;
		}
		if (this.preciseModeEnabled) {
			this.showWarning("Exit precise mode first.");
			return false;
		}
		const activeWorkflow = this.session.getPlanModeState()?.workflow ?? "parallel";
		if (this.planModeEnabled) {
			if (activeWorkflow !== requestedWorkflow) {
				this.showWarning(`Plan mode is already active with the ${activeWorkflow} workflow.`);
				return false;
			}
			const planFilePath = this.planModePlanFilePath ?? (await this.#getPlanFilePath());
			if (await this.#hasPlanModeDraftContent(planFilePath)) {
				const confirmed = await this.showHookConfirm(
					"Pause plan mode?",
					"This pauses plan mode without approving a plan.",
				);
				if (!confirmed) return false;
			}
			await this.#exitPlanMode(true);
			return false;
		}
		if (this.planModePaused && !initialPrompt && requestedWorkflow === "parallel") {
			// No-arg `/plan` keeps the existing third-toggle behavior: paused → off.
			// Prompted /plan invocations fall through to #enterPlanMode below so the
			// supplied prompt is still submitted as the first plan-mode turn.
			this.#disablePausedPlanMode();
			return false;
		}
		if (!cfgPlanEnabled.get(this.session.settings)) {
			this.showWarning("Plan mode is disabled. Enable it in settings (plan.enabled).");
			return false;
		}
		const restoredState =
			this.planModePaused && this.#pausedPlanModeState?.workflow === requestedWorkflow
				? this.#pausedPlanModeState
				: undefined;
		await this.#enterPlanMode({ workflow: requestedWorkflow, restoredState });
		if (!initialPrompt && !input?.richText?.length) return false;
		const text = initialPrompt ?? "";
		if (isKnownSkillCommand(this, text)) {
			await invokeSkillCommandFromText(this, text, "steer", {
				images: input?.images,
				richText: input?.richText,
				propagateErrors: true,
			});
			return true;
		}
		return this.#dispatchModePrompt(text, input);
	}

	/** Submit a mode command's prompt: steered into a streaming turn, else through the input waiter. */
	async #dispatchModePrompt(text: string, input: ModePromptInput | undefined): Promise<boolean> {
		if (!this.session.isStreaming) return this.#submitViaWaiter(text, input);
		await this.#steerPrompt(text, input);
		return true;
	}

	#submitViaWaiter(text: string, input: ModePromptInput | undefined): boolean {
		if (!this.onInputCallback) return false;
		this.onInputCallback(this.startPendingSubmission({ text, ...input }, { preserveDraft: true }));
		return true;
	}

	/** Steer `text` into the session as a locally submitted prompt. */
	async #steerPrompt(text: string, input: ModePromptInput | undefined): Promise<void> {
		await this.withLocalSubmission(
			text,
			() =>
				this.session.prompt(text, {
					streamingBehavior: "steer",
					images: input?.images?.length ? input.images : undefined,
					...(input?.richText ? { richText: input.richText } : {}),
				}),
			{ imageCount: input?.images?.length ?? 0, richText: input?.richText },
		);
	}

	/**
	 * `/vibe` toggle. Entering reduces the toolset to `read`, optional `todo` and the vibe tools with the director
	 * context; exiting restores the previous toolset and kills every worker session.
	 */
	async handleVibeModeCommand(initialPrompt?: string, input?: ModePromptInput): Promise<boolean> {
		if (this.vibeModeEnabled) {
			await this.#exitVibeMode();
			return false;
		}
		if (this.#warnSpeckitAutoBlocks()) return false;
		if (this.planModeEnabled || this.planModePaused) {
			this.#warnPlanModeBlocks();
			return false;
		}
		if (this.preciseModeEnabled) {
			this.showWarning("Exit precise mode first.");
			return false;
		}
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning("Exit goal mode first.");
			return false;
		}
		if (this.masterModeEnabled) {
			this.showWarning("Exit master mode first.");
			return false;
		}
		await this.#enterVibeMode();
		if (!initialPrompt && !input?.richText?.length) return false;
		const text = initialPrompt ?? "";
		if (isKnownSkillCommand(this, text)) {
			// Claim synchronously: the skill's file read yields before the turn reserves.
			const prev = this.#vibeSkillTail;
			this.#vibeSkillInFlight++;
			const mine = (async () => {
				try {
					await prev;
					await this.#waitForInFlightSubmission(true);
					await invokeSkillCommandFromText(this, text, "steer", {
						images: input?.images,
						richText: input?.richText,
						propagateErrors: true,
					});
				} finally {
					this.#vibeSkillInFlight--;
				}
			})();
			// Never reject: a failed skill must not break the chain for later ones.
			this.#vibeSkillTail = mine.catch(() => {});
			await mine;
			return true;
		}
		// A skill prompt may be reserving ahead of us even while the session looks busy.
		if (this.session.isStreaming) await this.#waitForInFlightSubmission();
		else {
			// A reserving skill prompt owns the next turn: leave the waiter armed for it.
			const dispatchViaWaiter = (): boolean => this.#vibeSkillInFlight === 0 && this.#submitViaWaiter(text, input);
			if (dispatchViaWaiter()) return true;
			// A concurrent dispatch may have just taken the one-shot waiter: let it reserve, then re-check.
			await this.#waitForInFlightSubmission();
			if (dispatchViaWaiter()) return true;
			// Still no waiter: steer directly rather than swallow the prompt.
		}
		await this.#steerPrompt(text, input);
		return true;
	}

	/**
	 * Yield (bounded) until prior dispatches reserve their turn or a fresh waiter arms, so prompts keep their
	 * order. `ignoreSkills` waits for plain submissions only: concurrent skills order through the tail chain.
	 */
	async #waitForInFlightSubmission(ignoreSkills = false): Promise<void> {
		for (let index = 0; index < 200; index++) {
			const skillBlocked = !ignoreSkills && this.#vibeSkillInFlight > 0;
			const awaited = this.#pendingSubmittedInput;
			const pendingBlocked =
				awaited !== undefined &&
				!awaited.cancelled &&
				!this.session.isStreaming &&
				this.session.queuedMessageCount === 0 &&
				!this.onInputCallback;
			if (!skillBlocked && !pendingBlocked) return;
			await Bun.sleep(10);
		}
	}

	async #enterVibeMode(options?: { persistModeChange?: boolean; previousTools?: string[] }): Promise<void> {
		if (this.vibeModeEnabled) return;
		// A concurrent /vibe joins the in-flight entry (and its failure) instead of dispatching on stale tools.
		const inFlight = this.#vibeModeEntry;
		if (inFlight) {
			// A second /vibe (possibly with a prompt) submitted while activation
			// is still in flight must not dispatch on the stale toolset: wait for
			// the first entry, then return with vibe active. A failed entry
			// rejects here too, so the prompt is dropped instead of running
			// outside vibe mode.
			await inFlight;
			return;
		}
		if (this.#warnSpeckitAutoBlocks()) return;
		if (this.planModeEnabled || this.planModePaused) {
			this.#warnPlanModeBlocks();
			return;
		}
		if (this.preciseModeEnabled) return this.showWarning("Exit precise mode first.");
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning("Exit goal mode first.");
			return;
		}
		if (this.masterModeEnabled) {
			this.showWarning("Exit master mode first.");
			return;
		}

		const entry = (async () => {
			// Supersede the review before taking the tool snapshot, inside the shared activation.
			await this.session.supersedeImplReview();
			const vibeRegistry = VibeSessionRegistry.global();
			const ownerScope = vibeRegistry.ownerScope(this.#vibeParentSession());
			vibeRegistry.activateScope(ownerScope);
			// A vibe -> vibe switch passes the target's recorded pre-vibe toolset (the live one is already reduced).
			const previousTools = options?.previousTools ?? this.session.getEnabledToolNames();
			const vibeBaseTools = ["read"];
			if (this.session.hasBuiltInTool("todo")) vibeBaseTools.push("todo");
			await this.session.activateVibeTools(vibeBaseTools);
			this.#vibeModePreviousTools = previousTools;
			this.#vibeModeOwnerScope = ownerScope;
			this.vibeModeEnabled = true;
			// The injected context changes: suppress the predictable cache-miss marker on the next turn.
			this.lastAssistantUsage = undefined;
			this.session.setVibeModeState({ enabled: true });
			if (this.session.isStreaming) await this.session.sendVibeModeContext({ deliverAs: "steer" });
			this.#updateVibeModeStatus();
			if (options?.persistModeChange !== false) this.sessionManager.appendModeChange("vibe", { previousTools });
			this.showStatus(
				"Vibe mode enabled. You direct fast/good worker sessions; toolset is read + optional parent Todo + vibe tools.",
				feedback.state,
			);
		})();
		this.#vibeModeEntry = entry;
		try {
			await entry;
		} finally {
			if (this.#vibeModeEntry === entry) this.#vibeModeEntry = undefined;
		}
	}

	async #exitVibeMode(): Promise<void> {
		if (!this.vibeModeEnabled) return;
		// Drain paused: a queued message must not restart on the still-live vibe tools (#8326).
		let killed = 0;
		await this.session.withQueueDrainPaused(async () => {
			if (this.session.isStreaming) await this.session.abort();
			killed = await VibeSessionRegistry.global().killAll(this.#vibeParentSession(), this.#vibeModeOwnerScope);
			await this.session.deactivateVibeTools(this.#vibeModePreviousTools ?? []);
			this.session.setVibeModeState(undefined);
		});
		this.vibeModeEnabled = false;
		this.#vibeModePreviousTools = undefined;
		this.#vibeModeOwnerScope = undefined;
		this.lastAssistantUsage = undefined;
		this.#updateVibeModeStatus();
		this.showStatus(
			killed > 0
				? `Vibe mode disabled. Killed ${killed} worker session${killed === 1 ? "" : "s"}.`
				: "Vibe mode disabled.",
			killed > 0 ? feedback.hint : feedback.state,
		);
	}

	/**
	 * `/precise` toggle. Auto-continues turns when Jev detects an obvious
	 * corner-cut from the predicted user follow-up, up to {@link PRECISE_MAX_CORRECTIONS}
	 * corrections before marking the session done.
	 */
	async handlePreciseModeCommand(initialPrompt?: string, input?: ModePromptInput): Promise<boolean> {
		if (this.preciseModeEnabled) {
			await this.#exitPreciseMode();
			return false;
		}
		await this.#enterPreciseMode();
		if (!this.preciseModeEnabled || (!initialPrompt && !input?.richText?.length)) return false;
		const text = initialPrompt ?? "";
		if (isKnownSkillCommand(this, text)) {
			await invokeSkillCommandFromText(this, text, "steer", {
				images: input?.images,
				richText: input?.richText,
				propagateErrors: true,
			});
			return true;
		}
		return this.#dispatchModePrompt(text, input);
	}

	async #enterPreciseMode(options?: { persistModeChange?: boolean }): Promise<void> {
		if (this.preciseModeEnabled) return;
		if (this.#warnSpeckitAutoBlocks()) return;
		if (this.planModeEnabled || this.planModePaused) return this.#warnPlanModeBlocks();
		if (this.vibeModeEnabled || this.#vibeModeEntry) return this.showWarning("Exit vibe mode first.");
		if (this.masterModeEnabled) return this.showWarning("Exit master mode first.");
		if (this.session.hasPendingImplReview) return this.showWarning("Finish the implementation review first.");
		if (this.goalModeEnabled || this.goalModePaused) return this.showWarning("Exit goal mode first.");
		if (this.session.getImplReviewState()) await this.session.supersedeImplReview();
		this.preciseModeEnabled = true;
		this.session.setPreciseModeState({ enabled: true });
		this.#updatePreciseModeStatus();
		if (options?.persistModeChange !== false) this.sessionManager.appendModeChange("precise");
		this.showStatus(
			`Precise mode enabled. Stops with detected cut corners auto-continue (up to ${PRECISE_MAX_CORRECTIONS} corrections per turn).`,
			feedback.state,
		);
	}

	async #exitPreciseMode(options?: { persistModeChange?: boolean }): Promise<void> {
		if (!this.preciseModeEnabled) return;
		this.session.setPreciseModeState(undefined);
		this.preciseModeEnabled = false;
		this.#updatePreciseModeStatus();
		if (options?.persistModeChange !== false) this.sessionManager.appendModeChange("none");
		this.showStatus("Precise mode disabled.", feedback.state);
	}

	async #handleGoalBudgetCommand(rawBudget: string): Promise<void> {
		const state = this.session.getGoalModeState();
		if (!this.goalModeEnabled || !state?.enabled) {
			this.showWarning("No active goal.");
			return;
		}
		if (state.goal.status === "complete") {
			this.showStatus("Goal is already complete.");
			return;
		}
		const trimmed = rawBudget.trim().toLowerCase();
		let nextBudget: number | undefined;
		if (trimmed !== "off") {
			const parsed = Number.parseInt(trimmed, 10);
			if (!Number.isInteger(parsed) || parsed <= 0) {
				this.showError("Goal budget must be a positive integer or `off`.");
				return;
			}
			nextBudget = parsed;
		}
		await this.session.goalRuntime.onBudgetMutated(nextBudget);
		this.#resetGoalContinuationSuppression();
		this.#scheduleGoalContinuation();
		this.showStatus(nextBudget === undefined ? "Goal budget cleared." : `Goal budget set to ${nextBudget}.`);
	}

	/** Plan, vibe, or precise mode, or the setting, refuses `/goal` commands (warned). */
	#goalCommandBlocked(): boolean {
		if (this.#warnSpeckitAutoBlocks()) return true;
		if (this.planModeEnabled || this.planModePaused) this.#warnPlanModeBlocks();
		else if (this.vibeModeEnabled) this.showWarning("Exit vibe mode first.");
		else if (this.preciseModeEnabled) this.showWarning("Exit precise mode first.");
		else if (!cfgGoalEnabled.get(this.session.settings)) {
			this.showWarning("Goal mode is disabled. Enable it in settings (goal.enabled).");
		} else return false;
		return true;
	}

	async #promptGoalObjective(): Promise<string | undefined> {
		return (
			await this.showHookEditor("Goal objective", undefined, undefined, { promptStyle: true, kind: "user" })
		)?.trim();
	}

	async handleGoalModeCommand(rest?: string, input?: ModePromptInput): Promise<boolean> {
		if (this.#goalCommandBlocked()) return false;
		const { sub, rest: subRest } = parseGoalSubcommand(rest ?? "");
		if (sub) {
			return await this.#dispatchGoalSubcommand(
				sub,
				subRest,
				input ? { ...input, richText: stripDraftPrefix(input.richText, sub.length) } : undefined,
			);
		}
		if (this.goalModeEnabled) {
			if (subRest) this.showStatus(GOAL_ALREADY_ACTIVE);
			else await this.#openGoalMenu("active");
			return false;
		}
		if (this.#getPausedGoalState()) {
			if (subRest) this.showWarning(GOAL_RESUME_FIRST);
			else await this.#openGoalMenu("paused");
			return false;
		}
		const objective = subRest || (await this.#promptGoalObjective());
		if (!objective) return false;
		return await this.#startGoalFromObjective(
			objective,
			subRest || !input ? input : { ...input, richText: undefined },
		);
	}

	async handleGuidedGoalCommand(
		rest?: string,
		input?: ModePromptInput,
		displayText = rest?.trim() ? `/guided-goal ${rest.trim()}` : "/guided-goal",
	): Promise<boolean> {
		try {
			if (this.#goalCommandBlocked()) return false;
			if (this.#guidedLoopInterviewActive) {
				this.showWarning("Finish the guided loop interview first.");
				return false;
			}
			if (this.goalModeEnabled) {
				this.showStatus(GOAL_ALREADY_ACTIVE);
				return false;
			}
			if (this.#getPausedGoalState()) {
				this.showWarning(GOAL_RESUME_FIRST);
				return false;
			}

			// Expose the goal tool so the interview can end with `goal create`; exit drops only the tool this added.
			const enabledTools = this.session.getEnabledToolNames();
			if (!enabledTools.includes("goal")) {
				this.#goalToolAddedByMode = true;
				await this.session.setActiveToolsByName([...enabledTools, "goal"]);
			}
			this.interviewActive = true;
			this.#guidedGoalInterviewActive = true;

			// The kickoff is a hidden message queued behind an in-flight run; the interview is a normal conversation.
			const marker = "\uFFFC";
			const initialRich = input?.richText?.length ? input.richText : undefined;
			const initial = rest?.trim();
			const template = renderGuidedGoalInterview(initialRich ? marker : initial);
			const at = initialRich ? template.indexOf(marker) : -1;
			const kickoff = at < 0 ? template : template.slice(0, at) + (initial ?? "") + template.slice(at + 1);
			const richText =
				initialRich && at >= 0
					? flattenRichText([template.slice(0, at), initialRich, template.slice(at + 1)])
					: undefined;
			const images = input?.images?.length ? input.images : undefined;
			const options = { synthetic: true, userInitiated: true, displayText, ...(richText ? { richText } : {}) };
			if (this.session.isStreaming) {
				await this.session.followUp(kickoff, images, options);
			} else {
				try {
					await this.session.prompt(kickoff, images ? { ...options, images } : options);
				} catch (error) {
					if (!(error instanceof AgentBusyError)) throw error;
					await this.session.followUp(kickoff, images, options);
				}
			}
			return true;
		} catch (error) {
			this.#guidedGoalInterviewActive = false;
			this.interviewActive = this.#guidedLoopInterviewActive;
			this.showError(errorMessage(error));
			return false;
		}
	}

	async handleGuidedLoopCommand(
		rest?: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
		displayText = rest?.trim() ? `/guided-loop ${rest.trim()}` : "/guided-loop",
	): Promise<boolean> {
		try {
			if (this.#warnSpeckitAutoBlocks()) return false;
			if (this.isGuidedGoalInterviewActive()) {
				this.showWarning("Finish the guided goal interview first.");
				return false;
			}
			if (this.loopModeEnabled && !this.loopModePaused) this.pauseLoop();
			await this.#beginGuidedLoopInterview();
			const kickoff = prompt.render(guidedLoopInterviewPrompt, { initial: rest?.trim() || undefined });
			const images = input?.images?.length ? input.images : undefined;
			if (this.session.isStreaming) {
				await this.session.followUp(kickoff, images, { synthetic: true, displayText, userInitiated: true });
			} else {
				try {
					await this.session.prompt(kickoff, { synthetic: true, images, displayText, userInitiated: true });
				} catch (error) {
					if (!(error instanceof AgentBusyError)) throw error;
					await this.session.followUp(kickoff, images, { synthetic: true, displayText, userInitiated: true });
				}
			}
			return true;
		} catch (error) {
			await this.#endGuidedLoopInterview();
			this.showError(error instanceof Error ? error.message : String(error));
			return false;
		}
	}

	async #beginGuidedLoopInterview(): Promise<void> {
		this.#guidedLoopInterviewActive = true;
		this.interviewActive = true;
		this.session.setLoopStartHandler(request => this.#handleLoopStartRequest(request));
		const enabledTools = this.session.getEnabledToolNames();
		if (!enabledTools.includes("loop")) await this.session.setActiveToolsByName([...enabledTools, "loop"]);
	}

	async #endGuidedLoopInterview(): Promise<void> {
		if (!this.#guidedLoopInterviewActive) return;
		this.#guidedLoopInterviewActive = false;
		this.interviewActive = false;
		this.session.setLoopStartHandler(null);
		const enabledTools = this.session.getEnabledToolNames();
		if (enabledTools.includes("loop")) {
			await this.session.setActiveToolsByName(enabledTools.filter(name => name !== "loop"));
		}
	}

	async #handleLoopStartRequest(request: LoopStartRequest): Promise<"started" | "declined" | "cancelled"> {
		if (request.op === "cancel") {
			await this.#endGuidedLoopInterview();
			return "cancelled";
		}
		const line = `/loop ${request.args}`;
		let message = line;
		if (this.loopModeEnabled) {
			const bounds = [
				this.loopLimit && describeLoopLimitRuntime(this.loopLimit),
				this.loopIntervalMs !== undefined && describeLoopInterval(this.loopIntervalMs),
				this.loopCondition && describeLoopCondition(this.loopCondition),
			].filter(Boolean);
			message += `\n\nThis replaces the current loop (${bounds.length > 0 ? bounds.join(", ") : "no limit"}).`;
		}
		const confirmed = await this.showHookConfirm("Start this loop?", message, {
			initialIndex: 1,
			signal: request.signal,
		});
		if (!confirmed) return "declined";
		await this.#endGuidedLoopInterview();
		this.showStatus(line, { key: "guided-loop" });
		const loopPrompt = await this.handleLoopCommand(request.args);
		// `every +<duration>` armed its first run instead of returning a prompt.
		if (!loopPrompt) return this.loopModeEnabled && this.loopPrompt ? "started" : "cancelled";
		// Same first run as a typed `/loop … prompt`: a manual run once the tool turn ends.
		this.setLoopPrompt(loopPrompt);
		this.#loopFirstRunQueued = true;
		void this.session.followUp(loopPrompt);
		return "started";
	}

	async handleSpawnCommand(
		request: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
		displayText = `/spawn ${request.trim()}`,
	): Promise<boolean> {
		const text = request.trim();
		if (!text) {
			this.showError("Usage: /spawn <request>");
			return false;
		}
		if (!process.env.ZMX_SESSION) {
			this.showError("spawn needs a zmx session");
			return false;
		}
		const launchOptions = { session: this.session, sessionManager: this.sessionManager, settings: this.settings };
		if (buildForkChildLaunch(launchOptions).apiKeyOverride) {
			this.showError(FORK_API_KEY_REFUSAL);
			return false;
		}
		if (this.isGuidedGoalInterviewActive()) {
			this.showWarning("Finish the guided goal interview first.");
			return false;
		}
		if (this.#guidedLoopInterviewActive) {
			this.showWarning("Finish the guided loop interview first.");
			return false;
		}
		// One window at a time: it stays open until its spawn run ends (FR-014).
		if (this.session.isSpawnWindowOpen()) {
			if (this.session.isStreaming || !this.#takeQueuedSpawnKickoff()) {
				this.showWarning("A /spawn is already running. Wait for it to finish.");
				return false;
			}
			await this.#endSpawnWindow();
		}
		// A speckit start before the kickoff would run first and close the spawn window.
		this.speckitSubmitInFlight++;
		try {
			await this.#beginSpawnWindow();
			const kickoff = prompt.render(spawnKickoffPrompt, {
				request: text,
				askEnabled: cfgAskEnabled.get(this.settings),
				confirm: cfgSpawnConfirm.get(this.settings),
				worktree: cfgSpawnWorktree.get(this.settings),
				speckit: this.fileSlashCommands.has("speckit.specify"),
			});
			const images = input?.images?.length ? input.images : undefined;
			try {
				if (this.session.isStreaming) {
					await this.session.followUp(kickoff, images, { synthetic: true, displayText, userInitiated: true });
				} else {
					try {
						await this.session.prompt(kickoff, { synthetic: true, images, displayText, userInitiated: true });
					} catch (error) {
						if (!(error instanceof AgentBusyError)) throw error;
						await this.session.followUp(kickoff, images, { synthetic: true, displayText, userInitiated: true });
					}
				}
			} finally {
				this.#spawnKickoffSending = false;
			}
			return true;
		} catch (error) {
			await this.#endSpawnWindow();
			this.showError(error instanceof Error ? error.message : String(error));
			return false;
		} finally {
			this.speckitSubmitInFlight--;
		}
	}

	/** Open the `/spawn` window: record the tool set, then expose `spawn_session` (and `ask` when enabled). */
	async #beginSpawnWindow(): Promise<void> {
		const enabledTools = this.session.getEnabledToolNames();
		this.#spawnPreviousTools ??= enabledTools;
		this.#spawnKickoffSeen = false;
		this.#spawnKickoffSending = true;
		this.#spawnPlan = undefined;
		this.session.setSpawnWindowOpen(true);
		const added = ["spawn_session", ...(cfgAskEnabled.get(this.settings) ? ["ask"] : [])].filter(
			name => !enabledTools.includes(name),
		);
		if (added.length > 0) await this.session.setActiveToolsByName([...enabledTools, ...added]);
	}

	/** Close the `/spawn` window and restore the tool set from before it opened, plus master mode's spawn tool. */
	async #endSpawnWindow(): Promise<void> {
		const previousTools = this.#spawnPreviousTools;
		if (!previousTools) return;
		this.#spawnPreviousTools = undefined;
		this.session.setSpawnWindowOpen(false);
		await this.session.setActiveToolsByName(previousTools);
		await this.#syncMasterSpawnTool();
	}

	/**
	 * Take a /spawn kickoff that never started out of the queue and put its `/spawn <request>` back in
	 * the editor. Queued follow-ups do not resume after an interrupt; the next prompt would flush it.
	 * The caller closes the window.
	 */
	#takeQueuedSpawnKickoff(): boolean {
		if (this.#spawnKickoffSeen || this.#spawnKickoffSending) return false;
		const { agent } = this.session;
		const steering = agent.peekSteeringQueue();
		const followUp = agent.peekFollowUpQueue();
		const kickoff = [...steering, ...followUp].find(isSpawnKickoff);
		if (!kickoff) return false;
		const keep = (message: AgentMessage) => message !== kickoff;
		agent.replaceQueues(steering.filter(keep), followUp.filter(keep));
		const images: ImageContent[] = [];
		if ("content" in kickoff && Array.isArray(kickoff.content)) {
			for (const part of kickoff.content) if (part.type === "image") images.push(part);
		}
		restoreDetachedDraft(this.composer, syntheticPromptDisplayText(kickoff as Message) ?? "/spawn", images);
		this.showStatus("The queued /spawn did not start: it is back in the editor.");
		return true;
	}

	/**
	 * The open /spawn window ends at this agent_end (FR-015). Before its kickoff
	 * started, it stays open only while the kickoff is being sent or is queued.
	 * After that, only the messages after the kickoff count.
	 */
	#spawnWindowEnds(messages: readonly AgentMessage[]): boolean {
		if (!this.#spawnKickoffSeen) {
			if (this.#spawnKickoffSending) return false;
			const { agent } = this.session;
			return ![...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()].some(isSpawnKickoff);
		}
		return spawnWindowShouldClose(messages.slice(messages.findLastIndex(isSpawnKickoff) + 1));
	}

	/**
	 * `/fork spawn`: open a pure fork as Sibling Session B. No model turn, no
	 * spawn window, no `spawn.confirm`, and no new message in A or B.
	 * `confirmBusy` false (the IDE fork request) skips the busy-turn question.
	 */
	async handleForkSpawnCommand(confirmBusy = true): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		if (confirmBusy && this.session.isStreaming) {
			const confirmed = await this.showHookConfirm(
				"Fork while a response is running?",
				"The child may not include the partial response. Continue opening a fork? The current session will keep running here.",
			);
			if (!confirmed) return;
		}
		try {
			await this.#spawnSibling({ mode: "fork" }, false);
		} catch (error) {
			this.showError(`Spawn failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * The `spawn_session` handler. The window stays open until the spawn run
	 * ends, so each task of the request gets its own call. `plan` shows the
	 * overview for two or more tasks. Shows a spawn failure in A, then throws it
	 * to the tool.
	 */
	async #handleSpawnRequest(request: SpawnRequest): Promise<string> {
		const confirm = cfgSpawnConfirm.get(this.settings);
		if (request.mode === "plan") {
			if (!confirm) return "spawn.confirm is off: no overview. Spawn each task.";
			if (this.#spawnPlan) throw new Error("The overview already showed for this /spawn.");
			const tasks = request.tasks ?? [];
			const approved = await this.showHookConfirm(`Spawn these ${tasks.length} sessions?`, tasks.join("\n"), {
				initialIndex: 1,
				signal: request.signal,
			});
			this.#spawnPlan = { approved, remaining: approved ? tasks.length : 0 };
			return approved ? `Approved: spawn the ${tasks.length} tasks.` : "Overview declined: spawn nothing.";
		}
		const plan = this.#spawnPlan;
		if (plan?.approved === false) throw new Error("The user declined this /spawn.");
		// An approved overview covers its tasks; a call beyond them asks again.
		const covered = plan !== undefined && plan.remaining > 0;
		if (covered) plan.remaining--;
		try {
			return await this.#spawnSibling(request, confirm && !covered);
		} catch (error) {
			this.showError(`Spawn failed: ${error instanceof Error ? error.message : String(error)}`);
			throw error;
		}
	}

	/**
	 * Create Sibling Session B in its own zmx session (contracts/omp-spawn.md).
	 * `/spawn` and `/fork spawn` share it. Throws with the reason on a refusal
	 * or failure; the caller shows it.
	 */
	async #spawnSibling(request: SpawnRequest, confirm: boolean): Promise<string> {
		const parent = process.env.ZMX_SESSION;
		if (!parent) throw new Error("spawn needs a zmx session");
		// B runs A's own zmx command, the one Emacs already accepted as a known Agent (FR-011).
		const executable = await zmxSessionExecutable(parent).catch(() => undefined);
		const launch = buildForkChildLaunch({
			session: this.session,
			sessionManager: this.sessionManager,
			settings: this.settings,
			model: request.model,
			...(executable ? { resolveCliEntryCmd: () => [executable] } : {}),
		});
		if (launch.apiKeyOverride) throw new Error(FORK_API_KEY_REFUSAL);
		const { mode } = request;
		const sourceCwd = this.sessionManager.getCwd();
		let forkFile: string | undefined;
		if (mode === "fork" || mode === "fork_handoff") {
			await this.sessionManager.flush();
			const sessionFile = this.sessionManager.getSessionFile();
			const saved = sessionFile
				? await fs.access(sessionFile).then(
						() => true,
						() => false,
					)
				: false;
			if (!sessionFile || !saved)
				throw new Error(`spawn cannot ${mode}: this session has no saved conversation yet`);
			forkFile = path.resolve(sessionFile);
		}
		// B expands it as a file command, so spec-kit and speckit-auto see a typed `/speckit.specify`.
		// B's commands come from its own directory; a new worktree has the source's. Without the
		// command B still starts, plain, and A reports the skip instead of dropping the task.
		let speckit = false;
		// Speckit-auto needs every phase command; B's own start check would skip it silently.
		let missingPhases: string[] = [];
		if (request.speckit) {
			const commands =
				request.cwd === undefined || path.resolve(request.cwd) === path.resolve(sourceCwd)
					? this.fileSlashCommands
					: new Set(
							(
								await loadSlashCommands({
									cwd: request.cwd,
									extensionRoots: this.session.effectiveExtensionRoots,
								})
							).map(cmd => cmd.name),
						);
			speckit = commands.has("speckit.specify");
			missingPhases = SPECKIT_PHASE_COMMANDS.filter(phase => !commands.has(`speckit.${phase}`));
		}
		let start = mode === "fork" ? undefined : (request.text ?? "");
		if (mode === "handoff_summary") {
			const label = "Writing the handoff summary for the new session…";
			const show = this.working === undefined;
			if (show) this.showWorking("maintenance", { label, startedAt: Date.now() });
			else this.setWorkingMessage(label);
			try {
				// A spec-kit child reads the summary as its feature description: its Next Steps must be
				// the spec-kit phases, not the direct edits a plain handoff would list.
				const focus = speckit
					? prompt.render(spawnSpeckitHandoffFocusPrompt, { focus: request.text })
					: request.text || undefined;
				const result = await this.session.generateHandoffDocument(focus, { signal: request.signal });
				if (!result) throw new Error("Handoff summary produced no content");
				start = result.document;
			} finally {
				if (show) this.clearWorking("maintenance");
				else this.setWorkingMessage();
			}
		}
		if (speckit) start = `/speckit.specify ${start}`;
		const speckitSkipped = request.speckit && !speckit;
		// A repeat spawn for the same work reuses the model's name: take the next free `-N`.
		const branch =
			request.new_worktree && request.branch ? await freeBranchName(sourceCwd, request.branch.trim()) : undefined;
		if (confirm) {
			const lines = [
				`Mode: ${mode}`,
				`Directory: ${branch ? `new worktree on branch ${branch} from ${sourceCwd}` : (request.cwd ?? sourceCwd)}`,
			];
			if (request.model) lines.push(`Model: ${request.model}`);
			lines.push("", start ?? "A copy of this conversation. It waits for you.");
			const confirmed = await this.showHookConfirm("Spawn this session?", lines.join("\n"), {
				initialIndex: 1,
				signal: request.signal,
			});
			if (!confirmed) return "Spawn declined";
		}
		const speckitScope = cfgSpeckitAutoDefaultOnStartup.get(this.settings);
		const { name, dir } = await spawnSession({
			dir: branch ? sourceCwd : (request.cwd ?? sourceCwd),
			branch,
			text: start,
			argv: [
				...launch.argv,
				...(forkFile ? ["--fork", forkFile] : []),
				// Speckit-auto runs the phases after `/speckit.specify`; the start text alone only specifies.
				// The configured scope wins; with the default off, the child runs every phase.
				...(speckit && missingPhases.length === 0
					? [`--speckit-auto=${speckitScope === "off" ? "full" : speckitScope}`]
					: []),
			],
			env: launch.env,
			// Emacs (omp-ade) never moves the focus to an `oa-origin=master` session,
			// so the user's chat with the master session is not interrupted.
			labels: this.masterModeEnabled ? { "oa-parent": parent, "oa-origin": "master" } : { "oa-parent": parent },
			publishState: false,
			settings: this.settings,
		});
		writeSpawnAnnouncement(name);
		this.showStatus(`Spawned ${name}`);
		const result = `Spawned ${name} in ${dir} (${mode})`;
		if (speckitSkipped) return `${result}; spec-kit skipped: no /speckit.specify in ${dir}`;
		if (speckit && missingPhases.length > 0) {
			return `${result}; speckit-auto skipped: no ${missingPhases.map(phase => `/speckit.${phase}`).join(", ")} in ${dir}`;
		}
		return result;
	}

	/** Spawned child side: publish `oa-state`/`oa-work` on this zmx session for the parent's `/despawn`. */
	#publishSpawnState(event: AgentSessionEvent): void {
		if (event.type === "agent_start") {
			// The run's first message joins `session.messages` only at its message_end.
			this.#spawnWorkPending = true;
		} else if (event.type === "message_start" && this.#spawnWorkPending) {
			// Skip injected developer/custom notices: the work is the run's user request.
			const { message } = event;
			if (message.role !== "user" && message.role !== "assistant") return;
			this.#spawnWorkPending = false;
			const work = message.role === "user" ? customMessageContentText(message.content) : "";
			this.#spawnStatePublish = this.#spawnStatePublish.then(() => publishState("working", work));
		} else if (event.type === "agent_end") {
			this.#spawnWorkPending = false;
			const turn = ++this.#spawnTurn;
			this.#spawnStatePublish = this.#spawnStatePublish.then(() => publishState("idle", undefined, turn));
		}
	}

	async handleDespawnCommand(): Promise<void> {
		const parent = process.env.ZMX_SESSION;
		if (!parent) {
			this.showError("no children: this Session is not in zmx");
			return;
		}
		let children: ZmxListEntry[];
		try {
			children = await listChildren(parent);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (children.length === 0) {
			this.showStatus("no child Sessions");
			return;
		}
		const picked = await this.showHookSelector(
			"End which child session?",
			children.map(child => ({ label: child.name, description: zmxEntryDir(child) })),
		);
		const child = children.find(entry => entry.name === picked);
		if (!child) return;
		const { name } = child;
		const policy = cfgWorktreeOnExit.get(this.settings);
		const worktree = policy === "keep" ? undefined : await worktreeFromLabels(child.fields);
		let state: SessionWorktreeState | undefined;
		let action: WorktreeExitAction = "keep";
		if (worktree) {
			try {
				state = await inspectSessionWorktree(worktree);
				action = decideWorktreeExit(policy, state);
			} catch (error) {
				this.showWarning(error instanceof Error ? error.message : String(error));
			}
		}
		const title = [`End child session ${name}?`];
		if (child.fields["oa-state"] === "working") {
			const work = child.fields["oa-work"];
			title.push(work ? `It is working on: ${work}` : "It is working on a turn.");
		}
		if (action === "prompt" && worktree && state) {
			const risk = describeWorktreeRisk(worktree, state);
			title.push(`Worktree ${worktree.path} (${worktree.branch})${risk ? `: ${risk}` : ""}`);
		}
		const endAndRemove = `End ${name} and remove its worktree`;
		const options =
			action === "keep"
				? [`End ${name}`, "Cancel"]
				: action === "remove"
					? [endAndRemove, "Cancel"]
					: [endAndRemove, `End ${name} and keep its worktree`, "Cancel"];
		const choice = await this.showHookSelector(title.join("\n"), options, { initialIndex: options.length - 1 });
		if (!choice || choice === "Cancel") return;
		// The choice above is the approval, so the plan confirms nothing again.
		const plan =
			choice === endAndRemove && worktree
				? await planWorktreeExit(
						[worktree],
						"remove",
						async () => true,
						message => this.showWarning(message),
					)
				: [];
		try {
			await killSibling(name);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		const messages = await removeExitWorktrees(plan);
		this.showStatus(
			plan.length > 0 && messages.length === 0 ? `Ended ${name} and removed its worktree` : `Ended ${name}`,
		);
		for (const message of messages) this.showWarning(message);
	}

	async #dispatchGoalSubcommand(sub: GoalSubcommand, rest: string, input?: ModePromptInput): Promise<boolean> {
		if (sub === "edit") return await this.#handleGoalEditSubcommand(rest, input);
		if (sub === "set") return await this.#handleGoalSetSubcommand(rest, input);
		if (sub !== "budget") await this.#goalActions[sub]();
		else if (!this.goalModeEnabled) {
			this.showWarning(
				this.#getPausedGoalState() ? "Resume the goal before adjusting the budget." : "No active goal.",
			);
		} else if (rest) await this.#handleGoalBudgetCommand(rest);
		else await this.#promptGoalBudgetEdit();
		return false;
	}

	readonly #goalActions = {
		edit: () => this.#handleGoalEditSubcommand(""),
		show: () => this.#showGoalDetails(),
		budget: () => this.#promptGoalBudgetEdit(),
		pause: () => this.#pauseGoalAction(),
		resume: () => this.#resumeGoalAction(),
		drop: () => this.#confirmAndDropGoal(),
	};

	async #openGoalMenu(state: "active" | "paused"): Promise<void> {
		const goal = this.session.getGoalModeState()?.goal;
		if (!goal) return;
		const summary = goal.objective.length > 48 ? `${goal.objective.slice(0, 47)}…` : goal.objective;
		const title = state === "active" ? `Goal: ${summary} (${goal.status})` : `Goal paused: ${summary}`;
		const menu = {
			"Show details": "show",
			"Edit objective…": "edit",
			"Adjust budget…": "budget",
			Pause: "pause",
			Resume: "resume",
			Drop: "drop",
		} as const;
		const items: (keyof typeof menu)[] =
			state === "active"
				? ["Show details", "Edit objective…", "Adjust budget…", "Pause", "Drop"]
				: ["Resume", "Show details", "Edit objective…", "Adjust budget…", "Drop"];
		const choice = await this.showHookSelector(title, items, undefined, { kind: "user" });
		if (choice && Object.hasOwn(menu, choice)) await this.#goalActions[menu[choice as keyof typeof menu]]();
	}

	#showGoalDetails(): void {
		const state = this.session.getGoalModeState();
		const goal = state?.goal;
		if (!goal) {
			this.showStatus("No goal set.");
			return;
		}
		const used = goal.tokensUsed.toLocaleString();
		const budgetLine =
			goal.tokenBudget !== undefined
				? `${used} / ${goal.tokenBudget.toLocaleString()} (${Math.max(0, goal.tokenBudget - goal.tokensUsed).toLocaleString()} left)`
				: `${used} (no budget)`;
		const lines = [
			`Objective: ${goal.objective}`,
			`Status: ${goal.status}${state?.enabled ? "" : " (paused)"}`,
			`Tokens: ${budgetLine}`,
			`Time spent: ${formatCoarseDuration(goal.timeUsedSeconds * 1000)}`,
		];
		this.showStatus(lines.join("\n"));
	}

	async #promptGoalBudgetEdit(): Promise<void> {
		const goal = this.session.getGoalModeState()?.goal;
		const prefill = goal?.tokenBudget !== undefined ? String(goal.tokenBudget) : "";
		const input = (
			await this.showHookEditor("Goal budget (number, `off`, or empty to cancel)", prefill, undefined, {
				promptStyle: true,
				kind: "user",
			})
		)?.trim();
		if (input) await this.#handleGoalBudgetCommand(input);
	}

	async #handleGoalEditSubcommand(
		rest: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		const goal = this.session.getGoalModeState()?.goal;
		// A completed goal clears the live state; edit its last objective into a fresh goal instead.
		const completed = goal
			? undefined
			: this.sessionManager
					.getBranch()
					.findLast(entry => entry.type === "custom" && entry.customType === "goal-completed");
		const completedData = completed?.type === "custom" ? (completed.data as { objective?: unknown }) : undefined;
		const previous = goal?.objective ?? (typeof completedData?.objective === "string" ? completedData.objective : "");
		if (!previous) {
			this.showWarning("No goal to edit.");
			return false;
		}
		const objective = (
			rest || (await this.showHookEditor("Edit goal", previous, undefined, { promptStyle: true, kind: "user" }))
		)?.trim();
		if (!objective) return false;
		if (!goal) return await this.#startGoalFromObjective(objective, input);
		if (objective === goal.objective) return false;
		const state = await this.session.goalRuntime.editObjective(objective);
		if (!state) return false;
		this.session.setGoalModeState(state);
		this.#updateGoalModeStatus();
		this.showStatus("Goal objective updated.");
		if (!this.goalModeEnabled) return false;
		if (this.session.isStreaming) {
			await this.session.sendGoalModeContext({ deliverAs: "steer" });
			return false;
		}
		this.#resetGoalContinuationSuppression();
		this.#scheduleGoalContinuation();
		return false;
	}

	async #pauseGoalAction(): Promise<void> {
		using _hold = this.#holdModeChanges();
		if (!this.goalModeEnabled) {
			this.showWarning("No active goal to pause.");
			return;
		}
		await this.session.goalRuntime.pauseGoal();
		await this.#exitGoalMode({ paused: true, reason: "paused" });
	}

	async #resumeGoalAction(): Promise<void> {
		if (!this.#getPausedGoalState()) {
			this.showWarning("No paused goal to resume.");
			return;
		}
		await this.#enterGoalMode({ resume: true, silent: true });
		this.showStatus("Goal mode resumed.", feedback.state);
		this.#scheduleGoalContinuation();
	}

	async #confirmAndDropGoal(): Promise<void> {
		if (!this.goalModeEnabled && !this.#getPausedGoalState()) {
			this.showWarning("No goal to drop.");
			return;
		}
		const confirmed = await this.showHookConfirm(
			"Drop goal?",
			"This removes the goal record. Accumulated usage stays in the session log.",
		);
		if (!confirmed) return;
		await this.session.goalRuntime.dropGoal();
		await this.#exitGoalMode({ reason: "dropped" });
	}

	/** Enter through the same goal activation path as `/goal set`, then start its first turn. */
	async startGoalAtStartup(objective: string): Promise<void> {
		await this.#enterGoalMode({ objective, silent: true });
		if (!this.goalModeEnabled) return;
		this.#resetGoalContinuationSuppression();
		await this.session.prompt(objective, { streamingBehavior: "steer" });
	}

	/** End the `working` hold of `init({ startupRun })` once the command-line prompts are dispatched. */
	settleStartupRun(): void {
		settleStartupRun();
	}

	async #startGoalFromObjective(objective: string, input?: ModePromptInput): Promise<boolean> {
		await this.#enterGoalMode({ objective, silent: true });
		this.#resetGoalContinuationSuppression();
		return this.#dispatchModePrompt(objective, input);
	}

	async #replaceGoalFromObjective(objective: string, input?: ModePromptInput): Promise<boolean> {
		const state = await this.session.goalRuntime.replaceGoal({ objective });
		this.session.setGoalModeState(state);
		this.goalModeEnabled = true;
		this.goalModePaused = false;
		this.#resetGoalContinuationSuppression();
		this.#updateGoalModeStatus();
		if (!this.session.isStreaming) return this.#submitViaWaiter(objective, input);
		await this.session.sendGoalModeContext({ deliverAs: "steer" });
		await this.#steerPrompt(objective, input);
		return true;
	}

	async #handleGoalSetSubcommand(rest: string, input?: ModePromptInput): Promise<boolean> {
		if (!this.goalModeEnabled && this.#getPausedGoalState()) {
			this.showWarning(GOAL_RESUME_FIRST);
			return false;
		}
		const inline = rest.trim();
		const objective = inline || (await this.#promptGoalObjective());
		if (!objective) return false;
		const draft = inline || !input ? input : { ...input, richText: undefined };
		if (this.goalModeEnabled) return await this.#replaceGoalFromObjective(objective, draft);
		return await this.#startGoalFromObjective(objective, draft);
	}

	#markDebateDrafting(planFilePath: string, planContent?: string): void {
		const state = this.session.getPlanModeState();
		if (!state?.enabled || state.workflow !== "debate") return;
		const previous = state.debate;
		const nextState: PlanModeState = {
			...state,
			planFilePath,
			debate: {
				phase: "drafting",
				round: previous?.round ?? 0,
				...(planContent === undefined ? {} : { planHash: hashPlanContent(planContent) }),
				...(previous?.summary === undefined ? {} : { summary: previous.summary }),
				...(previous?.findings === undefined ? {} : { findings: previous.findings }),
			},
		};
		this.session.setPlanModeState(nextState);
		this.sessionManager.appendModeChange("plan", serializePlanModeState(nextState));
	}

	async #invalidateDebateConsensus(planFilePath: string, planContent?: string): Promise<void> {
		this.#markDebateDrafting(planFilePath, planContent);
		this.showWarning("The plan changed after reviewer consensus. Human approval was not applied.");
		await this.session.followUp(prompt.render(planDebateConsensusInvalidatedPrompt, { planFilePath }), undefined, {
			synthetic: true,
		});
	}

	/**
	 * (Re-)open the plan review on the newest `local://<slug>-plan.md` (`/plan-review`). `fromExtension` backs
	 * `ctx.openPlanReview`: a busy session refuses instead of aborting, an open review is kept, refusals are
	 * silent. Resolves once a review awaits an answer.
	 */
	async openPlanReview(options?: { fromExtension?: boolean }): Promise<boolean> {
		const fromExtension = options?.fromExtension === true;
		const warn = (message: string): void => {
			if (!fromExtension) this.showWarning(message);
		};
		if (!this.planModeEnabled) {
			warn("Plan mode is not active.");
			return false;
		}
		if (fromExtension) {
			if (this.#hasAnswerablePlanReview()) return true;
			if (this.session.isStreaming || this.session.isCompacting) return false;
		}
		const noPlan = "No plan to review yet — write one to a local://<slug>-plan.md file first.";
		const state = this.session.getPlanModeState();
		const planFilePath =
			state?.workflow === "debate" ? state.planFilePath : (await listPlanFiles(this.#planFileOptions()))[0];
		if (!planFilePath) {
			warn(noPlan);
			return false;
		}
		const planContent = await this.#readPlanFile(planFilePath);
		if (!planContent?.trim()) {
			warn(noPlan);
			return false;
		}
		if (state?.workflow === "debate") {
			const reviewed =
				state.debate?.phase === "consensus" || state.debate?.phase === "deadlocked" ? state.debate : undefined;
			if (!reviewed) {
				warn("The independent reviewer has not accepted the current plan.");
				return false;
			}
			if (hashPlanContent(planContent) !== reviewed.planHash) {
				await this.#invalidateDebateConsensus(planFilePath, planContent);
				return false;
			}
		}
		const { title } = resolvePlanTitle({ planContent, planFilePath });
		const debateState = state?.workflow === "debate" ? state.debate : undefined;
		const opened = Promise.withResolvers<boolean>();
		let isOpen = false;
		void this.handlePlanApproval(
			{
				planFilePath,
				title,
				planExists: true,
				...(debateState?.phase === "consensus" || debateState?.phase === "deadlocked"
					? {
							consensusHash: debateState.planHash,
							...(debateState.phase === "deadlocked" ? { deadlocked: true } : {}),
						}
					: {}),
			},
			{
				abortTurn: !fromExtension,
				onOpened: () => {
					isOpen = true;
					opened.resolve(true);
				},
			},
		).then(
			// Returned without opening: still true when a concurrent open won the race.
			() => opened.resolve(fromExtension && this.#hasAnswerablePlanReview()),
			error => {
				opened.resolve(false);
				const message = errorMessage(error);
				this.showError(isOpen ? `Plan review failed: ${message}` : `Failed to open plan review: ${message}`);
			},
		);
		return opened.promise;
	}

	/** A plan review is open and can still take a remote answer. */
	#hasAnswerablePlanReview(): boolean {
		return this.#pendingPlanReview !== undefined && this.#planReviewPick !== undefined;
	}

	/** `abortTurn: false` skips the turn abort (the review is refused if a turn started); `onOpened` runs once open. */
	async handlePlanApproval(
		details: PlanApprovalDetails,
		options?: { abortTurn?: boolean; onOpened?: () => void },
	): Promise<void> {
		if (!this.planModeEnabled) {
			this.showWarning("Plan mode is not active.");
			return;
		}
		const abortTurn = options?.abortTurn !== false;
		const originSessionId = this.sessionManager.getSessionId();

		// An internal abort so the model does not keep re-submitting the plan while the review shows.
		if (abortTurn) await this.#abortPlanApprovalTurnSilently();

		const planFilePath = details.planFilePath || this.planModePlanFilePath || (await this.#getPlanFilePath());
		this.planModePlanFilePath = planFilePath;
		const planContent = await this.#readPlanFile(planFilePath);
		const planState = this.session.getPlanModeState();
		if (!planContent) {
			if (planState?.workflow === "debate") {
				await this.#invalidateDebateConsensus(planFilePath);
			} else {
				this.showError(`Plan file not found at ${planFilePath}`);
			}
			return;
		}
		// A stale review must not mount after leaving plan mode or switching sessions meanwhile.
		if (!this.planModeEnabled || this.sessionManager.getSessionId() !== originSessionId) return;
		// Without the abort barrier, a turn or review may have started; from here to the overlay is synchronous.
		if (!abortTurn && (this.session.isStreaming || this.session.isCompacting || this.#hasAnswerablePlanReview())) {
			return;
		}
		const debateConsensusHash = planState?.workflow === "debate" ? details.consensusHash : undefined;
		const debateReviewed =
			planState?.workflow === "debate" &&
			(planState.debate?.phase === "consensus" || planState.debate?.phase === "deadlocked")
				? planState.debate
				: undefined;
		if (
			planState?.workflow === "debate" &&
			(!debateConsensusHash ||
				!debateReviewed ||
				debateReviewed.planHash !== debateConsensusHash ||
				hashPlanContent(planContent) !== debateConsensusHash)
		) {
			await this.#invalidateDebateConsensus(planFilePath, planContent);
			return;
		}
		if (details.deadlocked && debateReviewed?.phase === "deadlocked") {
			this.showWarning(
				`The independent reviewer did not accept this plan after ${debateReviewed.round} rounds. The decision is yours; unresolved findings remain.`,
			);
		}

		// Promote the reviewed path so later refinement targets the same plan.
		if (planState?.enabled && planState.planFilePath !== planFilePath) {
			const nextState = { ...planState, planFilePath };
			this.session.setPlanModeState(nextState);
			this.sessionManager.appendModeChange("plan", serializePlanModeState(nextState));
			// Reported only once committed: the next planning turn reads this state.
			this.#notifyModeChanged();
		}

		// Model-tier slider picking the role model that executes the plan: starts on `default`, hidden for one tier.
		const cycle = this.session.getRoleModelCycle(cfgCycleOrder.get(this.session.settings));
		const defaultTierIndex = cycle ? cycle.models.findIndex(entry => entry.role === "default") : -1;
		const startTierIndex = defaultTierIndex >= 0 ? defaultTierIndex : (cycle?.currentIndex ?? 0);
		let selectedTierIndex = startTierIndex;
		const slider: HookSelectorSlider | undefined =
			cycle && cycle.models.length > 1
				? {
						caption: "continue with",
						index: startTierIndex,
						segments: cycle.models.map(entry => ({
							label: entry.role,
							detail: entry.model.name || entry.model.id,
						})),
						onChange: index => {
							selectedTierIndex = index;
							const next = choicesAt(index);
							request.options = next.options;
							this.#planReview?.setChoices(next.choices);
							refreshGuestReview();
						},
					}
				: undefined;
		// Keep-context follows the executing model: the selected tier, else the pre-plan model. Reported options
		// keep Refine (an extension brings its own feedback).
		const restoredModel = this.#planModePreviousModelState?.model ?? this.session.model;
		const choicesAt = (tierIndex: number): { options: PlanReviewOption[]; choices: PlanReviewOverlayChoice[] } => {
			const keep = this.#planKeepContextChoice(slider ? cycle!.models[tierIndex]?.model : restoredModel);
			return {
				options: [
					{ id: "execute", label: "Approve and execute", disabled: false },
					{ id: "compact", label: "Approve and compact context", disabled: false },
					keep.option,
					{ id: "refine", label: "Refine plan", disabled: false },
					{ id: "save", label: "Save", disabled: false },
				],
				choices: [
					{ id: "execute", label: "Approve and execute", detail: "Start fresh with just the plan" },
					{
						id: "compact",
						label: "Approve and compact context",
						detail: "Summarize this conversation, then execute",
					},
					keep.choice,
				],
			};
		};
		const initialChoices = choicesAt(startTierIndex);
		const helpText = `${actionKey("tui.select.cancel", this.keybindings)} cancel`;
		// In-overlay edits (mirrored to disk) and the annotation feedback Refine re-prompts with.
		let editedContent: string | undefined;
		let editWrite: Promise<number> | undefined;
		let feedback = "";
		const annotationStateKey = this.#resolvePlanFilePath(planFilePath);

		const reviewSessionId = this.sessionManager.getSessionId();
		const request: PlanReviewRequestedEvent = {
			type: "plan_review_requested",
			reviewId: crypto.randomUUID(),
			sessionId: reviewSessionId,
			title: details.title,
			planFilePath,
			planContent,
			options: initialChoices.options,
			tiers: slider
				? cycle!.models.map(entry => ({
						role: entry.role,
						provider: entry.model.provider,
						model: entry.model.id,
						...(entry.explicitThinkingLevel && entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
					}))
				: undefined,
		};
		const reviewId = request.reviewId;
		// Save writes the plan as it stands (in-overlay edits, else the file) and leaves the review open.
		const savePlan = async (content: string | undefined, presetPath?: string): Promise<void> => {
			try {
				const latestPlanContent = content ?? editedContent ?? (await this.#readPlanFile(planFilePath));
				if (latestPlanContent === null) {
					this.showError(`Plan file not found at ${planFilePath}`);
					return;
				}
				await this.#savePlan(latestPlanContent, details.title, presetPath);
			} catch (error) {
				this.showError(`Failed to save plan: ${errorMessage(error)}`);
			}
		};
		this.#pendingPlanReview = {
			request,
			save: () => void savePlan(undefined, planSaveFileName(details.title)),
			// The slider's onChange for remote answers; undefined when hidden (a lone tier is no selection).
			selectTier: slider
				? (role, choice) => {
						const index = cycle!.models.findIndex(entry => entry.role === role);
						if (index < 0 || choicesAt(index).options.find(option => option.id === choice)?.disabled)
							return false;
						this.#planReview?.setSliderIndex(index);
						return true;
					}
				: undefined,
		};
		const pending = this.#pendingPlanReview;
		// Bind the mirror to this room and review, not a successor. Replacing its request ID on an
		// edit or tier change prevents a guest approving a plan or set of choices it hasn't seen.
		const host = this.collabHost;
		let guestReview: AbortController | undefined;
		let guestApprovedContent: string | undefined;
		const refreshGuestReview = (): void => {
			guestReview?.abort();
			const model = this.#planReview;
			if (!host || !model || this.#pendingPlanReview !== pending || this.#planReviewOwner !== pending) return;
			guestReview = new AbortController();
			const { signal } = guestReview;
			const entries = model
				.entries()
				.filter(entry => entry.kind !== "approve" || entry.choice.disabled === undefined);
			const choices = entries.map(entry => {
				const { label, meta } = model.entryLabel(entry);
				return { label, description: entry.kind === "approve" ? (entry.choice.detail ?? meta) : undefined };
			});
			const tier = slider?.segments[selectedTierIndex];
			const heading = tier ? `${details.title} (${tier.label}: ${tier.detail})` : details.title;
			const body = editedContent === undefined ? model.source() : model.content();
			const result = host.requestGuestUi(
				{
					kind: "select",
					title: `Review plan: ${heading}\n\n${body}${feedback ? `\n\n${feedback}` : ""}`,
					options: choices,
					approval: true,
				},
				signal,
				{ retainOnReconnect: true },
			);
			const current = (): boolean => !signal.aborted && this.#pendingPlanReview === pending;
			void result?.then(async answer => {
				if (!current() || answer.kind === "unavailable") return;
				if (answer.value === undefined) {
					this.#hidePlanReview(pending);
					return;
				}
				const entry = entries[choices.findIndex(choice => choice.label === answer.value)];
				if (entry?.kind === "save") pending.save();
				else if (entry?.kind === "approve") {
					// Read after the overlay's write, and pin these bytes: finalization must
					// not re-read a different revision after the guest's pick settles.
					let latest: string | null;
					try {
						if (editWrite) await editWrite;
						latest = await this.#readPlanFile(planFilePath);
						if (!latest) throw new Error(`Plan file empty or missing at ${planFilePath}`);
					} catch (error) {
						if (current()) {
							this.showError(`Failed to read plan: ${errorMessage(error)}`);
							this.#hidePlanReview(pending);
						}
						return;
					}
					if (!current()) return;
					if (latest !== body) {
						editedContent = undefined;
						model.setPlanContent(latest);
						return; // setPlanContent refreshes the mirror along with the annotations.
					}
					if (model.selectOption(entry.choice.id)) {
						guestApprovedContent = body;
						return;
					}
				} else if (entry && model.selectOption(entry.id)) return;
				// Save doesn't settle a review. An unknown answer doesn't select a default, either.
				refreshGuestReview();
			});
		};
		const extensionRunner = this.session.extensionRunner;
		// `plan_review_resolved` reports the overlay closing (not the pick), after `plan_review_requested` was delivered.
		const requestDelivered = Promise.withResolvers<void>();
		const choicePromise = this.showPlanReview(
			planContent,
			"Plan mode - next step",
			initialChoices.choices,
			{
				helpText,
				refine: { id: "refine", label: "Refine plan" },
				onSave: content => void savePlan(content),
				onExternalEditor: () => void this.#openPlanInExternalEditor(planFilePath),
				onPlanEdited: content => {
					editedContent = content;
					editWrite = Bun.write(this.#resolvePlanFilePath(planFilePath), content);
				},
				onFeedbackChange: value => {
					feedback = value;
					refreshGuestReview();
				},
				annotationState: this.#planReviewAnnotationState.get(annotationStateKey),
				onAnnotationStateChange: state => {
					if (state.annotations.length > 0) this.#planReviewAnnotationState.set(annotationStateKey, state);
					else this.#planReviewAnnotationState.delete(annotationStateKey);
				},
				onClose: closedWith => {
					if (!extensionRunner) return;
					const resolved = {
						type: "plan_review_resolved",
						reviewId,
						sessionId: reviewSessionId,
						choice: request.options.find(option => option.id === closedWith)?.id,
						by: pending.remote ? "extension" : "local",
					} as const;
					void requestDelivered.promise.then(() => extensionRunner.emit(resolved));
				},
			},
			{ slider },
		);
		refreshGuestReview();
		options?.onOpened?.();
		// Handlers get their own copy so mutating the event cannot re-enable a refused choice.
		const requestedDelivery = extensionRunner?.emit(structuredClone(request));
		void requestedDelivery?.then(
			() => requestDelivered.resolve(),
			() => requestDelivered.resolve(),
		);
		const release = holdBlockedStatus({ state: "blocked", kind: "permission", msg: `Review plan: ${details.title}` });
		const choice = await choicePromise.finally(() => {
			guestReview?.abort();
			release();
		});
		if (this.#pendingPlanReview === pending) this.#pendingPlanReview = undefined;
		const remote = pending.remote;
		const closePlanReview = (): void => this.#hidePlanReview(pending);

		if (choice === "execute" || choice === "compact" || choice === "keep") {
			try {
				const approvedContent = guestApprovedContent ?? editedContent;
				const diskPlanContent =
					!debateConsensusHash && approvedContent !== undefined
						? approvedContent
						: await this.#readPlanFile(planFilePath);
				if (!diskPlanContent) {
					this.showError(`Plan file not found at ${planFilePath}`);
					closePlanReview();
					return;
				}
				let latestPlanContent = diskPlanContent;
				if (debateConsensusHash) {
					const liveState = this.session.getPlanModeState();
					const diskStillReviewed = hashPlanContent(diskPlanContent) === debateConsensusHash;
					const overlayStillReviewed =
						approvedContent === undefined || hashPlanContent(approvedContent) === debateConsensusHash;
					if (
						!diskStillReviewed ||
						!overlayStillReviewed ||
						liveState?.workflow !== "debate" ||
						(liveState.debate?.phase !== "consensus" && liveState.debate?.phase !== "deadlocked") ||
						liveState.debate.planHash !== debateConsensusHash
					) {
						// Do not overwrite a concurrent disk edit with the stale overlay buffer.
						if (diskStillReviewed && approvedContent !== undefined) {
							await Bun.write(this.#resolvePlanFilePath(planFilePath), approvedContent);
							latestPlanContent = approvedContent;
						}
						await this.#invalidateDebateConsensus(planFilePath, latestPlanContent);
						closePlanReview();
						return;
					}
				} else if (guestApprovedContent === undefined && approvedContent !== undefined) {
					await Bun.write(this.#resolvePlanFilePath(planFilePath), approvedContent);
					latestPlanContent = approvedContent;
				}
				// Approval applies the tier after restoring the pre-plan model; only a shown slider
				// counts, and a tier matching the restore (model and effective thinking level) is implicit.
				const restoredState = this.#planModePreviousModelState;
				const restoredIndex =
					cycle && restoredState?.model
						? cycle.models.findIndex(entry => {
								if (!routedModelsAreEqual(entry.model, restoredState.model)) return false;
								if (!entry.explicitThinkingLevel) return true;
								return entry.thinkingLevel === restoredState.thinkingLevel;
							})
						: -1;
				const executionModel =
					slider && cycle && selectedTierIndex !== restoredIndex ? cycle.models[selectedTierIndex] : undefined;
				const executionDispatched = await this.#approvePlan(latestPlanContent, {
					planFilePath,
					title: details.title,
					preserveContext: choice !== "execute",
					compactBeforeExecute: choice === "compact",
					executionModel,
					debate: planState?.workflow === "debate",
					reviewOwner: pending,
				});
				if (executionDispatched) this.#planReviewAnnotationState.delete(annotationStateKey);
			} catch (error) {
				this.showError(`Failed to finalize approved plan: ${errorMessage(error)}`);
			}
			closePlanReview();
			return;
		}

		if (choice === "refine") {
			// Offered locally only with feedback; a remote refine brings its own (non-blank).
			const refinement = remote?.choice === "refine" ? (remote.feedback ?? "") : feedback;
			if (planState?.workflow === "debate") {
				const latestPlanContent = editedContent ?? (await this.#readPlanFile(planFilePath)) ?? undefined;
				this.#markDebateDrafting(planFilePath, latestPlanContent);
			}
			try {
				if (this.onInputCallback) {
					const input = this.startPendingSubmission({ text: refinement });
					this.#planReviewAnnotationStateBySubmission.set(input, annotationStateKey);
					this.onInputCallback(input);
				} else {
					await this.session.prompt(refinement);
					this.#planReviewAnnotationState.delete(annotationStateKey);
				}
			} catch (error) {
				this.showError(`Failed to refine plan: ${errorMessage(error)}`);
			}
		}
		closePlanReview();
	}

	/** Consent-prompt variants `[headline, reassurance]`; the second line always states the same scope. */
	static #AUTOQA_CONSENT_PROMPTS: ReadonlyArray<readonly [string, string]> = [
		[
			"🧾 Your agent drafted a strongly worded letter to one of its tools.",
			"Mail it to the devs? Just the tool name + the grievance, nothing personal.",
		],
		[
			"🕵️ Your agent caught a tool acting suspicious.",
			"Tip off the devs? Tool name + the evidence, no personal info.",
		],
		[
			"👻 Your agent swears one of its tools is haunted.",
			"Call in the devs for an exorcism? Tool name + the spooky bit, nothing personal.",
		],
		["🫖 Your agent has tea about a tool.", "Spill it to the devs? Tool name + the tea, never anything personal."],
		[
			"🦆 Your agent explained a tool to its rubber duck. The duck is also confused.",
			"Escalate past the duck to the devs? Tool name + the confusion, no personal info.",
		],
		[
			"📟 Your agent is asking to speak to a tool's manager.",
			"Put the call through to the devs? Tool name + the complaint, nothing personal.",
		],
		[
			"🧂 Your agent is extremely salty about a tool.",
			"Let it salt the devs' inbox? Tool name + what soured it, no personal info.",
		],
		[
			"🐛 Your agent found a bug. A real one. In a tool.",
			"Hand the specimen to the devs? Tool name + where it crawled out, nothing personal.",
		],
		[
			"🍿 Your agent just watched a tool pull a plot twist nobody asked for.",
			"Send the devs a spoiler? Tool name + what happened, never anything personal.",
		],
		[
			"📉 Your agent's opinion of a tool just crashed.",
			"Send the post-mortem to the devs? Tool name + what tanked it, no personal info.",
		],
	];

	/**
	 * The report_tool_issue consent popup (mirrored to writable `/collab` guests). Shows the grievance that
	 * triggered it, with every field that gets sent; a long report is previewed until the user asks for all of it.
	 */
	async #promptAutoQaConsent(grievance: AutoQaGrievance): Promise<boolean | null> {
		const pool = InteractiveMode.#AUTOQA_CONSENT_PROMPTS;
		const [headline, body] = pool[Math.floor(Math.random() * pool.length)];
		let preview = autoQaReportPreview(grievance.report);
		for (;;) {
			const payload = [
				`Tool: ${grievance.tool} (${grievance.source})`,
				preview ?? grievance.report,
				`Model: ${grievance.model} · omp ${grievance.version}`,
			].join("\n");
			const choice = await this.#extensionUiController.showCollabAwareSelector(
				`${headline}\n${body}\n\n${payload}\n\nYes also sends later reports without asking; review them with \`omp grievances\`.`,
				preview === undefined ? ["Yes", "No"] : ["Yes", "No", AUTOQA_SHOW_FULL_REPORT],
				undefined,
				{ kind: "permission" },
			);
			if (choice !== AUTOQA_SHOW_FULL_REPORT) return choice === "Yes";
			preview = undefined;
		}
	}

	/**
	 * Ask to approve one `cfg://` change (collab guests too; first answer wins). Dismissal, a turn abort or a stop
	 * denies; an `ask.timeout` expiry drops the write as `timeout`.
	 */
	async #promptCfgChange(request: CfgChangeRequest, callerSignal?: AbortSignal): Promise<CfgApproval> {
		const headline = request.save
			? `💾 Your agent wants to save \`${request.path}\` to your config.`
			: `⚙️ Your agent wants to change \`${request.path}\` for this session.`;
		const warning = request.shadowedBy
			? `\n⚠️ Overridden by your ${request.shadowedBy}: the saved value won't take effect here.`
			: "";
		let timedOut = false;
		const timeout = askTimeoutMs(this.session.settings);
		const signal =
			callerSignal === undefined
				? this.#dialogLifetime.signal
				: AbortSignal.any([callerSignal, this.#dialogLifetime.signal]);
		const choice = await this.#extensionUiController.showCollabAwareSelector(
			`${headline}\n${request.previous} → ${request.value}${warning}`,
			[CFG_APPROVE_SESSION, CFG_APPROVE_ONCE, CFG_DENY],
			{
				// A reflexive Enter approves this change only, never the whole session.
				initialIndex: 1,
				timeout,
				signal,
				// An unanswered prompt approves nothing (the selector would auto-pick on expiry).
				onTimeout: () => (timedOut = true),
			},
			{ kind: "permission" },
		);
		if (timedOut) return "timeout";
		if (choice === CFG_APPROVE_SESSION) return "session";
		if (choice === CFG_APPROVE_ONCE) return "once";
		return "deny";
	}

	stop(): void {
		this.#inputController.disposeEnhancedPaste();
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		this.#bumpSpeckitGeneration();
		this.#cancelStartupBackground?.();
		this.#frame.releaseStartupInput();
		// Latch the title and program status first: the cleanup below (dialogs releasing their blocked-status
		// hold, working rows clearing) would otherwise publish run states into a terminal being handed back.
		if (this.#ownsTerminalChrome) {
			this.#ownsTerminalChrome = false;
			disposeProgramResume();
			// Stop the title spinner and latch writes off before handing the title back so no tick re-emits it.
			disposeTerminalTitleState();
			disposeProgramStatus();
			popTerminalTitle();
		}
		this.#closeAttempt?.abort();
		this.syncIdleMaintenanceView(null);
		this.#hidePlanReview();
		// Pending approvals deny; it stays aborted so queued ones deny on arrival.
		this.#dialogLifetime.abort();
		this.#streamPublisher?.dispose();
		this.#streamPublisher = undefined;
		void this.#recorder?.stop();
		this.#recorder = undefined;
		this.#working.clear();
		this.setTerminalProgress(false);
		this.#editorAreaDialog?.close();
		this.#micCursor?.dispose();
		this.#micCursor = undefined;
		this.#liveCommandController.dispose();
		this.#clearJudgmentBatchProgress();
		this.hud.progress.downloads.dispose();
		this.hud.modelCycle.clear();
		this.#cancelTodoAutoClearTimer();
		this.#cancelObserverUiSyncTimer();
		this.cancelGoalContinuation();
		clearInterval(this.#jobsSheetTimer);
		this.#jobsSheetTimer = undefined;
		this.#sttController?.dispose();
		this.#sttController = undefined;
		this.#extensionUiController.disposeSessionSwitchSubscription();
		this.#extensionUiController.clearExtensionTerminalInputListeners();
		this.#extensionUiController.clearHookWidgets();
		this.#extensionUiController.disposeComposerShapes();
		for (const unsubscribe of this.#eventBusUnsubscribers) unsubscribe();
		this.#eventBusUnsubscribers = [];
		this.#sessionInboxSync = this.#sessionInboxSync.then(() => this.#applySessionInbox(false, false));
		this.#observerRegistry.dispose();
		this.#agentRegistryUnsubscribe?.();
		this.#agentRegistryUnsubscribe = undefined;
		this.#agentRegistrySubscriptionTarget = undefined;
		this.#uiHelpers.discardParkedView();
		this.#eventController.dispose();
		this.#fireworks?.close();
		this.statusLine.dispose();
		this.unsubscribe?.();
		this.#cleanupUnsubscribe?.();
		// Process-global handlers must not outlive this instance.
		setAutoQaConsentHandler(null, null);
		setCfgApprovalHost(null);
		this.#disposeImageBlobWriter?.();
		this.#disposeImageBlobWriter = undefined;
		this.#disposeInlineImageLimits?.();
		this.#disposeInlineImageLimits = undefined;
		this.#hideSessionInfo();
		if (this.#ownsStartedUi) {
			void this.shell.stop().catch(error => {
				logger.warn("Terminal hand-back failed during stop", { error: errorMessage(error) });
			});
			this.#ownsStartedUi = false;
		}
		// The Markdown painter's link schemes and the link-click provider are process-wide.
		setLinkSchemes([]);
		setExtensionLinkClicksProvider(undefined);
		this.#presenter.setPresenters([]);
		this.isInitialized = false;
	}

	async #quitHostOwned(code: number): Promise<void> {
		try {
			await postmortem.quit(code);
		} catch {
			// Extension loading guards process.exit after cleanup ran: use the native exit.
			postmortem.exitProcess(code);
		}
	}

	/** Close the session and quit; operator quits are cancellable (extensions are asked first). */
	async shutdown(options?: { cancellable?: boolean }): Promise<void> {
		if (this.#isShuttingDown) {
			// Another close request ends the pending attempt's prompts; that attempt keeps the teardown.
			this.#closeAttempt?.abort();
			return;
		}
		// The memoized dispose already failed and would fail forever (#12238): quit without writing (128 + SIGINT).
		if (this.#teardownFailed) {
			await this.#quitHostOwned(130);
			return;
		}
		const signal = this.#beginClose();
		// Reversible decisions first: a refusal leaves the session exactly as it was.
		if (options?.cancellable !== false && !(await this.session.confirmClose(signal))) {
			this.#abandonClose();
			this.showStatus("Session close cancelled", feedback.state);
			// The refusal covers only this quit, not a pending `ctx.shutdown()`.
			if (this.shutdownRequested) void this.checkShutdownRequested();
			return;
		}
		// A signal teardown or stop() took over while extensions were asked.
		if (this.session.isDisposed || this.#dialogLifetime.signal.aborted) return;
		const worktreePlan = await this.#planOwnedWorktreeExit(signal);
		try {
			await this.#teardown({ clearResume: true });
		} catch (error) {
			this.#handleTeardownError("close", error);
			return;
		}
		for (const message of await removeExitWorktrees(worktreePlan)) {
			process.stderr.write(`${chalk.yellow(message)}\n`);
		}

		const sessionId = this.#resumableSessionId();
		if (sessionId) {
			// Command on its own line so triple-click selects just the command (#11001).
			process.stderr.write(`\n${chalk.dim("Resume this session with")}\n${chalk.dim(resumeCommand(sessionId))}\n`);
		}

		await this.#quitHostOwned(0);
	}

	#handleTeardownError(action: "close" | "restart", error: unknown): void {
		this.#abandonClose();
		const detail = errorMessage(error);
		// Only a failure after dispose began is permanent (memoized); earlier ones stay retryable.
		this.#teardownFailed = this.session.isDisposed;
		this.showError(
			this.#teardownFailed
				? `Could not ${action} session: ${detail}\nPress ${actionKey("app.clear", this.keybindings)} again to exit without saving the session log.`
				: `Could not ${action} session: ${detail}`,
		);
	}

	/** Apply `worktree.onExit` to this launch's worktrees (after stopping writers); returns those to remove. */
	async #planOwnedWorktreeExit(signal: AbortSignal): Promise<WorktreeExitPlan[]> {
		const policy = cfgWorktreeOnExit.get(this.settings);
		if (policy === "keep") return [];
		const owned: SessionWorktree[] = [];
		for (const worktree of this.#ownedWorktrees) {
			if (this.#worktreesInHook.has(worktree)) {
				this.showWarning(`Kept worktree ${shortenPath(worktree.path)}: its post-checkout hook is still running.`);
			} else {
				owned.push(worktree);
			}
		}
		if (owned.length === 0) return [];
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		this.cancelGoalContinuation();
		try {
			await this.session.abort();
			await this.#liveCommandController.stop();
		} catch (err) {
			this.showWarning(errorMessage(err));
		}
		return planWorktreeExit(
			owned,
			policy,
			(title, message) => this.showHookConfirm(title, message, { signal }),
			message => this.showWarning(message),
		);
	}

	/**
	 * Tear down as a process exit, then relaunch with the original argv, restoring this session when on disk.
	 * The teardown cuts running turns off (main and subagents) instead of stopping them, so the relaunch goes on
	 * with them through `--restore` exactly as after a crash.
	 * POSIX replaces the process image; the Windows launcher waits for this runtime to exit before relaunching.
	 */
	async restart(): Promise<void> {
		if (this.#isShuttingDown) return;
		try {
			// Bun can return a cached process.cwd() after the directory is unlinked. Linux fails
			// `realpath(".")`; macOS still resolves the removed path, so stat what it names.
			await fs.stat(await fs.realpath("."));
		} catch (error) {
			if (!isEnoent(error)) throw error;
			if (!this.#isShuttingDown) {
				this.showError("Could not restart: the working directory no longer exists. Run /move <dir> first.");
			}
			return;
		}
		if (this.#isShuttingDown) return;
		this.#beginClose();
		try {
			await this.#teardown({ reason: postmortem.Reason.EXIT });
		} catch (error) {
			this.#handleTeardownError("restart", error);
			return;
		}

		const sessionFile = this.sessionManager.isSessionOnDisk() ? this.sessionManager.getSessionFile() : undefined;
		const cmd = buildResumeArgv(sessionFile, this.sessionManager.getCwd());
		const resumeToken = getProgramResumeToken();
		await postmortem.cleanup();
		await postmortem.drainStdout();
		try {
			const handoff = requestSupervisedRestart(cmd, resumeToken);
			if (handoff) {
				await handoff;
				await postmortem.quit();
				return;
			}
		} catch (err) {
			process.stderr.write(`${chalk.red(`Restart handoff failed: ${errorMessage(err)}`)}\n`);
			await postmortem.quit(1);
			return;
		}
		if (process.platform !== "win32") {
			try {
				const env: Record<string, string> = {};
				for (const key in process.env) {
					const value = process.env[key];
					if (value !== undefined) env[key] = value;
				}
				// Restore the captured OSC 7577 token only for the replacement omp on this PTY.
				if (resumeToken) env[OSC_7577_TOKEN_ENV] = resumeToken;
				execReplace(cmd[0], cmd, env, []); // never returns on success
			} catch (err) {
				process.stderr.write(`${chalk.red(`Restart exec failed: ${errorMessage(err)}`)}\n`);
			}
		}
		try {
			const child = Bun.spawn(cmd, {
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
				...(resumeToken ? { env: { ...process.env, [OSC_7577_TOKEN_ENV]: resumeToken } } : {}),
			});
			await postmortem.quit(await child.exited);
		} catch (err) {
			process.stderr.write(`${chalk.red(`Restart spawn failed: ${errorMessage(err)}`)}\n`);
			await postmortem.quit(1);
		}
	}

	/** Session id only when its file was written (persistence is lazy; `--resume` needs the file, #8860). */
	#resumableSessionId(): string | undefined {
		const sessionId = this.sessionManager.getSessionId();
		const sessionFile = this.sessionManager.getSessionFile();
		return sessionId && sessionFile && this.sessionManager.isSessionOnDisk() ? sessionId : undefined;
	}

	/** Claim the one-shot `shutdown()`/`restart()` close before any await. */
	#beginClose(): AbortSignal {
		this.#isShuttingDown = true;
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		this.#bumpSpeckitGeneration();
		this.#closeAttempt = new AbortController();
		return this.#closeAttempt.signal;
	}

	/** Return to a usable session after a close attempt was refused or failed. */
	#abandonClose(): void {
		this.#isShuttingDown = false;
		this.#closeAttempt = undefined;
		// Re-arm ticks dropped while the close was claimed, unless teardown disposed the session.
		if (this.session.isDisposed) return;
		if (this.onInputCallback) this.#scheduleLoopAutoSubmit();
		this.#armSpeckitTick();
		this.#scheduleGoalContinuation();
	}

	/**
	 * Shared `shutdown()`/`restart()` teardown: dispose the session and hand the terminal back.
	 * `reason` is the dispose reason; absent, running turns are stopped as by a quit.
	 */
	async #teardown(options?: { clearResume?: boolean; reason?: postmortem.Reason }): Promise<void> {
		// A loop condition, auto-submit or goal continuation must not fire into a disposing session.
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		this.cancelGoalContinuation();

		// Report progress only once the teardown itself lingers.
		const stillClosingTimer = setTimeout(() => {
			this.showStatus("Still closing… (flushing memory backend / network)");
		}, STILL_CLOSING_DELAY_MS);
		try {
			this.#streamPublisher?.dispose();
			this.#streamPublisher = undefined;
			await this.#recorder?.stop();
			this.#recorder = undefined;
			await this.collabController.shutdown("host exited");
			await this.#liveCommandController.stop();
			await this.#disposeSideRequests();
			this.#focusController.dispose();

			// The memoized teardown shared with signals (registered in `init()`; before that, dispose directly).
			if (this.#signalTeardown) await this.#signalTeardown(options?.reason);
			else
				await this.session.dispose({
					mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS,
					reason: options?.reason,
				});
		} finally {
			clearTimeout(stillClosingTimer);
		}

		// A user quit removes the record. `/restart` re-reports first: dispose may have just persisted
		// the session, so the record gains its `--restore`.
		if (options?.clearResume) clearProgramResume();
		else {
			reportProgramResume();
			disposeProgramResume();
		}
		this.stop();
		// Also waits out a hand-back an earlier stop() left in flight.
		try {
			await this.shell.stop();
		} catch (error) {
			logger.warn("Terminal hand-back failed during teardown", { error: errorMessage(error) });
		}
	}

	requestShutdown(): void {
		this.shutdownRequested = true;
		// Run the settled-boundary check now rather than at the next keystroke.
		void this.checkShutdownRequested().catch(error => this.showError(`Shutdown failed: ${errorMessage(error)}`));
	}

	/** True while a foreground submission is accepted but not yet handed to the session. */
	hasPendingSubmission(): boolean {
		return this.#pendingSubmittedInput !== undefined;
	}

	async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested || this.isShuttingDown) return;
		// A settling admitted submission may start a turn whose work waitForIdle() must observe again.
		for (;;) {
			await this.session.waitForIdle();
			if (!this.session.hasAdmittedSubmission) break;
			await this.session.waitForAdmittedSubmissions();
		}
		// No await between this check and shutdown(): nothing can be admitted in between.
		if (
			this.isShuttingDown ||
			this.hasPendingSubmission() ||
			this.session.hasAdmittedSubmission ||
			this.session.isStreaming ||
			this.session.queuedMessageCount > 0 ||
			this.session.isRunActive
		) {
			return;
		}
		await this.shutdown({ cancellable: false });
	}

	setToolUIContext(uiContext: ExtensionUIContext, hasUI: boolean): void {
		this.#toolUiContextSetter(uiContext, hasUI);
	}

	present(factory: () => JSXNode, options?: PresentOptions): TranscriptBlock {
		const transcript = this.shell.transcript;
		const block = options?.before
			? transcript.insertBefore(options.before, factory, options)
			: transcript.append(factory, options);
		if (!options?.live) transcript.settle(block);
		return block;
	}

	presentAssistant(message?: AssistantMessage, options?: PresentAssistantOptions): AssistantView {
		return this.#presenter.presentAssistant(message, options);
	}

	createTranscriptReplica(entries: readonly TranscriptEntryLike[], clipped: boolean): TranscriptReplica {
		return new TranscriptReplica(
			{
				mode: this,
				shell: this.shell,
				display: this.#display,
				messages: this.#messageEnv,
				replaySteps: (target, context) => this.#uiHelpers.replaySteps(target, context),
			},
			entries,
			clipped,
		);
	}

	presentMessage(
		message: AgentMessage,
		options?: {
			readonly imageLinks?: readonly (string | undefined)[];
			readonly live?: boolean;
			readonly before?: TranscriptBlock;
		},
	): TranscriptBlock | undefined {
		return this.#presenter.presentMessage(message, options);
	}

	presentToolCall(spec: ToolCallSpec, options?: { readonly before?: TranscriptBlock }): PendingTool {
		// Publish the block together with its registered tool card: fleet indexes appended blocks.
		return batch(() => this.#presenter.presentToolCall(spec, options));
	}

	presentFileChanges(toolCallId: string, toolName: string, details: unknown, at?: number): void {
		batch(() => this.#presenter.presentFileChanges(toolCallId, toolName, details, at));
	}

	presentReadGroup(options?: { readonly before?: TranscriptBlock; readonly firstReadId?: string }): PendingTool {
		return this.#presenter.presentReadGroup(options);
	}

	presentExecRun(
		run: ExecRun,
		options?: { readonly deferred?: boolean; readonly recorded?: BashExecutionMessage | PythonExecutionMessage },
	): ExecRunPresentation {
		return this.#presenter.presentExecRun(run, options);
	}

	transcriptEntry(block: TranscriptBlock): TranscriptEntry | undefined {
		return this.#presenter.transcriptEntry(block);
	}

	presentEvent(event: Accessor<TranscriptEvent>): TranscriptBlock {
		return this.#presenter.presentEvent(event);
	}

	showWorking(kind: WorkingKind, spec: WorkingSpec): void {
		this.#working.show(kind, spec);
		this.syncComposerState();
	}

	clearWorking(kind?: WorkingKind): boolean {
		const cleared = this.#working.clear(kind);
		if (
			cleared &&
			kind === "maintenance" &&
			this.#working.kind === undefined &&
			(this.viewSession.isStreaming || this.viewSession.runStartedAt !== undefined)
		) {
			this.ensureWorkingRow();
		}
		// A run still waiting on outside work or its advisors gets its row back naming the wait.
		if (cleared) this.#eventController.restoreWaitLabel();
		// Synced regardless: Stop also follows `session.isStreaming`, which clears after the submission returns.
		this.syncComposerState();
		return cleared;
	}

	ensureWorkingRow(): void {
		this.#working.ensureTurn();
		this.syncComposerState();
	}

	interceptInput(handler: InputInterceptor): () => void {
		return this.shell.interceptInput(handler);
	}

	addGlobalKeyHandler(handler: (key: KeyEvent) => boolean): () => void {
		return this.shell.addGlobalKeyHandler(handler);
	}

	writeTerminal(data: string): void {
		this.shell.host?.driver.writeRaw(data);
	}

	async suspend<R>(run: () => Promise<R>): Promise<R> {
		const host = this.shell.host;
		if (!host) return await run();
		try {
			return await host.suspend(async () => {
				setTerminalTitleHandoff(true);
				return await run();
			});
		} finally {
			setTerminalTitleHandoff(false);
		}
	}

	/** The terminal's busy indicator (OSC 9;4; the driver keeps it alive where terminals drop it). */
	setTerminalProgress(busy: boolean): void {
		this.shell.host?.driver.setProgress(busy);
	}

	/** Whether a dialog holds the composer's place ({@link showEditorAreaDialog}). */
	editorAreaDialogOpen(): boolean {
		return this.#editorAreaDialog !== undefined;
	}

	/** Show `factory` in the composer's place, as the shell's home focus while open (#3349). */
	showEditorAreaDialog(factory: () => JSXNode, options?: OverlayOptions): OverlayHandle {
		this.#editorAreaDialog?.close();
		this.#inputController.cancelPendingImagePaste();
		const view = mountNode(factory, "An editor-area dialog");
		const frame = this.#frame;
		let closed = false;
		const handle: OverlayHandle = {
			node: view.node,
			get closed() {
				return closed;
			},
			close: () => {
				if (closed) return;
				closed = true;
				if (this.#editorAreaDialog === handle) this.#editorAreaDialog = undefined;
				const focused = this.shell.focused();
				const held = focused !== null && (focused === view.node || within(focused, view.node));
				if (frame.editorArea.peek() === view.node) {
					frame.editorArea.set(undefined);
					this.shell.setHome(this.composer.field);
				}
				view.dispose();
				if (held) this.shell.focus(null);
				options?.onClose?.();
			},
		};
		this.#editorAreaDialog = handle;
		frame.editorArea.set(view.node);
		this.shell.setHome(view.node);
		const focus = options?.focus ?? true;
		if (focus) this.shell.focus(focus === true ? view.node : focus(view.node));
		return handle;
	}

	/**
	 * Defer command panels while the agent streams (previewed above the editor), mounting them at the next settle.
	 * Tern has no append-only scrollback, so there they mount at once.
	 */
	presentCommandOutput(factory: () => JSXNode, options?: BlockOptions & { readonly live?: boolean }): void {
		if (!this.session.isStreaming || this.shell.native()) {
			this.present(factory, options);
			return;
		}
		const sessionId = this.sessionManager.getSessionId();
		if (this.#pendingCommandOutputSessionId !== sessionId) this.#resetPendingCommandOutput();
		this.#pendingCommandOutputSessionId = sessionId;
		this.#pendingCommandOutput.push(options ? { factory, options } : { factory });
		this.#pendingCommandOutputCommands += 1;
		this.#syncDeferredCommandPreview();
	}

	#resetPendingCommandOutput(): void {
		this.#pendingCommandOutput = [];
		this.#pendingCommandOutputSessionId = undefined;
		this.#pendingCommandOutputCommands = 0;
		this.#pendingCommandOutputPreviewFrom = 0;
	}

	#syncDeferredCommandPreview(): void {
		const deferred = this.hud.deferred;
		batch(() => {
			deferred.panels.set(
				this.#pendingCommandOutput.slice(this.#pendingCommandOutputPreviewFrom).map(item => item.factory),
			);
			deferred.commands.set(this.#pendingCommandOutputCommands);
			deferred.dismissKey.set(appInterruptKeys(this.keybindings)[0] ?? "escape");
		});
	}

	/** Esc: hide the previewed panels (they still mount at the settle); false when none is shown. */
	dismissDeferredCommandOutput(): boolean {
		if (this.#pendingCommandOutputPreviewFrom >= this.#pendingCommandOutput.length) return false;
		this.#pendingCommandOutputPreviewFrom = this.#pendingCommandOutput.length;
		this.#pendingCommandOutputCommands = 0;
		this.#syncDeferredCommandPreview();
		return true;
	}

	/** Mount every command panel queued for the current session while the agent was streaming. */
	flushPendingCommandOutput(): void {
		if (this.#pendingCommandOutput.length === 0) return;
		const pending = this.#pendingCommandOutput;
		const pendingSessionId = this.#pendingCommandOutputSessionId;
		this.#resetPendingCommandOutput();
		this.#syncDeferredCommandPreview();
		if (pendingSessionId !== this.sessionManager.getSessionId()) return;
		for (const item of pending) this.present(item.factory, item.options);
	}

	/** The Spotlight sheet of a shaped tool result: the original beside the text the model saw (or would have). */
	async #showSpotlightSheet(spotlight: SpotlightDetails, reduced: string): Promise<void> {
		if (this.#spotlightSheetHandle || !hasSpotlightOriginal(spotlight)) return;
		const sessionManager = this.viewSession.sessionManager;
		const original = await readArtifactText(sessionManager, spotlight.original.url);
		if (original === null) {
			this.showWarning(`The original of this result is gone (${spotlight.original.url}).`);
			return;
		}
		if (spotlight.holdout || spotlight.gated) {
			const shapedUrl = spotlight.original.shapedUrl;
			const shaped = shapedUrl ? await readArtifactText(sessionManager, shapedUrl) : null;
			if (shaped === null) {
				this.showWarning(`The would-be text of this held-out result is gone (${shapedUrl ?? "never saved"}).`);
				return;
			}
			reduced = shaped;
		}
		if (this.#spotlightSheetHandle) return;
		this.#spotlightSheetHandle = showSheet(
			this.shell,
			spotlightOverlay(spotlight),
			() =>
				jsx(SpotlightSheet, { spotlight, original, reduced, onClose: () => this.#spotlightSheetHandle?.close() }),
			{ onClose: () => this.#onSheetClosed("spotlight") },
		);
	}

	showSessionInfo(info: string, context?: ContextUsage): void {
		this.#hideSessionInfo();
		this.#sessionInfoOverlayHandle = showSheet(
			this.shell,
			SESSION_INFO_SHEET,
			() =>
				jsx(SessionInfo, {
					report: info,
					theme: currentTheme(),
					...(context ? { context } : {}),
					rows: () => this.shell.size().rows,
					onClose: () => this.#hideSessionInfo(),
					onCopy: (text: string) => void this.#copyToClipboardWithStatus(text),
				}),
			{ mouse: "off", onClose: () => this.#onSheetClosed("info") },
		);
	}

	/** Show the viewed session's raw provider stream (a connection line's Open raw stream). */
	async #openRawStream(): Promise<void> {
		await presentRawSseViewer(this.shell, this.viewSession.rawSseDebugBuffer, message =>
			this.showStatus(message, { dim: true }),
		);
	}

	async #copyToClipboardWithStatus(text: string): Promise<void> {
		try {
			await copyToClipboard(text);
			this.showStatus("Copied to clipboard", feedback.receipt);
		} catch (error) {
			this.showWarning(`Failed to copy: ${errorMessage(error)}`);
		}
	}

	/** The sessions a jobs sheet may show, in preference order: the viewed one, then the main one. */
	#jobsSheetSessions(): AgentViewSession[] {
		const viewed = this.viewSession;
		return viewed === this.session ? [viewed] : [viewed, this.session];
	}

	/** The jobs `session`'s jobs sheet lists. */
	#sheetJobIds(session: AgentViewSession): string[] {
		const tree = session.getAsyncJobTree();
		return tree ? [...tree.running, ...tree.recent].map(job => job.id) : [];
	}

	/**
	 * The jobs sheet: the viewed session's job tree, or the main session's when only it lists `selected`,
	 * opened on `selected`; Cancel only on the main session's own tree.
	 */
	showJobsSheet(selected?: string): void {
		if (this.#jobsSheetHandle) return;
		// The viewed session's sheet, unless only the main one lists the selected job (a mention of it).
		const sessions = this.#jobsSheetSessions();
		const session =
			(selected !== undefined && sessions.find(candidate => this.#sheetJobIds(candidate).includes(selected))) ||
			sessions[0]!;
		if (!session.getAsyncJobTree()) {
			this.showWarning("Async background jobs are unavailable in this session.");
			return;
		}
		// Output tails and pids change without events: the sheet reads the session again on this tick.
		const tick = signal(0);
		this.#jobsSheetTimer = setInterval(() => tick.set(tick.peek() + 1), JOBS_SHEET_REFRESH_MS);
		this.#jobsSheetHandle = showSheet(
			this.shell,
			JOBS_SHEET,
			() =>
				jsx(JobsPanel, {
					source: {
						load: () => session.getAsyncJobTree() ?? { running: [], recent: [] },
						inspect: (id: string) => session.inspectAsyncJob(id),
						...(session !== this.session
							? {}
							: {
									cancel: (id: string) => {
										session.cancelAsyncJob(id);
										tick.set(tick.peek() + 1);
									},
								}),
						expanded: () => this.toolOutputExpanded,
						toggleExpanded: () => this.toggleToolOutputExpansion(),
						close: () => this.#jobsSheetHandle?.close(),
					},
					...(selected ? { selected } : {}),
					refresh: tick,
				}),
			{ mouse: "off", onClose: () => this.#onSheetClosed("jobs") },
		);
	}

	/** A sheet closed: forget its handle and hand keys to the visible editor-area owner (#3349). */
	#onSheetClosed(sheet: "info" | "jobs" | "spotlight"): void {
		if (sheet === "info") this.#sessionInfoOverlayHandle = undefined;
		else if (sheet === "spotlight") this.#spotlightSheetHandle = undefined;
		else {
			this.#jobsSheetHandle = undefined;
			clearInterval(this.#jobsSheetTimer);
			this.#jobsSheetTimer = undefined;
		}
		this.#selectorController.focusActiveEditorArea();
	}

	#hideSessionInfo(): void {
		this.#sessionInfoOverlayHandle?.close();
	}

	resetTranscript(): void {
		this.#uiHelpers.discardParkedView();
		this.transcriptBlocks = new WeakMap();
		this.#frame.welcomeBlock = undefined;
		this.#headerBlocks = [];
		this.shell.transcript.clear();
		this.#frame.showWelcome();
		this.#syncHeaderExtras();
		this.#commandController.clearCommandReport();
	}

	showStatus(message: string, options?: ShowStatusOptions): void {
		this.#uiHelpers.showStatus(message, options);
	}

	showError(message: string): void {
		this.#pendingSubmittedInput = undefined;
		this.clearOptimisticUserMessage();
		this.#working.setMessage();
		this.clearWorking("turn");
		this.#uiHelpers.showError(message);
	}

	showPinnedError(message: string, actions?: readonly ErrorBannerAction[]): void {
		this.#hidePlanReview();
		this.shell.dock
			.slot("errorBanner")
			.set(() => jsx(ErrorBanner, { message, actions, onDismiss: () => this.clearPinnedError() }));
	}

	clearPinnedError(): void {
		this.shell.dock.slot("errorBanner").set(undefined);
	}

	showWarning(message: string, options?: { hideWithToolActivity?: boolean }): void {
		this.#uiHelpers.showWarning(message, options);
	}

	showActiveModelNotice(): void {
		this.#uiHelpers.showActiveModelNotice();
	}

	#handleLspStartupEvent(event: LspStartupEvent): void {
		if (event.type === "failed") {
			this.showWarning(`LSP startup failed: ${event.error}. It will retry lazily on write.`);
			return;
		}

		const failed = event.servers.filter(server => server.status === "error");
		if (failed.length === 0) return;
		const detail = failed.length === 1 && failed[0].error ? `: ${failed[0].error}` : "";
		const names = failed.map(server => server.name).join(", ");
		this.showWarning(`LSP startup failed for ${names}${detail}. It will retry lazily on write.`);
	}

	#warnThemeLoadError(): void {
		const failure = getThemeLoadError();
		const message = failure && `Theme "${failure.name}" could not load; using "dark". ${failure.error}`;
		if (message === this.#warnedThemeLoadError) return;
		this.#warnedThemeLoadError = message;
		if (message) this.showWarning(message);
	}

	/**
	 * Redraw the header under the welcome card: config warnings (#10048) as warning notices, then the
	 * startup changelog. Natively a notice keeps an empty chat's floating composer (it shows under it).
	 */
	#syncHeaderExtras(): void {
		const transcript = this.shell.transcript;
		for (const block of this.#headerBlocks) transcript.remove(block);
		this.#headerBlocks = [];
		const factories: (() => JSXNode)[] = this.session.configWarnings.map(
			warning => () => jsx(NoticeLine, { tone: "warning", message: warning }),
		);
		if (this.#headerAfter) factories.push(this.#headerAfter);
		if (factories.length === 0) return;
		const blocks = transcript.blocks();
		const welcome = this.#frame.welcomeBlock;
		const anchor = welcome ? blocks[blocks.indexOf(welcome) + 1] : blocks[0];
		for (const factory of factories) {
			const block = anchor
				? transcript.insertBefore(anchor, factory, { head: true })
				: transcript.append(factory, { head: true });
			transcript.settle(block);
			this.#headerBlocks.push(block);
		}
	}

	/** Set the working row's label (a function is re-read every frame); no argument restores the default. */
	setWorkingMessage(message?: string | (() => string)): void {
		this.#working.setMessage(message);
	}

	applyPendingWorkingMessage(): void {
		this.#working.applyPending();
	}

	showNewVersionNotification(newVersion: string): void {
		this.#uiHelpers.showNewVersionNotification(newVersion);
	}

	/** Show (or with `null`, clear) background auto-update progress after the welcome banner's version. */
	showVersionUpdate(update: VersionUpdate | null): void {
		this.#frame.welcome.update.set(update);
	}

	/** Add this launch's release notes below the welcome header (nothing when quiet or hidden). */
	showStartupChangelog(selection: StartupChangelogSelection): void {
		const mode = cfgStartupChangelogMode.get(settings);
		if (cfgStartupQuiet.get(settings) || mode === "hidden") return;
		this.#headerAfter = () => jsx(StartupChangelog, { selection, mode });
		this.#syncHeaderExtras();
	}

	clearEditor(): void {
		this.#uiHelpers.clearEditor();
	}

	updatePendingMessagesDisplay(): void {
		this.#uiHelpers.updatePendingMessagesDisplay();
	}

	queueCompactionMessage(
		text: string,
		mode: "steer" | "followUp",
		images?: ImageContent[],
		options?: { preserveDraft?: boolean; richText?: readonly RichTextPart[] },
	): void {
		this.#uiHelpers.queueCompactionMessage(text, mode, images, options);
	}

	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		return this.#uiHelpers.flushCompactionQueue(options);
	}

	runYieldCompaction(): void {
		if (!this.yieldCompaction) return;
		// Not awaited: the compaction outlives the event dispatch or submission that starts it.
		void this.#commandController
			.runYieldCompaction()
			.catch(error => logger.warn("Queued compaction failed", { error: String(error) }));
	}

	flushPendingExecRuns(): void {
		this.#presenter.flushPendingExecRuns();
	}

	clearPendingExecRuns(): void {
		this.#presenter.clearPendingExecRuns();
	}

	isKnownSlashCommand(text: string): boolean {
		return this.#uiHelpers.isKnownSlashCommand(text);
	}

	addMessageToChat(
		message: AgentMessage,
		options?: { imageLinks?: readonly (string | undefined)[]; live?: boolean },
	): TranscriptBlock[] {
		return this.#uiHelpers.addMessageToChat(message, options);
	}

	renderSessionContext(sessionContext: SessionContext, options?: RenderSessionContextOptions): void {
		for (const message of sessionContext.messages) this.noteDisplayableThinkingContent(message);
		this.#uiHelpers.renderSessionContext(sessionContext, options);
	}

	/** Build a session context in bounded chunks so terminal input runs between event-loop turns. */
	async renderSessionContextIncrementally(
		sessionContext: SessionContext,
		options: RenderSessionContextOptions,
		renderChunk?: () => void,
	): Promise<void> {
		for (const message of sessionContext.messages) this.noteDisplayableThinkingContent(message);
		await this.#uiHelpers.renderSessionContextIncrementally(sessionContext, options, renderChunk);
	}

	/** Park main before viewing an agent; reconcile optimistic prompts from durable history on return. */
	parkView(): void {
		this.#uiHelpers.parkView({
			optimistic: !!this.#pendingSubmittedInput || this.#optimisticUserMessageBlocks.length !== 0,
		});
	}

	async renderInitialMessages(options?: RenderInitialMessagesOptions): Promise<void> {
		// A focus switch replays another session's transcript: claim that session's link schemes first.
		this.#applyExtensionLinks();
		this.#applyTranscriptPresenters();
		await this.#uiHelpers.renderInitialMessages(options);
		void this.#btwController.placeNotes();
		this.syncRetryHintRow();
		// A switch or tree move that replays the transcript strands a `/compact` queued for the old position.
		this.#inputController.releaseStaleYieldCompaction();
		// Every resume path (startup, picker, extension switch) replays the transcript here.
		if (!this.focusedAgentId) void this.#offerStaleModelProfile();
	}

	/** Offer the profile switch a resume found stale; the session keeps its model on "No". */
	async #offerStaleModelProfile(): Promise<void> {
		const stale = this.session.takeStaleModelProfile();
		if (!stale) return;
		const current = this.session.model;
		const target = `${stale.model.provider}/${stale.model.id}`;
		const confirmed = await this.showHookConfirm(
			`Switch to model profile '${stale.profile}'?`,
			`This session runs ${current ? `${current.provider}/${current.id}` : "no model"}, but the profile now sets ${stale.role} → ${target}.`,
		);
		if (!confirmed) return;
		try {
			const result = await this.session.applyModelProfile(stale.profile, stale.role);
			this.statusLine.refresh();
			this.updateEditorBorderColor();
			if (!result) {
				this.showStatus(`Model profile ${stale.profile} is no longer configured`);
			} else if (!result.model) {
				this.showStatus(`Model profile ${stale.profile}: no configured role resolved to an available model`);
			} else if (cfgModelProfileSwitchNotice.get(this.settings)) {
				this.showStatus(`Model profile ${stale.profile}: now on ${result.model.provider}/${result.model.id}`);
			}
		} catch (error) {
			this.showError(`Failed to set model profile: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	/** Reconcile the idle "F5 to Retry" row with the transcript tail (turn end and every replay). */
	syncRetryHintRow(): void {
		this.#working.syncRetryHint();
	}

	truncateTranscriptFromMessage(message: AgentMessage): boolean {
		return this.#uiHelpers.truncateTranscriptFromMessage(message);
	}

	getUserMessageText(message: Message): string {
		return this.#uiHelpers.getUserMessageText(message);
	}

	findLastAssistantMessage(): AssistantMessage | undefined {
		return this.#uiHelpers.findLastAssistantMessage();
	}

	extractAssistantText(message: AssistantMessage): string {
		return this.#uiHelpers.extractAssistantText(message);
	}

	handleExportCommand(text: string): Promise<void> {
		return this.#commandController.handleExportCommand(text);
	}

	handleTraceCommand(): Promise<void> {
		return this.#commandController.handleTraceCommand();
	}

	async handleDumpCommand(): Promise<void> {
		return this.#commandController.handleDumpCommand();
	}

	async handleDumpAllCommand(): Promise<void> {
		return this.#commandController.handleDumpAllCommand();
	}

	async handleDumpAnonCommand(): Promise<void> {
		return this.#commandController.handleDumpAnonCommand();
	}

	handleAdvisorDumpCommand(isRaw?: boolean) {
		return this.#commandController.handleAdvisorDumpCommand(isRaw);
	}

	handleDebugTranscriptCommand(): Promise<void> {
		return this.#commandController.handleDebugTranscriptCommand();
	}

	handleShareCommand(): Promise<void> {
		return this.#commandController.handleShareCommand();
	}

	handleTodoCommand(args: string, editorOrigin?: string): Promise<void> {
		return this.#todoCommandController.handleTodoCommand(args, editorOrigin);
	}

	handleSessionCommand(): Promise<void> {
		return this.#commandController.handleSessionCommand();
	}

	handleAdvisorStatusCommand(): Promise<void> {
		return this.#commandController.handleAdvisorStatusCommand();
	}

	handleJobsCommand(options?: { full?: boolean }): Promise<void> {
		return this.#commandController.handleJobsCommand(options);
	}

	handleUsageCommand(reports?: UsageReport[] | null): Promise<void> {
		return this.#commandController.handleUsageCommand(reports);
	}

	async handleChangelogCommand(args = ""): Promise<void> {
		await this.#commandController.handleChangelogCommand(args);
	}

	handleHotkeysCommand(): void {
		this.#commandController.handleHotkeysCommand();
	}

	handleToolsCommand(): void {
		this.#commandController.handleToolsCommand();
	}

	handleContextCommand(): Promise<void> {
		return this.#commandController.handleContextCommand();
	}

	#vibeSessionTransitionBlocked(): boolean {
		if (!this.vibeModeEnabled) return false;
		this.showWarning("Exit vibe mode first.");
		return true;
	}

	/** End the session-bound side requests (`/btw`, `/omfg`, `/cleanse`). */
	async #disposeSideRequests(): Promise<void> {
		await this.#btwController.dispose();
		this.#omfgController.dispose();
		this.#cleanseController.dispose();
	}

	async prepareSessionSwitch(): Promise<void> {
		this.#clearJudgmentBatchProgress();
		await this.#disposeSideRequests();
		this.clearPinnedError();
		this.#hidePlanReview();
		// The old session keeps its saved entry; only the in-memory mode stops.
		if (this.#resetSpeckitAuto()) this.showStatus("Speckit-auto mode stopped: the session changed.");
	}

	async handleClearCommand(): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.#newSessionKeepingSpeckitAuto(() => this.#commandController.handleClearCommand());
	}

	/** User-initiated `/new`: {@link handleClearCommand}, then `plan.defaultOnStartup` as at launch. */
	async handleNewCommand(): Promise<void> {
		const previousSessionId = this.sessionManager.getSessionId();
		await this.handleClearCommand();
		if (this.sessionManager.getSessionId() === previousSessionId) return;
		await this.#applyPlanModeDefault();
		this.#applySpeckitAutoDefault();
	}

	handleFreshCommand(): Promise<void> {
		return this.#commandController.handleFreshCommand();
	}

	handleResetContextCommand(): Promise<void> {
		return this.#commandController.handleResetContextCommand();
	}

	async handleDeleteCommand(): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		const previousSessionId = this.sessionManager.getSessionId();
		await this.#newSessionKeepingSpeckitAuto(() => this.#commandController.handleDeleteCommand());
		if (this.sessionManager.getSessionId() !== previousSessionId) this.#applySpeckitAutoDefault();
	}

	/** Like the model profile, the mode stays on in the new session; the run stays saved in the old one. */
	async #newSessionKeepingSpeckitAuto(startNewSession: () => Promise<void>): Promise<void> {
		const keep = this.speckitAutoEnabled;
		const scope = this.#speckitScope;
		const sessionId = this.sessionManager.getSessionId();
		await this.prepareSessionSwitch();
		try {
			await startNewSession();
		} finally {
			if (keep) {
				// A cancelled or failed switch leaves the old session: bring its saved state back.
				if (this.sessionManager.getSessionId() === sessionId) {
					this.restoreSpeckitAuto();
				} else if (!this.masterModeEnabled) {
					this.speckitAutoEnabled = true;
					this.#speckitScope = scope;
					this.#saveSpeckitAutoState();
					this.#updateSpeckitAutoStatus();
				}
			}
		}
	}

	async handleForkCommand(placement?: "pane" | "window"): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		if (!placement) {
			await this.#disposeSideRequests();
		}
		await this.#commandController.handleForkCommand(placement);
	}

	async handleMoveCommand(targetPath?: string): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.#commandController.handleMoveCommand(targetPath);
	}

	async handleWorktreeCommand(branch?: string, options?: { keepChanges?: boolean }): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		const worktree = await this.#commandController.handleWorktreeCommand(branch, options);
		if (!worktree) return;
		this.#ownedWorktrees.push(worktree);
		this.#worktreesInHook.add(worktree);
		try {
			await this.#commandController.runWorktreeHook(worktree);
		} finally {
			this.#worktreesInHook.delete(worktree);
		}
	}

	/** Whether {@link maybeAutoCreateWorktree} may ask the user (before the git check, so possibly yes needlessly). */
	mayAskForStartupWorktree(): boolean {
		return cfgWorktreeOnStart.get(this.settings) === "ask";
	}

	/** Apply `worktree.onStart` to a fresh launch (no-op outside git; failures only warn). */
	async maybeAutoCreateWorktree(): Promise<void> {
		try {
			if (
				cfgWorktreeOnStart.get(this.settings) === "off" ||
				!(await canAutoCreateWorktree(this.sessionManager.getCwd(), this.settings))
			)
				return;
			if (
				!this.mayAskForStartupWorktree() ||
				(await this.showHookConfirm(
					"Create a worktree for this session?",
					"Work happens on a new wt/* branch; this checkout stays untouched.",
				))
			)
				await this.handleWorktreeCommand(undefined, { keepChanges: false });
		} catch (err) {
			this.showWarning(`Worktree not created: ${errorMessage(err)}`);
		}
	}

	async handleWorktreeMoveCommand(targetPath?: string): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.#commandController.handleWorktreeMoveCommand(targetPath);
	}

	withBtwSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		return this.#btwController.withSessionMove(operation);
	}

	handleRenameCommand(title: string): Promise<void> {
		return this.#commandController.handleRenameCommand(title);
	}

	handleMemoryCommand(text: string): Promise<void> {
		return this.#commandController.handleMemoryCommand(text);
	}

	async handleSTTToggle(): Promise<void> {
		await this.#readySTTController()?.toggle(this.composer, this.#dictationCallbacks(this.composer));
	}

	/** The composer microphone: start a draft-only capture, or stop (or cancel the start of) the running one. */
	async #toggleComposerDictation(): Promise<void> {
		if (this.#dictationStarting || this.#sttController?.state === "recording") {
			await this.#sttController?.stop();
			return;
		}
		if (this.#sttController?.state === "transcribing") return;
		const controller = this.#readySTTController();
		if (!controller) return;
		this.#dictationStarting = true;
		if (this.#frame.dictation.peek() !== undefined) this.#frame.dictation.set("starting");
		try {
			await controller.start(this.composer, { ...this.#dictationCallbacks(this.composer), manualSubmit: true });
		} finally {
			this.#dictationStarting = false;
			// A start that failed or was cancelled reports no state of its own.
			if (this.#frame.dictation.peek() === "starting") this.#frame.dictation.set(controller.state);
		}
	}

	dictationSpaceHold(target: DictationTarget): SpaceHoldHandler {
		return {
			enabled: () => cfgSttEnabled.get(settings),
			onStart: () => void this.#readySTTController()?.start(target, this.#dictationCallbacks(target)),
			onEnd: () => void this.#sttController?.stop(),
		};
	}

	/** The speech-to-text controller, created on first use; undefined (warned) under live mode or disabled STT. */
	#readySTTController(): STTController | undefined {
		if (this.#liveCommandController.active) {
			this.showWarning("End live mode before using push-to-talk speech input.");
			return undefined;
		}
		if (!cfgSttEnabled.get(settings)) {
			this.showWarning("Speech-to-text is disabled. Enable it in settings: stt.enabled");
			return undefined;
		}
		this.#sttController ??= new STTController({
			settings: this.settings,
			registry: this.session.modelRegistry,
			getSessionId: () => this.session.sessionId,
			getSessionProvider: () => this.session.model?.provider,
		});
		return this.#sttController;
	}

	/** Callbacks for a capture dictating into `target` (the mic glyph replaces its cursor meanwhile). */
	#dictationCallbacks(target: DictationTarget): SttCallbacks {
		return {
			showWarning: (msg: string) => this.showWarning(msg),
			showStatus: (msg: string) => this.showStatus(msg, { key: "dictation" }),
			clearStatus: () => this.#uiHelpers.clearKeyedStatus("dictation"),
			onLevel: level => this.#frame.dictationLevel.set(meterValue(voiceEnergy(level))),
			onStateChange: (state: SttState) => {
				// Duck assistant speech while the user is talking.
				if (state === "recording") vocalizer.duck();
				else {
					vocalizer.unduck();
					this.#frame.dictationLevel.set(0);
				}
				if (this.#frame.dictation.peek() !== undefined) this.#frame.dictation.set(state);
				if (state === "recording") {
					this.#micCursor?.dispose();
					this.#micCursor = new MicCursor(target);
				} else if (state === "transcribing") {
					this.#micCursor?.showTranscribing();
				} else {
					this.#micCursor?.dispose();
					this.#micCursor = undefined;
				}
			},
		};
	}

	/** Start a `/record` screen capture, or stop the running one and report where it was saved. */
	async toggleRecording(): Promise<void> {
		const active = this.#recorder;
		if (active) {
			this.#recorder = undefined;
			const elapsed = active.elapsedMs;
			await active.stop();
			this.statusLine.setModes({ recording: false });
			this.showStatus(
				`Saved ${formatDuration(elapsed)} recording to ${active.path} · replay: omp play · share: omp clip`,
			);
			return;
		}
		if (this.#recorderStarting) return;
		this.#recorderStarting = true;
		const cwd = this.sessionManager.getCwd();
		try {
			this.#recorder = await SessionRecorder.start({
				frames: this.#frameSource(),
				redactor: await StreamRedactor.load(cwd, cfgStreamRedactPatterns.get(this.settings)),
				title: this.sessionManager.getSessionName() || path.basename(cwd),
				path: newRecordingPath(this.sessionManager.getSessionId()),
			});
		} catch (error) {
			this.showError(`Could not start recording: ${errorMessage(error)}`);
			return;
		} finally {
			this.#recorderStarting = false;
		}
		this.statusLine.setModes({ recording: true });
		this.showStatus(`Recording to ${this.#recorder.path} · /record again to stop`);
	}

	/** Why live mode cannot start right now, or `undefined` when it can. */
	#liveStartBlocker(): string | undefined {
		return this.#dictationStarting || (this.#sttController && this.#sttController.state !== "idle")
			? "Finish the current speech-to-text capture before starting live mode."
			: undefined;
	}

	/** Start or stop the Codex-backed realtime voice surface. */
	async handleLiveCommand(): Promise<void> {
		const blocker = this.#liveStartBlocker();
		if (blocker) {
			this.showWarning(blocker);
			return;
		}
		await this.#liveCommandController.handleCommand();
	}

	/** Start a live session whose audio runs on an extension's own WebRTC peer. */
	async startRemoteLive(options: ExtensionLiveStartOptions): Promise<ExtensionLiveSession> {
		const blocker = this.#liveStartBlocker();
		if (blocker) throw new Error(blocker);
		return await this.#liveCommandController.startRemote(options);
	}

	async showDebugSelector(): Promise<void> {
		await this.#selectorController.showDebugSelector();
	}

	async runDebugTool(id: string): Promise<void> {
		await this.#selectorController.runDebugTool(id);
	}

	showAgentHub(options?: AgentHubOpenOptions): void {
		// On a tray host the key goes into the tray (or nothing); with its agents off it opens the hub.
		if (options?.trayFirst && this.#trayShown()) {
			if (this.hud.tray.focusTray() || cfgDisplayPinnedAgents.get(settings) !== "off") return;
		}
		this.#selectorController.showAgentHub(this.#observerRegistry, options, {
			prompt: (act, prompt) => this.#onPromptAction(act, prompt),
			reply: (act, message, copyText) => this.#onTranscriptAction(act, message, copyText),
		});
	}

	resetObserverRegistry(): void {
		this.#observerRegistry.resetSessions();
		this.#observerRegistry.setMainSession(this.sessionManager.getSessionFile() ?? undefined);
	}

	handleBashCommand(command: string, excludeFromContext?: boolean): Promise<void> {
		return this.#commandController.handleBashCommand(command, excludeFromContext);
	}

	handlePythonCommand(code: string, excludeFromContext?: boolean): Promise<void> {
		return this.#commandController.handlePythonCommand(code, excludeFromContext);
	}

	async handleMCPCommand(text: string): Promise<void> {
		await new MCPCommandController(this).handle(text);
	}

	async handleSSHCommand(text: string): Promise<void> {
		await new SSHCommandController(this).handle(text);
	}

	handleCompactCommand(
		customInstructions?: string,
		mode?: CompactMode,
		beforeFlush?: (outcome: CompactionOutcome) => void | Promise<void>,
		options?: Pick<CompactOptions, "internalGuidance" | "readerModel">,
	): Promise<CompactionOutcome> {
		return this.#commandController.handleCompactCommand(customInstructions, mode, beforeFlush, options);
	}

	handleShakeCommand(mode: ShakeMode): Promise<void> {
		return this.#commandController.handleShakeCommand(mode);
	}

	executeCompaction(
		customInstructionsOrOptions?: string | CompactOptions,
		isAuto?: boolean,
	): Promise<CompactionOutcome> {
		return this.#commandController.executeCompaction(customInstructionsOrOptions, isAuto);
	}

	openInBrowser(urlOrPath: string): void {
		this.#commandController.openInBrowser(urlOrPath);
	}

	showSettingsSelector(): void {
		this.#selectorController.showSettingsSelector();
	}

	showUsageDashboard(reports: UsageReport[], sessionAiu?: AiuTotals): void {
		this.#selectorController.showUsageDashboard(reports, sessionAiu);
	}

	showAdvisorConfigure(): void {
		this.#selectorController.showAdvisorConfigure();
	}

	showHistorySearch(): void {
		this.#selectorController.showHistorySearch();
	}

	showExtensionsDashboard(): void {
		void this.#selectorController.showExtensionsDashboard();
	}

	showAgentsDashboard(): void {
		void this.#selectorController.showAgentsDashboard();
	}

	showGitUi(revision?: string): void {
		void this.#selectorController.showGitTui(revision);
	}

	showModelSelector(options?: { temporaryOnly?: boolean }): void {
		this.#selectorController.showModelSelector(options);
	}

	showModelProfilePicker(): void {
		this.#selectorController.showModelProfilePicker();
	}

	switchSessionModel(model: Model, thinkingLevel?: ConfiguredThinkingLevel, speed?: ModelSpeed): Promise<void> {
		return this.#selectorController.switchSessionModel(model, thinkingLevel, speed);
	}

	showPluginSelector(mode?: "install" | "uninstall"): Promise<void> {
		return this.#selectorController.showPluginSelector(mode);
	}

	showUserMessageSelector(options?: RewindOpen): Promise<void> {
		return this.#selectorController.showUserMessageSelector(options);
	}

	showCopySelector(): Promise<void> {
		return this.#selectorController.showCopySelector();
	}

	showTreeSelector(): Promise<void> {
		return this.#selectorController.showTreeSelector();
	}

	showThinkingSelector(): void {
		this.#selectorController.showThinkingSelector();
	}

	showSessionSelector(source?: ForeignSessionSource): void {
		void this.#selectorController.showSessionSelector(source);
	}

	async handleResumeSession(sessionPath: string, options?: ResumeSessionOptions): Promise<void> {
		await this.#selectorController.handleResumeSession(sessionPath, options);
	}

	handleSessionDeleteCommand(): Promise<void> {
		return this.#selectorController.handleSessionDeleteCommand();
	}

	showOAuthSelector(mode: "login" | "logout", providerId?: string): Promise<void> {
		return this.#selectorController.showOAuthSelector(mode, providerId);
	}

	showSessionPinSelector(): Promise<void> {
		return this.#selectorController.showSessionPinSelector();
	}

	showResetUsageSelector(): Promise<void> {
		return this.#selectorController.showResetUsageSelector();
	}

	async showProviderSetup(): Promise<void> {
		const { runProviderSetupWizard } = await import("./setup");
		await runProviderSetupWizard(this);
	}

	showHookConfirm(title: string, message: string, dialogOptions?: InteractiveSelectorDialogOptions): Promise<boolean> {
		return this.#extensionUiController.showHookConfirm(title, message, dialogOptions);
	}

	handleCtrlC(): void {
		this.#inputController.handleCtrlC();
	}

	handleCtrlD(): void {
		this.#inputController.handleCtrlD();
	}

	handleCtrlZ(): void {
		this.#inputController.handleCtrlZ();
	}

	/** Ctrl+L: replay the display and re-query the terminal's appearance (a prompt theme change replays again). */
	resetDisplayAfterAppearanceRefresh(): void {
		const host = this.shell.host;
		if (!host) return;
		this.#appearanceRefreshDeadline = Date.now() + CTRL_L_APPEARANCE_RESPONSE_DEADLINE_MS;
		host.driver.refreshAppearance();
		host.replayHistory();
	}

	handleDequeue(): void {
		this.#inputController.handleDequeue();
	}

	restoreCompactionQueueToEditor(status?: string): void {
		this.#inputController.restoreCompactionQueueToEditor(status);
	}

	waitForSubmissionDispatches(): Promise<void> {
		return this.#inputController.waitForSubmissionDispatches();
	}

	handleImagePaste(): Promise<boolean> {
		return this.#inputController.handleImagePaste();
	}

	handleImagePathPaste(path: string): Promise<void> {
		return this.#inputController.handleImagePathPaste(path);
	}

	/** Queue slash-command input behind the active turn. */
	handleQueueCommand(
		message: string,
		detached?: Pick<SubmittedUserInput, "text" | "richText" | "images" | "imageLinks">,
	): Promise<void> {
		return this.#inputController.handleQueueCommand(message, detached);
	}

	handleBtwCommand(question: string, images?: ImageContent[], title?: string): Promise<boolean> {
		return this.#btwController.start(question, images, title);
	}

	handleTanCommand(work: string, images?: ImageContent[]): Promise<boolean> {
		return this.#tanCommandController.start(work, images);
	}

	hasActiveBtw(): boolean {
		return this.#btwController.hasActiveRequest();
	}

	handleBtwEscape(): boolean {
		return this.#btwController.handleEscape();
	}

	focusAsk(): boolean {
		return this.#extensionUiController.focusAsk();
	}

	cancelAsk(): boolean {
		return this.#extensionUiController.cancelAsk();
	}

	get isBtwFocused(): boolean {
		return this.#btwController.isFocused();
	}

	get tangentFocus(): string | undefined {
		return this.#tangents.focused();
	}

	submitTangentMessage(text: string, images?: ImageContent[], richText?: readonly RichTextPart[]): Promise<void> {
		return this.#tangents.submit(text, images, richText);
	}

	handleTangentEscape(): boolean {
		return this.#tangents.handleEscape();
	}

	dispatchTangent(work: string, start: number): TanDispatch {
		return this.#tangents.dispatch(work, start);
	}

	submitBtwFollowUp(question: string, images?: ImageContent[]): Promise<boolean> {
		return this.#btwController.submitFollowUp(question, images);
	}

	canBranchBtw(): boolean {
		return this.#btwController.canBranch();
	}

	/** Reserves plain `b` only after /btw has a completed branch action to handle. */
	handlesBtwBranchKey(): boolean {
		return this.#btwController.handlesBranchKey();
	}

	handleBtwBranchKey(): Promise<boolean> {
		return this.#btwController.handleBranch();
	}

	canCopyBtw(): boolean {
		return this.#btwController.canCopy();
	}

	isGuidedGoalInterviewActive(): boolean {
		return this.#guidedGoalInterviewActive && !this.goalModeEnabled && !this.goalModePaused;
	}

	isGuidedLoopInterviewActive(): boolean {
		return this.#guidedLoopInterviewActive;
	}

	handleBtwCopyKey(): Promise<boolean> {
		return this.#btwController.handleCopy();
	}

	canFollowUpBtw(): boolean {
		return this.#btwController.canFollowUp();
	}

	handleBtwFollowUpKey(): boolean {
		return this.#btwController.handleFollowUp();
	}

	handleBtwInjectKey(): boolean {
		return this.#btwController.handleInject();
	}

	async handleBtwBranch(
		question: string,
		assistantMessage: AssistantMessage,
		leafId: string,
		sessionId: string,
		images?: ImageContent[],
	): Promise<void> {
		try {
			const result = await this.session.branchFromBtw(question, assistantMessage, leafId, sessionId, images);
			if (result.cancelled) {
				this.showStatus("/btw branch cancelled", feedback.state);
				return;
			}
			await this.#disposeSideRequests();
			await this.renderInitialMessages({ clearTerminalHistory: true });
			this.updateEditorBorderColor();
			this.showStatus(
				result.sessionFile ? `Branched /btw to ${path.basename(result.sessionFile)}` : "Branched /btw",
			);
		} catch (error) {
			this.showError(`Cannot branch /btw: ${errorMessage(error)}`);
		}
	}

	handleOmfgCommand(complaint: string): Promise<void> {
		return this.#omfgController.start(complaint);
	}

	hasActiveOmfg(): boolean {
		return this.#omfgController.hasActiveRequest();
	}

	handleOmfgEscape(): boolean {
		return this.#omfgController.handleEscape();
	}

	handleCleanseCommand(args: string): Promise<void> {
		return this.#cleanseController.start(args);
	}

	hasActiveCleanse(): boolean {
		return this.#cleanseController.hasActiveRun();
	}

	handleCleanseEscape(): boolean {
		return this.#cleanseController.handleEscape();
	}

	showCommandReport(options: { title: string; head?: TspText; body: () => JSXNode }): void {
		this.#commandController.showCommandReport(options);
	}

	dismissCommandReport(): boolean {
		return this.#commandController.dismissCommandReport();
	}

	commandReportRows(): number | undefined {
		const below = this.shell.rowsBelow("report");
		if (below === undefined) return undefined;
		// Fullscreen keeps the screen for the transcript: every report opens as a page there.
		return this.#frame.screen() === "fullscreen" ? 0 : this.shell.size().rows - below;
	}

	refreshJobsReport(): void {
		this.#commandController.refreshJobsReport();
	}

	get jobsViewOpen(): boolean {
		return this.#jobsSheetHandle !== undefined || this.#commandController.jobsReportOpen;
	}

	cycleThinkingLevel(): void {
		this.#inputController.cycleThinkingLevel();
	}

	cycleRoleModel(direction?: "forward" | "backward"): Promise<void> {
		return this.#inputController.cycleRoleModel(direction);
	}

	toggleToolOutputExpansion(): void {
		this.#inputController.toggleToolOutputExpansion();
	}

	setToolsExpanded(expanded: boolean): void {
		this.#inputController.setToolsExpanded(expanded);
	}

	toggleThinkingBlockVisibility(): void {
		this.#inputController.toggleThinkingBlockVisibility();
	}

	setTodoLayout(layout: TodoHudLayout): void {
		this.#todoLayoutOverride = { sessionId: this.sessionManager.getSessionId(), layout };
		// Full and compact are requests to see the plan, so they reveal a dismissed HUD.
		if (layout !== "preview") {
			const owner = this.#todoPhasesOwner ?? this.viewSession;
			this.#cancelTodoAutoClearTimer();
			this.#todoHudHidden = false;
			const appendReveal = (): boolean => {
				const data = createTodoHudStateData(owner.sessionManager.getBranch(), this.todoPhases, "revealed");
				if (data) owner.sessionManager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, data);
				return data !== undefined;
			};
			let appended = true;
			try {
				appended = appendReveal();
			} catch (error) {
				logger.warn("Failed to persist TODO HUD reveal", { error });
			}
			if (!appended) {
				const isCurrent = this.#todoHudSnapshot(owner);
				void owner
					.settleInFlightMessagePersistence()
					.then(() => isCurrent() && appendReveal())
					.catch(error => logger.warn("Failed to persist TODO HUD reveal", { error }));
			}
		}
		this.#renderTodoList();
	}

	setTodos(todos: TodoItem[] | TodoPhase[]): void {
		this.todoPhases =
			todos.length > 0 && "tasks" in todos[0]
				? (todos as TodoPhase[])
				: [{ name: "Todos", tasks: todos as TodoItem[] }];
		this.#todoPhasesOwner = this.viewSession;
		this.#syncTodoHudState(this.viewSession);
		this.#renderTodoList();
	}

	async reloadTodos(source: AgentViewSession = this.session): Promise<void> {
		await this.#loadTodoList(source);
	}

	openExternalEditor(): void {
		void this.#inputController.openExternalEditor();
	}

	registerExtensionShortcuts(): void {
		this.#inputController.registerExtensionShortcuts();
	}

	initHooksAndCustomTools(): Promise<void> {
		return this.#extensionUiController.initHooksAndCustomTools();
	}

	getToolUIContext(): ExtensionUIContext | undefined {
		return this.#extensionUiController.getToolUIContext();
	}

	emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void> {
		return this.#extensionUiController.emitCustomToolSessionEvent(reason, previousSessionFile);
	}

	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void {
		this.#extensionUiController.setHookWidget(key, content, options);
	}

	setHookStatus(key: string, text: string | undefined): void {
		this.#extensionUiController.setHookStatus(key, text);
	}

	/**
	 * Send `/schedule`d prompts when due and keep their countdown on the status line; the
	 * returned function stops both.
	 */
	#runScheduledPrompts(): () => void {
		const scheduler = this.session.scheduledPrompts;
		let refresh: NodeJS.Timeout | undefined;
		const render = (): void => {
			clearTimeout(refresh);
			const now = Date.now();
			this.setHookStatus(SCHEDULED_PROMPTS_STATUS_KEY, formatScheduledStatus(scheduler.prompts, now));
			const delay = scheduledStatusRefreshMs(scheduler.prompts, now);
			if (delay === undefined) return;
			refresh = setTimeout(render, delay);
			refresh.unref?.();
		};
		const unsubscribe = scheduler.subscribe(render);
		render();
		scheduler.start();
		return () => {
			unsubscribe();
			clearTimeout(refresh);
			scheduler.stop();
		};
	}

	showHookSelector(
		title: string,
		options: ExtensionUISelectItem[],
		dialogOptions?: InteractiveSelectorDialogOptions,
		extra?: { slider?: HookSelectorSlider; kind?: DialogKind },
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookSelector(title, options, dialogOptions, extra);
	}

	hideHookSelector(): void {
		this.#extensionUiController.hideHookSelector();
	}

	showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		extra?: { kind?: DialogKind },
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookInput(title, placeholder, dialogOptions, extra);
	}

	invalidateSecretsAutocomplete(): void {
		this.#inputController.invalidateSecretsAutocomplete();
	}

	hideHookInput(): void {
		this.#extensionUiController.hideHookInput();
	}

	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		extra?: { promptStyle?: boolean; kind?: DialogKind },
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookEditor(title, prefill, dialogOptions, extra);
	}

	hideHookEditor(): void {
		this.#extensionUiController.hideHookEditor();
	}

	showHookNotify(message: string, type?: "info" | "warning" | "error"): void {
		this.#extensionUiController.showHookNotify(message, type);
	}

	showHookCustom<T>(factory: ExtensionCustomFactory<T>, options?: ExtensionCustomOptions): Promise<T> {
		return this.#extensionUiController.showHookCustom(factory, options);
	}

	showExtensionError(extensionPath: string, error: string): void {
		this.#extensionUiController.showExtensionError(extensionPath, error);
	}

	showToolError(toolName: string, error: string): void {
		this.#extensionUiController.showToolError(toolName, error);
	}
}
