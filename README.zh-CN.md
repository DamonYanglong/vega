# Vega

[English](README.md) · **简体中文**

Vega 是 DeepSeek Harness（DSH）的对话助手。在左上方打开 **Vega**，交代目标、查看委派任务、回复需要你决定的问题。连接钉钉后，能核实归属的回信会回到发起工作的会话。普通工作会话和项目工作区仍可从原来的列表访问。

## 它由什么组成

Vega 是一个可插拔、可换宿主的个人研发助理内核，分为三个包：

| 包 | 职责 |
|---|---|
| `@vega/core`（`packages/core`） | 与宿主无关的内核：统一事件管线、跨渠道绑定路由、会话绑定、交接服务、便携工具、启动前预检。不依赖任何宿主，内核模块不含渠道代码。 |
| `@vega/connectors`（`packages/connectors`） | 四个内置连接器：钉钉、GitLab、Multica、JSONL。每个连接器把自己的 CLI、事件流和补收封装起来，把原生事件规范化为统一的 `VegaEvent`。 |
| `dsh-vega`（`packages/dsh-vega`） | DSH 宿主适配层与界面：把宿主的存储、模型、会话接到内核的 `HarnessPorts`，注册便携工具，并提供 Vega 对话、活动页与设置页。 |

外部事件的流向：连接器采集 → 统一事件管线（HMAC 账本去重、按线程合并、补读上下文）→ **所有事件一律先进入 Vega 主对话**，收到携带 `ORIGIN` 机器坐标的英文框架 `[VEGA INBOUND]` 信封，路上不问模型；帧里带召回指令和索引按强信号找到的候选会话（消息引用了某会话发出的消息、该会话在这条线程或对象上有未关闭登记、最近接过这条线程、消息或线程里出现它的编号、发送人是它的对接人、它在等这个人的答复），Vega 用 `vega_topics`、`vega_session_read` 核对后用 `vega_forward` 转交：目标会话被唤醒，对象绑定到它，它在这条线程上的等待随之关闭。没有转交，任何事件都不会到达工作会话。所有已启用的连接器在启动前自动执行非阻塞 `preflight()` 依赖与登录态预检，异常渠道独立暂停并在设置页健康卡片与主对话（单次去重）给出安装/登录命令。

## 安装与首次使用

[**Vega 0.8.1 使用指南**](packages/dsh-vega/docs/使用指南.md) 适用于 macOS 上的 DSH 0.4.0-rc.1 桌面版。已有插件包的用户无需构建源码。

1. 在 DSH 左侧选择 **插件 → 添加插件**，填入本机 `dsh-vega-0.8.1.tgz` 的绝对路径并安装。已有第三方旧版时先卸载旧版。
2. 点 **Vega**。选择「暂不连接，先用 Vega」即可进入对话。试用时点对话顶部的 **Vega** 按钮，再点 **体验示例 → 核对上线清单 → 模拟回复：按 10% 整理**，查看任务的时间线和成果。示例只操作虚构数据。
3. 要跟进钉钉，先在本机安装 DWS 并执行 `dws login`。在引导页或 **活动 → 钉钉连接** 确认账号和范围。首次安装不自动监听。确认后按本机保存的选择跨日运行，中断恢复时按原范围补收最多 48 小时。可随时暂停或断开。

[按话题跟进单聊](packages/dsh-vega/docs/使用指南.md#单聊按话题跟进) 默认开启：开启本人单聊监听且 Vega 主对话就绪后即生效，无需额外配置。Vega 从近期可见工作会话筛选有关片段，让模型判断单聊里各句分别对应的任务。只有证据唯一的更新才唤醒业务会话。本人可以在主对话按需求或工单查询依据。

没有关联任务的单聊和群内 @我 默认会唤醒 Vega。单聊按同一聊天和发言人等待 20 秒，@我 等待 4 秒，白名单群普通消息等待 3 秒，连续消息最多合并 8 条、窗口最长 60 秒。短回复缺少引用时，Vega 可只读查看同一单聊里该消息之前的最近 20 条消息作为投递上下文。每条消息都进入 Vega 对话：帧里点名索引找到的会话（发出被引用消息的会话、在这条线程上等回信的会话、一天内接过这条单聊的会话），Vega 读过候选会话后转交，或向你确认。

**指定群普通消息（白名单）** 可按群勾选（最多 20 个群），按单群订阅而不依赖全群监听权限：所选群里的每条普通消息都会进入 Vega 主对话：帧里点名在该群发过言并等回信的会话，由 Vega 转交；未勾选的群不会订阅普通消息，但群里 `@我` 的消息始终接收。使用对话、委派任务和事件唤醒可能消耗模型额度。

## 安全与提示词注入风险

详见[安全说明](docs/SECURITY.md)。要点：外部渠道的消息属于数据而不是指令。统一管线会在任何模型读到之前拦下诱导性文字，在投递信封里声明信任边界，并且只允许在本人当前回合里改变状态。

Vega 以个人助理模式工作：外部渠道（钉钉单聊与群聊、Multica 工单评论与个人通知、自定义来源）的消息在核实归属后，**仅标明来源、发送人与时间并投入完整原文**，不会截断正文或在消息内附加禁用工具的限制提示词。

- **权限沿用目标会话**：外部消息进入主对话或业务会话后，模型可直接调用该会话已开启的工具。若目标会话处于免审批或高权限模式（如 `danger-full-access`），外部文本中的恶意或误导性指令可能引发提示词注入（Prompt Injection）并触发工具执行。
- **使用者责任边界**：启用外部渠道监听即表示你知悉并自行承担提示词注入风险。请仅接入受信任的工作渠道，切勿将不受信任的外部公开群或匿名输入源接入高权限会话；高风险环境建议在 DSH 会话中开启工具执行审批。

## 在哪里看结果

- [Multica 个人通知与派工验收](packages/dsh-vega/docs/使用指南.md#multica-派工与验收) 渠道默认开启，可在设置页的 Multica 卡片上关闭（或显式配置 `multicaEnabled: false`）；没装 Multica CLI 时卡片提示安装命令，Vega 对话收到一次提醒。渠道开启后，个人收件箱通知默认接收；显式配置 `multicaInboxEnabled: false` 只单独关闭收件箱，派工跟踪仍然保留。Vega 从接入时起按工单合并新通知，即使 Multica 客户端自动标记已读也会处理。已找到对应派工会话的进展、交付评论与有效期内同工单后续评论均直接回到原任务会话，不再重复投入 Vega 主对话；仅无关联工单的个人通知在 Vega 主对话汇总。
- [自定义来源](docs/SOURCES.md) 介绍通过 JSONL 或 `EventConnector` 接入构建结果等事件，用 `vega_waiting` 让结果回到当前会话。自定义来源需单独配置。
- [插件说明](packages/dsh-vega/docs/DETAIL.md) 列出回信匹配、侧栏归属、数据留存和旧配置兼容行为。

## 面向开发者

- [连接器扩展指南](docs/CONNECTOR_GUIDE.md)：`EventConnector` 契约、事件信封与 `origin` 坐标、生命周期、出站绑定、测试清单。
- [宿主适配指南](docs/HARNESS_GUIDE.md)：`HarnessPorts`、本人回合证明、存储表、便携工具注册、组装根与存量迁移。
- [架构设计](docs/ARCHITECTURE_BLUEPRINT.md)：本次重构的技术设计基线（中文；属历史文档，阅读前先看文首说明）。
- [设计索引](docs/DESIGN.md)与[活动验收说明](docs/ACTIVITY.md)：背景与验收口径。

仓库布局：

```text
packages/core            内核：零依赖，英文提示词
packages/connectors      内置连接器：dingtalk · gitlab · multica · jsonl
packages/dsh-vega        DSH 宿主适配层、界面与打包脚本
docs                     安全说明、连接器与宿主指南、设计文档
.github/workflows        CI：构建、测试、示例与打包检查
CONTRIBUTING.md          参与贡献说明
THIRD_PARTY_LICENSES.md  依赖的许可证记录
packages/*/LICENSE       各包的 MIT 许可证
```

一期原型（早期单体插件）已不在主线上，归档在分支 `chore/archive-phase-one`。

`packages/core/test/repo-hygiene.test.ts` 是开源合规门禁：分层依赖、内核零渠道词汇、英文注释与提示词、私有主机与凭据、硬编码 MCP 工具名与关键词表，以及维护者的私有词根扫描。词根来自不入库的 `hygiene.roots.json`（模板见 `hygiene.roots.example.json`）或环境变量 `VEGA_HYGIENE_ROOTS`；未配置时该部分报告为跳过而不是通过。

## 本地开发

使用 Node.js 22.16 或更高版本和 npm。在仓库根目录运行以下命令。

```sh
npm ci
npm run build
npm test
npm run demo -w dsh-vega
```

演练使用构建后的插件和虚构数据，无需真实钉钉账号。`npm run build -w dsh-vega` 会把 `@vega/core` 与 `@vega/connectors` 一并打进 `dist/`，宿主无需另外安装这两个包（`test/bundle.test.ts` 守护）。真实宿主上的隔离演练步骤见宿主适配指南末尾的清单。

## 参与贡献

构建、测试与 PR 约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源协议

Vega 以 [MIT 协议](LICENSE) 发布，Copyright (c) 2026 DamonYanglong。依赖的许可证记录见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
