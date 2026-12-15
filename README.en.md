# DingRelay

Route DingTalk messages and their conversation context to the right agent session.

[中文](README.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)

Read the [project plan](docs/PLAN.md), [technical design](docs/DESIGN.md) and [acceptance tests](docs/ACCEPTANCE.md) in Chinese.

**Status** — Design stage. No installable release is available yet. ZCode is the first planned host.

## Why conversation identity matters

Two project groups are discussing release dates. Someone mentions you in one of them and asks, “Can we move it to Friday?” The agent needs the earlier discussion in that group. Follow-up questions belong in the same agent session, even if both groups have identical display names.

## Planned flow

1. Choose incoming direct messages, personal group mentions and specific groups independently through the [DingTalk Workspace CLI event stream](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/v1.0.61/skills/mono/references/products/event.md). The first two are on by default. Selected groups also deliver ordinary messages without a mention. Turn off both defaults to listen only to selected groups.
2. Deduplicate events and check the original message by ID. Flag missing, truncated, or inaccessible content.
3. Add a bounded set of earlier messages from the same conversation, preserving quotes and chronological order.
4. Preview the message, context and destination locally. After the user confirms, create or reuse a dedicated session for this organization, account and DingTalk conversation in the selected host project.
5. Track whether the host accepted, queued, or failed to confirm delivery. The first integration will target [ZCode](https://zcode.z.ai/en/docs/plugin).

## Boundaries

Local preview is the default. The user selects eligible conversations and approves each delivery. Incoming messages, quotes, and forwards are untrusted input. They cannot grant permission to execute commands, read files, or send information elsewhere. Automatic replies to DingTalk are outside the first milestone.

## First acceptance test

Select one of two groups with the same name. Deliver a mention from each group and an ordinary follow-up from the selected group. Replay the first mention through the group subscription. Expect two agent sessions, one follow-up in the original session and no extra turn for the duplicate.

DingRelay is an independent project. It is not affiliated with DingTalk or ZCode.
