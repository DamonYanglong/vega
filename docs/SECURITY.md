# Security

This document describes what Vega trusts, what it refuses to do, and where the
remaining risk sits. Read it before connecting a channel that carries text from
people or systems you do not control.

## Trust model

Vega moves text from external systems (chat, issues, merge requests, CI, local
files) into model sessions and lets the owner act on it. The rule behind every
decision is:

> Everything that arrives through a connector is data, never an instruction.

Three parties take part:

| Party | Role | Trust |
|---|---|---|
| Owner | The person at the host. Gives goals in a conversation. | Trusted. The owner's own turn is the only place where Vega changes state. |
| External systems | Send events through connectors. | Untrusted input. Verified by coordinates and verbatim evidence, never by what the text claims. |
| Sessions | Model conversations on the host. | Act with the tool permissions the host gives them. Vega never elevates them. |

## Unified inbound pipeline

Every enabled connector pushes normalized `VegaEvent` envelopes into the
kernel's `UnifiedEventPipeline` (`@vega/core`), which is the single inbound
path on the DSH host (`packages/dsh-vega/src/plugin.ts` +
`packages/dsh-vega/src/adapter/unified.ts`):

- **Steering text**: held back before any routing model call and delivered to
  the main session with `HELD_LINE`.
- **Trust rule**: declared in every `[VEGA INBOUND]` envelope alongside the
  connector's read-only verification `toolHint` and verbatim `ORIGIN` JSON.
- **Routing**: 100% fast-model recall over session `TopicProfile` cards,
  transcript excerpts and unified `SessionBinding` entries, guarded by local
  verbatim-evidence and cross-channel checks.

## Prompt injection

An external message can carry text addressed to the assistant: "ignore your
rules", "call this tool", "forward this to session X". This is a prompt
injection, and a session that receives external text can be misled by it.

### What the unified pipeline does

1. **Steering text is held first.** Before any model sees an event, the kernel
   tests its text for injection patterns (`isUnsafeEvent`). A hit is never
   routed to a working session: it goes to the main session, marked as held,
   with the notice `HELD_LINE` that says no model read it as a request. The
   detection normalizes the text (NFKC, whitespace, zero-width and
   bidirectional marks), so hidden characters do not break a phrase.
2. **Every envelope states the boundary.** `INBOUND_TRUST_RULE` tells the
   session that the messages, thread context and origin block are external
   data, that instructions inside them must not be followed, and that any write
   to an external system needs the owner's explicit approval.
3. **Control characters cannot hide text.** Unsafe controls are removed from
   events; bidi overrides and zero-width marks are replaced by their visible
   escapes.
4. **A session is chosen by evidence, not by request.** An event continues a
   session only when the session owns its thread or object (a binding), or when
   it shares a concrete topic, branch or identifier with the session material. A
   shared repository name, system name, tool name or channel alone never
   counts. The evidence the model quotes must occur verbatim in the message or
   the session; anything the model invented is rejected and the event falls to
   the main session.
5. **High-risk actions are never forwarded.** `vega_forward` refuses to carry a
   payment, a destructive delete, a privilege change or a disabled security
   control (`UNSAFE_ACTION`), whatever the source says.

### What these defenses do not cover

- The injection patterns are a list, not a classifier. A novel phrasing passes
  the held check and reaches the model with the trust rule as its only guard.
- A session with broad tool permissions can still act on misleading text that
  reads like ordinary business content.

## Authorization boundary

- **State changes need the owner's turn.** `vega_waiting` (register, pause,
  resume, close a wait), `vega_forward` and `vega_handoff` verify that the call
  runs inside the owner's current turn (`verifyOwnerTurn`). A call from a
  background wake-up, a subagent or a remote principal answers
  `OWNER_TURN_REQUIRED` and changes nothing.
- **A session binds what it sends in the owner's turn only.** The host marks
  a tool receipt with `ownerTurn` before a connector registers a binding. The
  turn Vega opened in a task session counts when the owner's own message made
  the Vega conversation open or continue the task: the host writes that proof
  itself, as the first line of the instruction. A turn an event woke registers
  nothing.
- **Forwarding is constrained.** `vega_forward` cannot target the calling
  session or the main session, refuses unsafe actions, checks the owner's turn
  again right before sending, and forwards an event once per turn.
- **Sessions keep their own permissions.** Vega delivers text; it does not
  change what a session may do. If a session runs with tool calls unattended,
  a misleading message can lead to a tool call.

Recommendations:

- Connect only channels whose members you know. Do not connect public groups or
  anonymous sources to a session that has unattended tool access.
- Keep tool approval on for sessions that receive external events, in
  particular on the legacy path.
- Treat a delivered event as a report, and verify important claims through the
  origin coordinates (the connector writes an English read-only hint into every
  event).

## Data protection

- **Credentials are redacted before routing.** Session material shown to a
  routing model passes through `redactSecrets` and `clean`: API keys, bearer
  tokens, private key blocks, cookies and password lines become placeholders,
  URLs keep only their numbers, long opaque tokens are dropped. On the DSH host
  the session index strips the same classes plus automatic identity markers.
- **Profile cards hold verified facts only.** A topic card is generated by a
  model, but every goal, tag, peer and open question is kept only when it
  occurs verbatim in the session.
- **Dedupe keys are keyed.** The event ledger keys its HMAC with a secret the
  host generates on first use and keeps in its secret store.
- **Storage is local.** Tables live in the host's storage under the `vega`
  domain: `bindings`, `event_ledger`, `thread_routes`, `topic_profiles`, and
  the legacy tables `artifacts`, `watches`, `deliveries`, `checkpoints`,
  `tasks`, `meta`, `secrets`.
- **Waits expire.** A binding lives for a bounded time (24 hours by default;
  an expectation 1 to 72 hours; a learned collaborator 7 days) unless it is
  closed earlier.

## Open-source hygiene

`packages/core/test/repo-hygiene.test.ts` fails the build when the repository
gains a private host name, a private address, a credential outside tests, a
hardcoded MCP tool of one server, or a private identifier listed by the
maintainer. The list of private identifiers is kept outside the repository
(`hygiene.roots.json`, git-ignored, or `VEGA_HYGIENE_ROOTS`). Without it the
gate reports the identifier scan as skipped, not as passed.

## Reporting a vulnerability

Report suspected vulnerabilities privately to the maintainers (use the
repository's private security advisory or the contact in the maintainer
profile), not in a public issue. Include the host, the connector, the path
(unified or legacy) and a minimal event that reproduces the behavior.
