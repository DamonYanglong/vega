# DingRelay

Route DingTalk messages and their conversation context to the right agent session.

[中文](README.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)

**Status** — Design stage. No installable release is available yet. ZCode is the first planned host.

## Why conversation identity matters

Two project groups are discussing release dates. Someone mentions you in one of them and asks, “Can we move it to Friday?” The agent needs the earlier discussion in that group. Follow-up questions belong in the same agent session, even if both groups have identical display names.

## Planned flow

1. Receive direct messages and group mentions through the [DingTalk Workspace CLI event stream](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/skills/mono/references/products/event.md). Listening to every group is opt-in.
2. Deduplicate events and check the original message by ID. Flag missing, truncated, or inaccessible content.
3. Add a bounded set of earlier messages from the same conversation, preserving quotes and chronological order.
4. Map the organization, signed-in account, and DingTalk conversation ID to a host session. Create the session on first delivery and reuse it for follow-ups.
5. Track whether the host accepted, queued, or failed to confirm delivery. The first integration will target [ZCode](https://zcode.z.ai/en/docs/plugin).

## Boundaries

The user selects which conversations may reach a model. Incoming messages, quotes, and forwards are untrusted input. They cannot grant permission to execute commands, read files, or send information elsewhere. Automatic replies to DingTalk are outside the first milestone.

## First acceptance test

Interleave messages from two fictional conversations, then replay the first event. Expect exactly two agent sessions, no shared context, and no extra agent turn for the duplicate.

DingRelay is an independent project. It is not affiliated with DingTalk or ZCode.
