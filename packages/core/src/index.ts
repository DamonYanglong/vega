/**
 * Public entry of `@vega/core`: the contracts in `contracts/` (event
 * envelope, connector, preflight, harness ports, bindings, storage tables),
 * the runtime, the unified pipeline with its router, the portable tools,
 * and the pure functions connectors and hosts reuse (keyed digests, time
 * formatting).
 */
export type { KvTable } from './contracts/kv.js'
export { MIN_SECRET_BYTES } from './contracts/keys.js'
export { formatBeijing, formatWallTime, parseInstant } from './contracts/time.js'
export type * from './contracts/vegaEvent.js'
export { defineVegaEvent, isVegaEvent, SUMMARY_MAX_LENGTH } from './contracts/vegaEvent.js'
export type * from './contracts/preflightReport.js'
export { ERROR_CODE_BY_STATUS, PreflightError, defineReport, errorCodeOf, isReady, reportFromError } from './contracts/preflightReport.js'
export type {
  HarnessPorts, StoragePort, LlmPort, PortableLlmMessage, PortableLlmRequest, PortableModelInfo, SessionPort, SessionDescriptor, SessionToolCall,
  SessionTurnRecord, SessionListOptions, TurnReadOptions, DeliverPayload, DeliverPayloadKind, DeliveryMode, CreateVisibleSessionInput, CreatedVisibleSession,
  OwnerTurnProof, EventTurnProof, ProcessPort, HarnessCapabilities, LogLevel, DeliverOptions, DeliverOutcome, RunOptions, RunResult, SpawnHandle, SpawnSink,
} from './contracts/harnessPorts.js'
export type * from './contracts/eventConnector.js'
export type { ConnectorBindingAccess, ConnectorBindingFilter, ConnectorBindingPatch, ConnectorCursor, ConnectorEnv, ConnectorRuntimeContext, ObservedToolExecution } from './contracts/eventConnector.js'
export type * from './contracts/sessionBinding.js'
export { BINDING_SUMMARY_MAX, DEFAULT_BINDING_TTL_MS } from './contracts/sessionBinding.js'
export { stripUnsafeControls, escapeControls, oneLine, truncate, redactSecrets, escapeStructured } from './contracts/text.js'
export {
  BINDING_ID_PREFIX, bindingKey, isBindingActive, registerBinding, listBindings, transferBindings, sweepBindings, setBindingState, settleReplies, bindingEvidence, bindingSummary,
} from './bindings.js'
export type { RegisterResult, BindingFilter, BindingEvidence } from './bindings.js'
export { PreflightDoctor, connectorHealth, fingerprintOf, PREFLIGHT_NOTIFIED_KEY, DEFAULT_PREFLIGHT_TIMEOUT_MS } from './preflight/doctor.js'
export type { DoctorDeps, PreflightCheck, CheckedConnector, ReconcileOptions, ReconcileResult } from './preflight/doctor.js'
export { composePreflightAlert } from './preflight/alert.js'
export type { PreflightAlert, PreflightAlertItem } from './preflight/alert.js'
export { VegaRuntime } from './runtime.js'
export type { VegaRuntimeOptions, ConnectorView } from './runtime.js'
export type { EventRouter, PipelineHooks, RouteRequest, RouteVerdict, RoutingDecision } from './contracts/pipeline.js'
export type { InboundInput, InboundTarget } from './pipeline/envelope.js'
export { EventLedger } from './pipeline/ledger.js'
export { UnifiedEventPipeline } from './pipeline/unified.js'
export type { UnifiedPipelineOptions } from './pipeline/unified.js'
export { buildDocFreq, equiv, isCommonTerm, isUnsafeText, isUnsafeText as isSteeringText, overlap, strongAnchor, terms } from './routing/terms.js'
export { TopicProfileStore, PROFILE_SYSTEM, ProfileScheduler, buildTopicProfile, parseProfileDraft, verifyProfile } from './routing/profile.js'
export type { BuildProfileInput, BuildProfileOptions, TopicProfile, TopicProfileDraft } from './routing/profile.js'
export { FULL_LIMIT, PREFILTER, activeThreadFor, boundToEvent, knownPeer, namedIn, prefilterCandidates, recallCandidates, saidOf, threadWindowFor } from './routing/candidates.js'
export type { TopicCandidate, PrefilterInput, RecallCandidate } from './routing/candidates.js'
export { DEFAULT_ROUTER_TIMEOUT_MS, ModelTopicRouter, ROUTER_SYSTEM, parseDecisions } from './routing/router.js'
export { BindingRouter } from './routing/bindingRouter.js'
export type { BindingRouterOptions } from './routing/bindingRouter.js'
export type { ModelTopicRouterOptions } from './routing/router.js'
export { identifiersOf, mcpIdentifiers, anchorsOfTurns } from './routing/anchors.js'
export { TopicIndex } from './routing/topicIndex.js'
export { BINDINGS_TABLE, DEFAULT_ACTIVE_WINDOW_MS, THREAD_WINDOW_MS } from './routing/topicIndex.js'
export type { TopicCard, TopicIndexOptions } from './routing/topicIndex.js'
export { isUnsafeAction, isUnsafeEvent, UNSAFE_TEXT } from './security/unsafe.js'
export { VegaError, ERROR_HINTS } from './contracts/errors.js'
export type { VegaErrorCode } from './contracts/errors.js'
export { HandoffService, composeHandoffEnvelope, HANDOFF_TITLE_MAX, HANDOFF_BRIEF_MAX, LANGUAGE_RULE } from './handoff/service.js'
export type { HandoffRequest, HandoffResult, HandoffEnvelopeInput, HandoffServiceOptions } from './handoff/service.js'
export { PortableToolbox, composeForwardEnvelope } from './tools/toolbox.js'
export type { ToolContext, ToolResult, ToolboxDeps } from './tools/shared.js'
export type { Args as ToolArgs, PortableTool } from './tools/shared.js'
export { EVENT_LEDGER_TABLE, THREAD_ROUTES_TABLE, TOPIC_PROFILES_TABLE, threadRouteKey } from './contracts/pipeline.js'
export type { PipelineHooks as UnifiedPipelineHooks, ThreadRoute, Delivery, DeliveryState } from './contracts/pipeline.js'
export { digestOf } from './contracts/keys.js'
export { LANGUAGE_RULE as KERNEL_LANGUAGE_RULE } from './contracts/text.js'
export { composeInboundEnvelope, HELD_LINE, INBOUND_TRUST_RULE, INBOUND_TRUST_RULE_MAIN, isHeld, RECALL_LINE } from './pipeline/envelope.js'
