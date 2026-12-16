# ZCode 指定会话投递实测

[技术设计](DESIGN.md) · [验收用例](ACCEPTANCE.md) · [项目规划](PLAN.md)

2026-12-16 · macOS · ZCode 4.2.1 · 随附 CLI 0.18.4

在桌面端授予插件 `sessions.write` 后，插件能向指定的本机已有会话追加用户消息，并触发下一轮模型请求。用桌面界面手动创建的普通会话也能收到消息。**重启后能读到历史，仍可能无法直接追加。** 本次先读目标会话的一行，或订阅并等到该会话的首个快照后，后台追加均成功。

## 测试条件

- 使用随附 CLI 0.18.4 通过本地市场安装用户级测试扩展。扩展声明 `engines.zcode = ^1.4.0`、`protocols.sessions = 1` 和 `onAvailable`，仅申请 `sessions.write`。
- 使用独立的配置、插件缓存、工作区和会话数据。为隔离日常窗口，界面操作使用独立 Electron 加载本机 ZCode 的原始应用资源。下表的追加调用全部在原版 ZCode 桌面程序中执行。
- 只用合成文本和本机固定返回 `OK` 的 Chat Completions 服务。启动日志显示部分遥测收到了 HTTP 响应，无法保证整个客户端离线。

## 结果

三个会话共尝试追加 **12 次，9 次成功，3 次明确拒绝**。此处只统计主测试的 `sendToSession` 调用，排除三条首轮输入及前期调试。A、C 按 `sessionId` 寻址，B 使用宿主原样返回的 `session` 引用。表中的代号仅属于本次实验，与 [路由回放样例](examples/route-replay.json) 相互独立。

| 条件 | 成功追加 | 明确拒绝 |
| --- | --- | --- |
| 新建 A、B，首轮完成后直接追加 | A1、B1 | 无 |
| 第一次重启，未打开会话，读完历史后直接追加 | 无 | A2、B2 |
| A 先读一行，B 等首个订阅快照 | A3、B3 | 无 |
| 第二次重启，A 等首个订阅快照，B 先读一行 | A4、B4 | 无 |
| 第三次重启，调用 `openSession` 打开 A，约两秒后追加，B 保持未打开 | A5 | B5 |
| 保持 A 页面，在后台读 B 一行再追加 | B6 | 无 |
| 手动创建 C，切回空白页后重启，在后台读 C 一行再追加 | C1 | 无 |

九次成功均返回 `admission=accepted`、`delivery=start_now`。三次拒绝均返回 `admission=rejected`、`delivery=none`、`reason=proto.sessionNotFound`。拒绝的标记均未出现在会话或模型请求中。

核对插件读回、临时数据库中的输入与消息记录以及本机端点的流式请求后，得到以下用户输入顺序。每条成功追加的消息只在目标会话里出现一次。

| 会话 | 含首轮的用户输入序列 |
| --- | --- |
| A | A0 → A1 → A3 → A4 → A5 |
| B | B0 → B1 → B3 → B4 → B6 |
| C | C0 → C1 |

## 最小复现

1. **授权对照。** 在空白测试配置中完成引导并进入工作区。未授权时调用 `createSession`，本次返回 `not-granted`，没有写入。通过 `ctx.grants.request()` 请求授权，确认窗口中授予读写会话权限后，检查 `granted` 包含 `sessions.write`。早期在窗口尚未就绪时曾收到 `host-unavailable`，此时未取得授权决定。
2. **创建并续接。** 分别以 A0、B0 为合成输入调用 `ctx.sessions.createSession({ prompt, mode: "guarded" })`。检查 `creation=created`、`firstInput=accepted` 和两个不同的会话 ID。保存返回的引用。以 A1、B1 核对两种寻址方式，再重启，用 `readSession` 的 `messages` 视图确认历史并执行表中的对照。
3. **后台恢复。** 对已核实的目标调用 `readRows({ sessionId, limit: 1 })`。另一种办法是订阅 `onDidChangeConversation`，等到目标会话的首个快照再发送，完成后释放订阅。各次使用不同标记。遇到 `proto.sessionNotFound` 时先核对绑定和加载状态，不据此新建替代会话。
4. **验证普通会话。** 从桌面“任务”手动创建 C，完成 C0 后切回空白页并重启。用 `listSessions` 定位到状态为 `idle` 的测试目标，核对工作区、会话 ID、首条消息 ID 与原文。以下为 C1 的精简调用顺序，仅用于已授权的隔离环境，`sessionId` 已核实，`prompt` 只含合成文本。

```js
await ctx.sessions.readRows({ sessionId, limit: 1 })
const receipt = await ctx.sessions.sendToSession({ sessionId, prompt })
if (receipt.session?.sessionId === sessionId &&
    receipt.admission === "accepted" && receipt.operation) {
  const result = await ctx.sessions.waitSessions({
    operations: [receipt.operation], mode: "all", timeoutMs: 7000
  })
  const completed = result.status === "completed" &&
    result.operations.some(item =>
      item.operation?.commandId === receipt.operation.commandId &&
      item.status === "completed")
  // completed 只表示本次操作的完成状态，不能用它决定是否重发
}
```

C1 的 `waitSessions` 整体和对应操作均为 `completed`。本机端点收到 C0 原文、上轮回复和 C1 完整的多行中文输入。再次重启后，界面仍显示两轮对话、插件来源、换行和表情。7 秒仅为本机固定响应测试的等待时间。正式适配需保存原回执，结果不明时先核对，禁止自动重发。

## 权限与适用范围

- 插件详情提示其他已启用的扩展在技术上也能使用这些权限。DingRelay 需要自行限制可投递目标。通过插件详情撤销授权后，读取 C 立即返回 `not-granted`。测试结束后已卸载扩展，关闭隔离应用和本机服务。
- C1 中的模拟群聊前文由测试方提前拼入输入。ZCode 带入的是目标会话已有的历史。此实验未连接真实钉钉或云端 GLM，不能据此判断 DWS 上下文补齐或模型推理效果。
- 本记录仅覆盖 [H1、H2](ACCEPTANCE.md) 的部分条件。项目边界、预览与工具限制、繁忙排队、超时恢复和跨版本行为仍需测试。观察到的后台恢复方式应在升级后复测。

## Alpha 插件验证

前文的 `guarded` 仅用于早期合成探针。ZCode 4.2.1 中该模式对应自主执行。Alpha 的 [ZCode 适配器](../src/zcode.ts) 创建时请求 `build`（变更前确认），续接时核实专用项目并检查交互快照中的模式。该模式仍可能允许读操作和已放行工具。没有验证危险操作全部被阻止。

| 环节 | 环境与观察 |
| --- | --- |
| 宿主适配器 | 在原版 ZCode 桌面程序的独立配置中运行编译后的适配器。首次创建、同进程追加、重启后加载并追加各一次。三次均为已接收、立即调度、执行完成。重新读取同一会话后，三条合成用户输入逐条相同，固定回复共三条。 |
| 打包视图 | 在独立 Electron 中加载 ZCode 原始应用资源。通过本地市场安装，左侧导航打开收件箱。在演示中取消第一条的前文，核实最终输入的上下文为空。其余两条保留所选前文。去重后确认三次，两个模拟会话按 A、B、A 收件。 |
| 单群界面联调 | 测试副本将 DWS 可执行文件替换为合成子进程，数据库改用内存，只允许本机固定响应服务。关闭单聊和提及，搜索并选择一个群。推入两条普通文本及一次重复事件，侧栏计数从 2 到 1 到清空。首条授权读取并附带一条前文，跟进只提交本条。两次回执指向同一 ZCode 会话，操作均已完成。 |
| 请求内容 | 固定响应服务核对合成标记。首轮包含所选前文和本条，后续请求包含此前的历史、上一轮回复和跟进内容。首轮还观察到额外非流式请求，不能把一次会话投递等同于一次模型请求。没有将服务地址、正文、身份、密钥或测试替换逻辑打入发行包。 |
| 退出 | 暂停后确认界面回到范围选择。插件管理中撤销读写会话，确认重新显示需要授权，退出测试宿主并卸载隔离插件。 |

这些实验未调用真实钉钉消息流、日常 ZCode 配置或在线模型。生产账号的钥匙串交互、DWS 字段差异、断线补偿和复杂工具权限仍需单独验证。
