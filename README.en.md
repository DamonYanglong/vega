# Vega (织女)

Give your agent the conversation behind each message.

Vega takes its name from the Weaver Girl star. Our goal is to weave related events from chat, email and code repositories into a coherent history. The current version routes DingTalk messages and their context to a dedicated ZCode session for each conversation.

[中文](README.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)

The [roadmap](docs/PLAN.md) proposes one local inbox with separate agent sessions. You could explicitly link a message and a pull request in a new session, or ask for a local alert without calling a model. These features are still in planning. See the [multi-source proposal](docs/MULTI-SOURCE.md), [current design](docs/DESIGN.md) and [acceptance tests](docs/ACCEPTANCE.md) in Chinese.

**0.1.0-alpha.1** runs in ZCode on macOS. Build with Node.js 22.16+ or 24.

```sh
npm ci
npm test
npm run demo
npm run package
node build/install.mjs install
```

Restart ZCode, open **Vega** from the left sidebar and choose **体验离线演示** for an offline simulation. The demo uses fictional messages, an in-memory database and simulated sessions. The plugin UI is in Chinese. See the [installation guide](INSTALL.md) and [changes](CHANGELOG.md).

For live preview, sign in to the DingTalk Workspace CLI, choose **连接本机 DWS**, select the account and confirm the subscription scope. Closing the view keeps the subscription active. Pause before changing scope or uninstalling. Run `node build/install.mjs update` to update, or `node build/install.mjs uninstall` to remove the extension while keeping its data.

[Isolated ZCode 4.2.1 tests](docs/ZCODE-VERIFICATION.md) verified creation, follow-up delivery and recovery after restart using synthetic data and a local fixed-response endpoint. The UI integration test used a simulated DWS process. End-to-end testing with a live account, macOS Keychain and an online model is pending.

## Why conversation identity matters

Two project groups are discussing release dates. Someone mentions you in one of them and asks, “Can we move it to Friday?” The agent needs the earlier discussion in that group. Follow-up questions belong in the same agent session, even if both groups have identical display names.

## Workflow

1. Choose incoming direct messages, personal group mentions and specific groups independently through the [DingTalk Workspace CLI event stream](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/v1.0.61/skills/mono/references/products/event.md). The first two are on by default. Selected groups also deliver ordinary messages without a mention. Turn off both defaults to listen only to selected groups.
2. Deduplicate events and check the original message by ID. Flag missing, truncated, or inaccessible content.
3. Add a bounded set of earlier messages from the same conversation, preserving quotes and chronological order.
4. Keep each organization, account and DingTalk conversation separate. Choose a new dedicated session or enter a dedicated session ID within the plugin’s own local project. Preview the message, context and destination locally. After confirmation, create the session with its first input or load and verify the selected session before appending.
5. Track input acceptance, scheduling and operation status separately in the [ZCode](https://zcode.z.ai/en/docs/plugin) integration. A queued input or a timeout while waiting for an accepted operation must never trigger a duplicate submission.

## Boundaries

Local preview is the default. The user selects eligible conversations and approves each delivery. When reusing a session, its earlier history may be included in model requests. Incoming messages, quotes, and forwards are untrusted input. They cannot grant permission to execute commands, read files, or send information elsewhere. The extension never posts to DingTalk. The `sessions.write` grant can cover other sessions. The host’s `build` mode can still allow reads or pre-approved actions. Verify tool restrictions before approving an input. Without Keychain access, only in-memory preview is available.

## First acceptance test

Select one of two groups with the same name. Deliver a mention from each group and an ordinary follow-up from the selected group. Replay the first mention through the group subscription. Expect two agent sessions, one follow-up in the original session and no extra turn for the duplicate.

Vega is an independent project. It is not affiliated with DingTalk or ZCode.
