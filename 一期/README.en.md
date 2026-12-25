# Vega (织女)

Give your agent the conversation behind each message.

Vega takes its name from the Weaver Girl star. Our goal is to weave related events from chat, email and code repositories into a coherent history. Vega can route verified DingTalk text to one shared ZCode session or keep conversations separate.

[中文](README.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)

The [roadmap](docs/PLAN.md) proposes one local inbox with separate agent sessions. You could explicitly link a message and a pull request in a new session, or ask for a local alert without calling a model. These features are still in planning. See the [multi-source proposal](docs/MULTI-SOURCE.md), [current design](docs/DESIGN.md) and [acceptance tests](docs/ACCEPTANCE.md) in Chinese.

**0.1.0-alpha.11** runs in ZCode on macOS. Build with Node.js 22.16+ or 24.

```sh
npm ci
npm test
npm run demo
npm run demo:forward
npm run package
node build/install.mjs install
```

Restart ZCode, open **Vega** from the left sidebar and choose **演示单会话直转** for an offline simulation. The demo uses fictional messages, an in-memory database and simulated sessions. The plugin UI is in Chinese. See the [installation guide](INSTALL.md) and [changes](CHANGELOG.md).

Choose **单会话直转 → 将匹配的回复送回原会话** to [return replies to the sending session](INSTALL.md#自动回到原会话). With **随 ZCode 启动** selected, the same account and scope resume on startup until paused. While listening, a Bash hook observes supported DWS sends to one person or group. A verified send creates a local mapping for up to 24 hours. After the first reply, an unquoted follow-up must be from the same person within 30 minutes of the last match. A quote identifies the outgoing message. An unquoted reply requires a unique sending session. Other verified messages go to the default assistant. In a busy group an unrelated first message may match. Select a group or explicitly enable temporary group subscriptions for new sends to receive ordinary messages without mentions. Restart ZCode after an update. Reloading extensions alone can leave older sessions using the previous hook.

After a send, a Bash hook asks the model in the original session to start a background task. Vega hands a matched reply to that task without adding a user prompt. ZCode can still show task status and expandable tool details. The sender and wording enter the task output and model context. Verified direct-message captions keep their wording with an unread-image marker. Check the original session for the actual summary.

The model must start a new wait for each follow-up. ZCode may request approval each time in `build` mode. Full-access sessions require separate consent. After a restart, the subscription can resume automatically. The original session must run Bash again and the model must restart the background task. Vega holds a matched reply until its mapping expires and never reroutes it to the default assistant.

A [one-time acceptance reply](INSTALL.md#一次性验收回信) can now return to a pre-registered local project session. It requires explicit confirmation, checks the sender and outgoing message, and stops after one matching text. An ambiguous receipt never triggers an automatic retry.

For live preview, sign in to the DingTalk Workspace CLI, choose **连接本机 DWS**, select the account and confirm the subscription scope. Closing the view keeps the subscription active. Pause before changing scope or uninstalling. Run `node build/install.mjs update` to update, or `node build/install.mjs uninstall` to remove the extension while keeping its data.

[Isolated ZCode 4.2.1 tests](docs/ZCODE-VERIFICATION.md) verified creation, follow-up delivery and recovery after restart using synthetic data and a local fixed-response endpoint. The UI integration test used a simulated DWS process. Those tests do not establish end-to-end delivery through the new background task.

## Optional single-session forwarding

Choose **单会话直转** for the current run. Two groups and a direct message in the offline demo produce three inputs to one simulated session. In live use, every verified new text in scope can reach the configured model with its source, sender name and timestamp. Messages from different chats share model history. The model is asked for a short Chinese update and one suggestion only when action is warranted. Only related messages from the same source should inform the answer. This is a prompt instruction, not a separate context window. When the model needs context, it can request the verified quoted text once. For unquoted direct messages or explicitly selected groups, it can instead request up to ten earlier texts from the same chat within 30 minutes. The same limits apply to automatic replies routed to the original session. No missed events are replayed. Changing the account or subscription scope separates the destination. Pause to stop and opt in again to resume. A missing receipt halts forwarding for review. A message that changes between the initial read and the preflight check is skipped.

## Manual review by conversation

Two project groups are discussing release dates. Someone mentions you in one of them and asks, “Can we move it to Friday?” The agent needs the earlier discussion in that group. Follow-up questions belong in the same agent session, even if both groups have identical display names.

## Workflow

1. Choose incoming direct messages, personal group mentions and specific groups independently through the [DingTalk Workspace CLI event stream](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/v1.0.61/skills/mono/references/products/event.md). The first two are on by default. Selected groups also deliver ordinary messages without a mention. Turn off both defaults to listen only to selected groups.
2. Deduplicate events and check the original message by ID. Flag missing, truncated, or inaccessible content.
3. Add a bounded set of earlier messages from the same conversation, preserving quotes and chronological order.
4. Keep each organization, account and DingTalk conversation separate. Choose a new dedicated session or enter a dedicated session ID within the plugin’s own local project. Preview the message, context and destination locally. After confirmation, create the session with its first input or load and verify the selected session before appending.
5. Track input acceptance, scheduling and operation status separately in the [ZCode](https://zcode.z.ai/en/docs/plugin) integration. A queued input or a timeout while waiting for an accepted operation must never trigger a duplicate submission.

## Boundaries

Local preview is the default. In manual mode the user approves each delivery. When reusing a session, its earlier history may be included in model requests. Incoming messages, quotes, and forwards are untrusted input. They cannot grant permission to execute commands, read files, or send information elsewhere. The extension never posts to DingTalk. The `sessions.write` grant can cover other sessions. The host’s `build` mode can still allow reads or pre-approved actions. Verify tool restrictions before approving an input. Without Keychain access, only in-memory preview is available.

## Manual acceptance test

Select one of two groups with the same name. Deliver a mention from each group and an ordinary follow-up from the selected group. Replay the first mention through the group subscription. Expect two agent sessions, one follow-up in the original session and no extra turn for the duplicate.

Vega is an independent project. It is not affiliated with DingTalk or ZCode.
