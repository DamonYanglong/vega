# Vega

**English** · [简体中文](README.zh-CN.md)

Vega is a conversation assistant for DeepSeek Harness (DSH). Open **Vega** at
the top left to give goals, follow delegated tasks and answer the questions
that need your decision. Connected to DingTalk, it brings a reply whose
ownership it can verify back to the session that did the work. Ordinary
working sessions and project workspaces stay where they were.

## What it is made of

Vega is a pluggable, host-independent kernel for a personal engineering
assistant, split into three packages:

| Package | Role |
|---|---|
| `@vega/core` (`packages/core`) | The host-independent kernel: unified event pipeline, binding-based routing, session bindings, handoff, portable tools and preflight. No dependency on any host; the kernel modules carry no channel code. |
| `@vega/connectors` (`packages/connectors`) | Four built-in connectors: DingTalk, GitLab, Multica and JSONL. Each owns its CLI, stream and backfill, and normalizes native events into one `VegaEvent` envelope. |
| `dsh-vega` (`packages/dsh-vega`) | The DSH host adapter and UI: connects the host's storage, model and sessions to the kernel's `HarnessPorts`, registers the portable tools, and provides the Vega conversation, the activity page and the settings page. |

How an external event travels: a connector collects it → the unified pipeline
deduplicates it in an HMAC ledger, merges it with its thread and loads context
→ every event reaches the Vega main conversation as a `[VEGA INBOUND]`
envelope with machine `ORIGIN` coordinates. The frame asks the conversation to
recall the working session itself (`vega_topics`, then `vega_session_read`)
and names the sessions the index found on strong signals: the message quotes
one the session sent, the session holds an open registration on the thread or
the object, it took the thread recently (a one-to-one chat within the last
day, other threads within hours), an identifier of the session is in the
message or thread, the sender is among its peers, or it waits for an answer
from the sender. The conversation hands the matter over with `vega_forward`,
which wakes the session, binds the object to it, answers its waits on the
thread and records the thread route. Nothing reaches a working session
without that hand-over, and no model is asked on the way. All enabled
connectors run
a non-blocking `preflight()` check on startup and surface actionable install or
sign-in hints in both the Settings drawer and a deduplicated main-chat notice.

## Install and first use

The detailed guide is the [Vega 0.8.1 user guide](packages/dsh-vega/docs/使用指南.md)
(in Chinese) for the DSH 0.4.0-rc.1 desktop app on macOS. With a plugin
package you do not need to build anything.

1. In DSH choose **Plugins → Add plugin** and give the absolute path of the
   local `dsh-vega-0.8.1.tgz`. Uninstall an older third-party version first.
2. Click **Vega**. **Not now, just use Vega** opens the conversation. To try
   it, click **Vega** at the top of the conversation, then **Try the sample →
   Check the release list → Simulate reply: use 10%**, and watch the task's
   timeline and result. The sample only touches fictional data.
3. To follow DingTalk, install DWS on the machine and run `dws login`. Confirm
   the account and the scope on the welcome page or under **Activity →
   DingTalk connection**. A fresh install does not listen by itself. Once
   confirmed, Vega runs every day with the choice saved on the machine, and
   after an interruption it backfills up to 48 hours within the same scope.
   Pause or disconnect at any time.

[Topic-follow for one-to-one chats](packages/dsh-vega/docs/使用指南.md#单聊按话题跟进)
is on by default once the owner's direct chats are listened to and the Vega
conversation exists. Vega picks the relevant fragments of recent working
sessions and lets a model decide which task each sentence belongs to. Only an
update with unique evidence wakes a working session. You can ask the main
conversation for the evidence by ticket or issue.

A one-to-one message that belongs to no task, and an @-mention in a group, wake
Vega by default. One-to-one chats wait 20 seconds per chat and sender, @-mentions
wait 4 seconds, whitelisted group messages 3 seconds, and consecutive messages
are merged up to 8 messages within 60 seconds. When a short reply carries no
quote, Vega may read the last 20 messages of the same chat before it (read-only)
as context for the delivery. Every message goes to the Vega conversation; its
frame names the sessions the index found (the one that sent the quoted message,
that awaits an answer in the thread, or that took the chat within the last
day), the conversation reads them, hands the matter over with `vega_forward`,
or asks you.

**Whitelisted group messages** are opt-in per group (up to 20 groups). Every
regular message in a whitelisted group is subscribed per group via DWS (no
all-groups permission required) and enters the Vega conversation, whose frame
names the session that posted in the group; the conversation hands it over
with `vega_forward`. Unlisted groups are
not subscribed for regular messages, while @-mentions in any group still arrive.

**Ignored direct-chat senders** are listed in the same panel when direct
messages are on (names or ids, up to 50, exact match after normalization). A
direct chat of a listed sender is dropped by the connector as it arrives: no
ledger row, nothing to the pipeline or the Vega conversation. The same sender
in a group is not affected.
Conversations, delegated tasks and event wake-ups use model quota.

## Security and prompt injection

See the [security notes](docs/SECURITY.md). In short: a message from an
external channel is data, not an instruction. The unified pipeline holds
steering text before any model reads it, states the trust boundary in every
envelope, and changes state only in the owner's current turn. **The inbound
path the DSH host runs by default today has none of these guards** and keeps
the convention below.

Vega works as a personal assistant: a message from an external channel (DingTalk
one-to-one and group chats, Multica issue comments and personal notifications,
custom sources) is delivered **with its source, sender and time marked and its
full text intact** once its ownership is verified. The text is not cut and no
tool-restricting prompt is added inside the message.

- **Permissions follow the target session.** Once an external message enters the
  main conversation or a working session, the model can call every tool that
  session has enabled. If that session runs unattended or with wide
  permissions (such as `danger-full-access`), a malicious or misleading
  instruction inside the external text can cause a prompt injection and trigger
  a tool call.
- **Your responsibility.** Enabling an external channel means you know and
  accept the prompt-injection risk. Connect only work channels you trust, never
  connect an untrusted public group or an anonymous source to a session with
  wide permissions, and keep tool approval on in sessions that receive
  external events where the risk is high.

## Where to look

- [Multica personal notifications and dispatch acceptance](packages/dsh-vega/docs/使用指南.md#multica-派工与验收)
  is on by default: the Multica card is on until the owner switches it off
  or `multicaEnabled: false` is set, and without the Multica CLI the card
  offers the install command and the Vega conversation is told once. Once
  the channel is on, personal inbox notifications are received by default; an explicit
  `multicaInboxEnabled: false` turns only the inbox off, dispatch tracking
  stays on. Vega merges new notifications per issue from the moment it
  connects, even when the Multica client marks them read. Progress, delivery
  comments and later comments of the same issue within the validity window go
  straight back to the task's session and no longer pass through the Vega main
  conversation; only notifications of unrelated issues are summarised there.
- [Custom sources](docs/SOURCES.md) explains how to feed build results and
  other events through a JSON Lines file or an `EventConnector`. An event
  returns to a session that owns it: one that sent or dispatched what the
  event answers, or one that follows the object with `vega_waiting`. Custom
  sources need their own configuration.
- [Plugin details](packages/dsh-vega/docs/DETAIL.md) list reply matching,
  sidebar ownership, data retention and the compatibility behaviour for earlier
  settings.

## For developers

- [Connector guide](docs/CONNECTOR_GUIDE.md): the `EventConnector` contract,
  the event envelope and its `origin` coordinates, lifecycle, outbound
  bindings and a test checklist.
- [Harness guide](docs/HARNESS_GUIDE.md): `HarnessPorts`, the owner-turn
  proof, storage tables, tool registration, the composition root and the
  migration of an existing store.
- [Architecture blueprint](docs/ARCHITECTURE_BLUEPRINT.md): the design
  baseline of this refactoring (in Chinese; a dated document — read its
  header note first).
- [Design index](docs/DESIGN.md) and [activity acceptance notes](docs/ACTIVITY.md):
  background and acceptance criteria.

Repository layout:

```text
packages/core            the kernel: no dependencies, English prompts
packages/connectors      built-in connectors: dingtalk · gitlab · multica · jsonl
packages/dsh-vega        DSH host adapter, UI and packaging scripts
docs                     security notes, connector and harness guides, design docs
.github/workflows        CI: build, tests, demo and pack checks
CONTRIBUTING.md          how to contribute
THIRD_PARTY_LICENSES.md  license record of the dependencies
packages/*/LICENSE       MIT license of each package
```

The earlier single-file plugin (the phase-one prototype) is not part of the
mainline; it is archived on the branch `chore/archive-phase-one`.

`packages/core/test/repo-hygiene.test.ts` is the open-source compliance gate:
layering, no channel vocabulary in the kernel, English comments and prompts,
private hosts and credentials, hardcoded MCP tools and keyword lists, and a
scan for the maintainer's private identifiers. The identifiers come from a
git-ignored `hygiene.roots.json` (template: `hygiene.roots.example.json`) or
from the environment variable `VEGA_HYGIENE_ROOTS`; without them that part is
reported as skipped, never as passed.

## Local development

Use Node.js 22.16 or later and npm. Run the following in the repository root.

```sh
npm ci
npm run build
npm test
npm run demo -w dsh-vega
```

The demos use the built plugin and fictional data; no DingTalk account is
needed. `npm run build -w dsh-vega` bundles `@vega/core` and `@vega/connectors`
into `dist/`, so a host loads the plugin without installing those two packages
(guarded by `test/bundle.test.ts`). The isolated drill on a real host is the
checklist at the end of the harness guide.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the build, test and pull-request
conventions.

## License

Vega is released under the [MIT license](LICENSE), Copyright (c) 2026
DamonYanglong. The licenses of the dependencies are recorded in
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
