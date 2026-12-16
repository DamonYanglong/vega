# DingRelay

Route DingTalk messages and their conversation context to the right agent session.

[中文](README.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)

Read the [project plan](docs/PLAN.md), [technical design](docs/DESIGN.md) and [acceptance tests](docs/ACCEPTANCE.md) in Chinese.

**Status** — Feasibility testing is in progress. No installable release is available yet. The first target is the ZCode desktop app on macOS.

[Tests on ZCode 4.2.1](docs/ZCODE-VERIFICATION.md) confirmed that an extension can append messages to a specific session, including one created manually. After a restart, the extension can load the target in the background before sending. The tests used synthetic text and a local service with a fixed response. End-to-end delivery from DingTalk to a live model still needs testing.

## Why conversation identity matters

Two project groups are discussing release dates. Someone mentions you in one of them and asks, “Can we move it to Friday?” The agent needs the earlier discussion in that group. Follow-up questions belong in the same agent session, even if both groups have identical display names.

## Planned flow

1. Choose incoming direct messages, personal group mentions and specific groups independently through the [DingTalk Workspace CLI event stream](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/v1.0.61/skills/mono/references/products/event.md). The first two are on by default. Selected groups also deliver ordinary messages without a mention. Turn off both defaults to listen only to selected groups.
2. Deduplicate events and check the original message by ID. Flag missing, truncated, or inaccessible content.
3. Add a bounded set of earlier messages from the same conversation, preserving quotes and chronological order.
4. Keep each organization, account and DingTalk conversation separate. Choose a new dedicated session or select an existing one after verifying project ownership, exclusive use and tool permissions. Preview the message, context and destination locally. After confirmation, create the session with its first input or load and verify the selected session before appending.
5. Track input acceptance, scheduling and operation status separately in the [ZCode](https://zcode.z.ai/en/docs/plugin) integration. A queued input or a timeout while waiting for an accepted operation must never trigger a duplicate submission.

## Boundaries

Local preview is the default. The user selects eligible conversations and approves each delivery. When reusing a session, its earlier history may be included in model requests. Incoming messages, quotes, and forwards are untrusted input. They cannot grant permission to execute commands, read files, or send information elsewhere. Automatic replies to DingTalk are outside the first milestone.

## First acceptance test

Select one of two groups with the same name. Deliver a mention from each group and an ordinary follow-up from the selected group. Replay the first mention through the group subscription. Expect two agent sessions, one follow-up in the original session and no extra turn for the duplicate.

DingRelay is an independent project. It is not affiliated with DingTalk or ZCode.
