# Harness guide

Vega runs inside a host: an application that owns conversations, a model, a
tool registry and storage. The kernel (`@vega/core`) knows nothing about the
host. It talks to it through one narrow contract, `HarnessPorts`, and offers
one narrow contract back, the portable tools. This guide shows how to run the
kernel on a new host.

The DSH adapter (`packages/dsh-vega/src/adapter`) is the reference
implementation; every section below points to its code.

## The shape of an adaptation

```text
                    ┌────────────────────────── @vega/core ──────────────────────────┐
 connectors ─emit─▶ │ UnifiedEventPipeline ─▶ VegaFirstRouter · TopicIndex            │
                    │ HandoffService · PortableToolbox · PreflightDoctor · VegaRuntime │
                    └───────────────▲──────────────────────────────▲───────────────────┘
                        HarnessPorts│ (JSON data only)             │schemas() / run()
                    ┌───────────────┴──────────────────────────────┴───────────────────┐
                    │ host adapter: storage · model · sessions · process · clock · log  │
                    └──────────────────────────────────────────────────────────────────┘
```

Three rules keep the kernel portable:

1. Arguments and return values that cross the boundary are plain JSON. No host
   class instance crosses it, so the same kernel runs in-process today and
   behind a remote bridge tomorrow.
2. Time-outs are numbers (`timeoutMs`), not signals.
3. The kernel never imports a host SDK. `packages/core` has no dependency at
   all; the hygiene gate fails the build when one appears.

## 1. Storage

```ts
interface StoragePort {
  table<T>(name: string): Promise<KvTable<T>>
  secret(): Uint8Array | Promise<Uint8Array>   // at least 16 bytes, generated on first use
}
interface KvTable<T> {
  get(key: string): Promise<T | undefined>
  put(key: string, value: T): Promise<void>
  delete(key: string): Promise<void>
  entries(): Promise<Array<[string, T]>>
  size(): Promise<number>
}
```

The kernel asks for these tables:

| Table | Written by | Content |
|---|---|---|
| `bindings` | `VegaRuntime`, tools, migration | `SessionBinding`: what each session owns or waits for |
| `event_ledger` | `UnifiedEventPipeline` | HMAC-keyed ledger of ingested events |
| `thread_routes` | `vega_forward` | Last session a thread was handed over to; the index reads it back for a day |
| `topic_profiles` | `TopicProfileStore` | Topic cards per session |
| `secrets` | host | The dedupe key |

Two tables belong to the host, not to the kernel: `tasks` (what the main
conversation delegated) and `meta` (markers, among them the migration marker
of section 8). A store written by an earlier version may also hold `artifacts`,
`watches`, `deliveries`, `checkpoints`, `insights` and `briefings`; the domain
schema keeps those table declarations for seamless upgrade compatibility while
leaving existing rows untouched. `storage.secret()`
feeds the HMAC keys; keep it in the host's secret store and mirror nothing
into a plain file. A host may validate table names before they are created; the
kernel uses lower-case `snake_case` names for that reason.

## 2. Model

```ts
interface LlmPort {
  complete(req: PortableLlmRequest): Promise<string>
  listModels(): Promise<PortableModelInfo[]>
}
```

`PortableLlmRequest` names a model by id (omit it for the host's primary
model), carries `system`, `messages`, `maxTokens`, `temperature`,
`reasoning: 'low' | 'medium' | 'high'`, `timeoutMs` and a `json` flag. The
topic cards of the index ask for `low` reasoning and a strict time-out on
every call; a model that does not answer in time falls back to the primary
model and then leaves the card as it was, never to a hang.

The fast model is chosen by the host. `TopicIndex` takes `fastModel` as
`model` or `provider:model`; the DSH adapter passes `auto`, a route the host
resolves to a lightweight model of the same provider. (`ModelTopicRouter`
remains in the kernel for a host that wants a model to route; the DSH host
does not use it: every event reaches the main session, see section 7.)

## 3. Sessions

```ts
interface SessionPort {
  list(options?: SessionListOptions): Promise<SessionDescriptor[]>
  readTurns(sessionId: string, options?: TurnReadOptions): Promise<SessionTurnRecord[]>
  deliver(sessionId: string, payload: DeliverPayload, options?: DeliverOptions): Promise<DeliverOutcome>
  createVisibleSession?(input: CreateVisibleSessionInput): Promise<CreatedVisibleSession>
  verifyOwnerTurn(execToken: string, sessionId: string): Promise<OwnerTurnProof | undefined>
}
```

- `list` returns what the owner sees as conversations: id, title, workspace,
  model, working directory, last activity. Leave out hidden, archived and
  subagent sessions; the index must never name a session the owner cannot
  open.
- `readTurns` is read-only history. It must never start a turn. Return turns
  oldest first, limited to the most recent `limit` turns, each with `role`,
  `text`, optional `at` and `toolCalls`.
- `deliver` hands one payload to a session. `payload.text` is the full text,
  `payload.summary` the one-line fold a host UI shows. `options.wake: false`
  injects without starting a turn. **Throw when the outcome is unknown** (a
  crash after the message was accepted): the kernel then marks the delivery
  `uncertain` and never sends it again automatically. Returning `failed`
  instead would tell the kernel that a retry is safe.
- `createVisibleSession` is optional and enables `vega_handoff`. The new
  session must appear in the host's session tree; declare it with
  `capabilities.visibleSessionHandoff: true`.
- `verifyOwnerTurn` is the authorization boundary. It returns a proof only
  when `execToken` was issued for the owner's current turn in `sessionId`.

### Owner turns

A tool call is "in the owner's turn" when the host can show that the call runs
because the owner submitted a message in that session, and that the turn has
not ended. The DSH adapter issues a token when a portable tool starts
(`issueOwnerToken(agent, exec)`), registers the running call under the session
id, and answers `verifyOwnerTurn` from that registry and the session's event
log: the last `turn/start` must be followed by a `user/message` whose source is
the owner, with no principal attached. Background wake-ups and subagents never
get a token, so `vega_waiting`, `vega_forward` and `vega_handoff` answer
`OWNER_TURN_REQUIRED` for them.

A host that cannot prove the owner's turn can still run the read-only tools
(`vega_status`, `vega_topics`, `vega_waiting` with `list`); leave
`verifyOwnerTurn` resolving to `undefined`.

Binding a session to what it sends (`HarnessAdapter.ownerTurn`, section 10)
uses the same search and one more case: in a task session, the turn Vega
opened counts as the owner's. When the owner's own message makes the Vega
conversation open a task (`vega_task`) or continue one (`vega_tasks`), the
host checks that message the way this section describes and starts the
instruction with `DELEGATION_LINE`. The proof then accepts that line at the
very start of the first Vega message of the turn, in a session the `tasks`
table names. A frame of the kernel never carries the line, and any message
that enters the turn later ends the proof; a turn a reply woke in the task
session binds nothing, as in any session.

## 4. Process, clock, log

`process.run` and `process.spawn` execute a connector's CLI with
`shell: false`; a message body never travels through argv. `now()` returns Unix
epoch milliseconds and is injected so that tests control time. `log()` takes a
level, a message and an optional extra object. Never log event bodies or
credentials.

## 5. Capabilities

```ts
interface HarnessCapabilities {
  backgroundWake: boolean       // deliver can start a turn in a busy or idle session
  visibleSessionHandoff: boolean // createVisibleSession exists
  turnTailCards: boolean         // the host renders a card at the end of a turn
}
```

Declare only what the host really does. `HandoffService` refuses with
`HANDOFF_UNSUPPORTED` when `visibleSessionHandoff` is `false`.

## 6. Register the portable tools

The kernel owns the tool definitions in a host-independent form; the host only
wraps them.

```ts
const names = bindPortableTools(toolbox, adapter, tool => registry.add(tool))
```

`PortableToolbox.schemas()` returns `name`, `description` and a flat JSON
Schema for each tool: `vega_status`, `vega_topics`, `vega_waiting`,
`vega_forward` and `vega_handoff`. `toParameterSpec`
projects the schema onto the host's parameter types. Every call must return
`{ ok, code?, message, data }`, and every call gets a token for the owner's
turn (`toolbox.run(name, args, { sessionId, execToken })`).

Tool errors are stable: `OWNER_TURN_REQUIRED`, `TURN_CHANGED`,
`HANDOFF_UNSUPPORTED`, `SESSION_NOT_FOUND`, `INVALID_INPUT`, `UNSAFE_ACTION`,
`DELIVERY_FAILED`, each with an English hint in `ERROR_HINTS`.

## 7. Compose the stack

```ts
const { ports, issueOwnerToken, releaseOwnerToken } = createHarnessAdapter({ ctx, services, host, anchorSession })
const stack = await createUnifiedStack({
  ports,
  mainSession: () => dotSession(),       // the standing conversation; receives every event
  fastModel: 'auto',
  partitionOf: id => partitions.get(id),
  connector: id => catalog.get(id),
  status: () => runtime.status(),
})
// runtime.ingest = (_connector, event) => stack.pipeline.ingest(event)
// registry += bindPortableTools(stack.toolbox, adapter, add)
await stack.stop()                       // flushes queued events, releases timers
```

`createUnifiedStack` builds the profile store, the topic index, the
`VegaFirstRouter` (every batch goes to the main session; the frame names the
sessions the index found and the main session hands matters over with
`vega_forward`), the pipeline, the handoff service and the toolbox over one
set of ports.
Connecting it to live events is the host's step: hand `pipeline.ingest` to
`VegaRuntime` (section 10) and register the portable tools. The DSH host runs
only this stack (`packages/dsh-vega/src/plugin.ts`): its earlier inbound path
and its earlier tools of the same names are gone, and `LEGACY_CORE_ISLAND` in
`packages/core/test/repo-hygiene.test.ts` is empty.

The DSH package `dsh-vega` is the reference for the wrapper of another host:
`.` is the entry the loader reads (`name`, `inject`, `Config`, `apply`),
`./ports` exports `createHostPorts` (storage, model, sessions, process, clock
and log over the services of the host), `./observer` turns tool receipts into
`ObservedToolExecution`, and `./contract` holds what the host owns on top of
the kernel (the rows and tables of the `vega` storage domain, a slim
`HostPorts`, the status rows of the listeners, the activity snapshot, task
input). The kernel frame is delivered verbatim: there is no host-side
renderer of a delivery any more.

## 8. Migrate an existing store

A host that ran an earlier version keeps its legacy tables. On the start that
switches to the unified pipeline, import the open waits once:

```ts
await migrateLegacyStore({ artifacts, watches, meta, bindings }, Date.now(), { force: true })
```

Only rows that are still open and not expired move, as `SessionBinding` rows.
The legacy rows stay untouched, so an older version still reads them. A marker
(`unified-bindings-migrated:v2`) makes the import idempotent, and a damaged
row is skipped and counted, never thrown: a migration must not keep the plugin
from starting. The DSH host runs the migration at every start without `force`:
the first start imports what is open (and writes the marker on a fresh store),
and later starts return immediately once the marker exists. A host that wants
to pick up rows an earlier build registered after a previous import passes
`force: true` explicitly.

**Rolling back.** A host that goes back to a version without the kernel tables
opens the migrated store without complaint (verified on the DSH host), but it
rewrites the store with its own tables only: `bindings`, `event_ledger`,
`thread_routes` and `topic_profiles` disappear, while the marker in `meta`
stays. The legacy tables are never touched, so the earlier version keeps
working. After a later upgrade the marker suppresses the import, and the
bindings imported before the rollback are not rebuilt unless a start
explicitly passes `force: true`.

## 9. Preflight panel

`PreflightDoctor` runs every connector's `preflight`, keeps a fingerprint of
each failure so the main session is reminded once per distinct problem, and
answers `connectorHealth` for a settings panel. `VegaRuntime.list()` returns
the `ConnectorView` rows (enabled, status, message, partition) the panel
shows; `setEnabled(id, enabled)` and `recheck(id)` are the two actions behind
its buttons.

The DSH host puts the switch on the card itself. Its catalog marks every
connector that is not in the host's `fixed` list as `switchable`
(`ConnectorCard`), so a connector the host registers later gets a card and a
switch without a line of panel code; only a connector whose account is bound
elsewhere (DingTalk, in the connection panel) has none. A switch made there is
stored under `connector-enabled:v1`, outlives a restart and wins over the
seed a host passes to `register(connector, { enabled })`. While a channel is
off nothing is probed and no local credential is read: the catalog binds the
account of a CLI when the owner switches the channel on or rechecks it.

## 10. Connectors

```ts
interface EventConnector {
  readonly id: string
  readonly displayName: { en: string; zh: string }
  partition?(): string
  preflight(ctx: ConnectorEnv): Promise<PreflightReport>
  start(ctx: ConnectorRuntimeContext): Promise<void>
  stop(): Promise<void>
  loadThreadContext?(events: readonly VegaEvent[], ctx: ConnectorEnv): Promise<ThreadContextItem[]>
  observeOutbound?(call: ObservedToolExecution, ctx: ConnectorEnv): Promise<SessionBindingInput[]>
  bindingsChanged?(bindings: readonly SessionBinding[]): Promise<void> | void
}
```

The contract is `packages/core/src/contracts/eventConnector.ts`. The source
layer of a channel, how one stream is parsed, planned and confirmed, stays
with the connectors in `packages/connectors/src/shared/sourceContracts.ts`;
the kernel imports nothing from it. `@vega/connectors` ships `dingtalk`,
`gitlab`, `multica` and `jsonl` over it.

- **Direct routing only.** Every event emitted into the kernel carries
  `attention: 'direct'` and enters model-driven session routing. The DingTalk
  connector subscribes to direct chats, @-mentions and per-group streams for
  explicitly whitelisted groups (`listen.groups`, via
  `user_im_message_receive_group --group <cid>`, requiring no all-groups
  permission). Regular messages of a whitelisted group carry
  `coordinates.listed: true`; unlisted groups are never subscribed for regular
  messages. Checkpoint recovery uses the same scope. `listen.ignoreSenders`
  names direct-chat senders (display name or open id, exact match after
  normalization, up to 50) whose messages the connector drops in its `emit`
  before the ledger: the ack is `ignored`, nothing is stored or indexed.
- **`VegaRuntime` owns the running connectors**: `register`, `start`, `stop`,
  `setEnabled`, `recheck`, `list`, and `connector(id)` for the one a host
  hands to `createUnifiedStack`. A connector pushes its events through
  `ctx.emit` of its runtime context and gets an `EventAck`: `processed`,
  `duplicate`, `ignored`, `uncertain` or `failed`.
- **`observeOutbound(call)` turns a tool receipt into bindings.** The host
  fans every receipt out with `VegaRuntime.observeToolExecution(call)` and
  sets `ownerTurn` itself, from the proof of the owner's turn. A connector
  binds a session only for a send made in the turn of the owner: a turn that
  an event started, or a subagent, never binds one. The turn Vega opened in
  a task session counts when the owner's own instruction made Vega open or
  continue the task (see "Owner turns").
- **`bindingsChanged(bindings)`** is called once the bindings a connector
  returned are stored, so a connector that follows what a session dispatched
  reads them now and not at its next poll.
- **A hand-over closes the waits.** When the main session hands an event
  over with `vega_forward`, the hand-over closes the waits the target had on
  the thread and on the sender (`settleReplies` in
  `packages/core/src/bindings.ts`) and records the thread route; the index
  reads the route back for a day and names the session for the next event of
  that thread.
- **`hooks.settled(events, outcome)`** tells the host how every direct batch
  ended: `main` went to the main session (every batch, unless it was held),
  `work` reached a working session (only when a host routes with another
  `EventRouter`), `held` was kept back from every model because its text
  tried to steer the assistant. A batch
  whose outcome is unknown is not reported.
- **Several streams of one kind** are told apart by `id`
  (`JsonlConnectorOptions.id`); `partition()` keeps the cursors and bindings
  of two accounts apart.

## Checklist

1. Test the kernel over in-memory ports first (`fakePorts()` in
   `packages/core/test/support/helpers.ts`), then over the real host services.
2. Table names pass the host's storage validation at start-up.
3. `storage.secret()` is stable across restarts; otherwise every event looks
   new after a restart and is delivered twice.
4. `sessions.list()` hides what the owner cannot open.
5. `deliver` throws on an unknown outcome and only then.
6. `verifyOwnerTurn` answers `undefined` for background turns, subagents and
   remote principals. Test it with a forged token.
7. The model port honours `timeoutMs`.
8. Comments, prompts and tool descriptions of the sources stay English
   (`packages/core/src`, `packages/connectors/src` and
   `packages/dsh-vega/src`), and no channel word enters `packages/core`:
   `packages/core/test/repo-hygiene.test.ts` checks both.
9. Run the isolated drill before anything touches a real account. On the DSH
   host it is one command, `node packages/dsh-vega/scripts/isolated-drill.mjs`
   (the package has to be built): a fresh home, a fake CLI and a fake model,
   fictional data only. It proves the closed loop, connector event →
   pipeline → `[VEGA INBOUND]` with the origin coordinates in the Vega
   conversation, whose candidate block names the session that sent the
   message the reply quotes, then `vega_forward` to that session, and reads
   the result back from the ledger, the bindings and the events of both
   sessions. Copy its
   shape for another host. Two rules bound what such a drill can show: only
   a send in the turn of the owner binds a session, so the drill has to ask
   as the owner; and an ordinary group message enters Vega only when its group
   is whitelisted, so the reply has to be a direct chat, an @-mention, or a
   message of a whitelisted group.
