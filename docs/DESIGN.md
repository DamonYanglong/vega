# Vega 二期设计索引

完整方案（分期、架构、多来源 ↔ 会话关联模型、安全策略、验收）见工作区文档
`dot-research/plan-dot-in-dsh.md`（DSH 默认工作区下）。
三份只读调研在同目录：`codex-dot.md`、`dsh-capabilities.md`、`vega-phase1-review.md`。

> **2026-12-24**：本文件是 12-19 的设计索引。其中「分层」「契约」「限时全群观察」与 `dot.relay` 描述的是切流前的实现，已不再生效：内核契约按层放在 `packages/core/src/contracts/`，连接器的源层契约在 `packages/connectors/src/shared/sourceContracts.ts`，宿主自己的契约是 `packages/dsh-vega/src/contract.ts`（不再有逐字镜像与 `contract-sync` 测试）。现行架构以 [ARCHITECTURE_BLUEPRINT.md](ARCHITECTURE_BLUEPRINT.md) 为准，宿主接入以 [HARNESS_GUIDE.md](HARNESS_GUIDE.md) 为准，收口记录见 [HANDOFF.md](HANDOFF.md)。

## 分层

```text
packages/core       与宿主无关：InboundEvent 信封、路由匹配（引用精确 → 身份 → 歧义判定）、
                    投递账本（HMAC 去重、状态机、重启降级）、DWS 来源适配（监听规划、ready 判定、
                    暂存回放、退避、补收）、出站命令解析与确认、不可信输入模板。
packages/dsh-vega   DSH Host 插件：实现 core 的 HostPorts（storageDomain / subprocess / 会话唤醒），
                    订阅 tools/result 做出站观测，提供 Config、Vega 对话与活动面板接口。
                    client.js 与 client/ 下的模块经 scripts/bundle-client.mjs 生成 dist/client.js。
                    侧栏 vega-chat 只负责切到原生会话，主对话顶部 vega-activity 打开活动抽屉。
packages/zcode-vega （以后）ZCode 插件包装。
```

## 已定决策（2026-12-19）

| 决策 | 结论 |
|---|---|
| 命名 | 项目 Vega；DSH 插件包 `dsh-vega`；其他 harness 另行包装 |
| 一期范围 | 钉钉回信回源：单聊 + @我 + 指定群；出站自动观测；去重 / TTL；重启恢复与补收 |
| 出站登记 | 自动观测 Bash 里的 `dws chat message send\|reply`，不提供专用发送工具 |
| 对外动作审批 | 一期不做；先跑通"收信息 → 处理"。不可信输入的文本框架保留 |
| Dot 入口 | Dot 只是一个对话入口，其他会话照常存在；三期叠加 |
| 验收 | 先用测试数据 mock（假 dws + 假 Agent + 隔离 DSH profile）；真实钉钉链路后续顺手验证 |
| 本人识别 | 启动时 `dws contact user get-self` 读本人 openDingTalkId 填入 `VegaConfig.selfOpenId`；读不到则核心从首次出站回读学习并持久化 |
| dws 路径 | `dwsCommand`（Config）透传为核心 `VegaConfig.dwsBinary`，核心的确认 / 补收 / 监听全部用它；桌面应用宿主 PATH 通常不含 Homebrew，建议填绝对路径 |
| 界面呈现 | 当前投递使用 `source { kind:'webhook', form:'notice', summary }`，以「收到外部事件」展示，不是用户气泡。 |

## 契约

`packages/core/src/types.ts` 是 core 与宿主适配层之间唯一的类型契约。改动需同时更新两个包并补测试。
dsh-vega 的 `src/contract.ts` 是它的逐字镜像（`test/contract-sync.test.ts` 强制同步），改契约后用下式重生成：

```sh
{ head -5 packages/dsh-vega/src/contract.ts; cat packages/core/src/types.ts; } > /tmp/c && mv /tmp/c packages/dsh-vega/src/contract.ts
```

## 进度（2026-12-19）

- M0 探针：DWS 真实契约（`dot-research/spike-dws.md`）、DSH 契约（`tools/result` 形态、`Agent.id`、notice 渲染）已核实。
- M1 代码：`packages/core` 94 项、`packages/dsh-vega` 51 项测试全绿；假宿主 + 假 dws + 真实核心的端到端见 `packages/dsh-vega/docs/ISOLATED.md`。
- 打包：bundle 自包含——构建时把 core 产物复制进 `dist/core/`（工作区私有包不能靠 pnpm 解析）；`@deepseek-ai/*` 以 peer 声明，由 `dsh-app-boot` 的 ResolutionRouter 路由到宿主副本；运行时 `zod` 固定 4.6.6 与 `dsh-storage-domain` 一致。
- M1 早期未完项的后续结果见交接记录；真实钉钉回信仍待真实业务验证。

- 2026-12-19 17:50：切片 1「Vega 对话（Dot 入口）」已实现、装载到 desktop profile 并在隔离实例里跑通完整 Dot 流程，见 docs/HANDOFF.md。
- 2026-12-19：切片 2 首版的三分区管理页已由对话优先版本取代。[试用与验收](ACTIVITY.md)区分本地集成、实际插件装载与未目视验证的内容。

## 对话与任务的边界

- 直接进入当前 `dotSessionId`，不创建会话、不代发首条提示。活动抽屉只在主对话上挂载；打开任务可进入独立任务会话。普通会话可独立发钉钉，等待仍按发起会话归组。
- `TaskJournal` 持久化当前状态与最近 50 条事件摘要。开始回合时恢复执行；`vega_progress` 可报告进度、等待或决策。完成回合前先等该会话出站核验结束；显式等待或决策继续保留，仍有未获首条回信的有效凭据时自动等待，否则结算。失败是终态。模型未报告且没有凭据的隐含等待无法自动判断。
- 任务进展和决定通过非用户来源送回主对话，遵守 `dot.relay`。决策期间到达的外部回信只补充上下文，不能替用户作答。`vega_tasks` 只续办当前主对话自己的非终态等待/决策任务。活动详情的回复按钮保留现有草稿和附件，不自动发送。
- 参考 [OpenAI 的 Dot 使用说明](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot)，本实现面向本地 DSH 的主要交互，不包含云电脑、跨设备服务或 OpenAI 账户能力。

## 限时全群观察（已于 2026-12-25 移除）

早期试验的全群旁听、群摘要早报与 `ObservationJournal` 已移除；钉钉连接统一收敛为单聊、`@我` 与指定群普通消息（白名单，按单群订阅 `user_im_message_receive_group --group <cid>`）三项直达范围。
