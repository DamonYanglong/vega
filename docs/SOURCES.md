# 让构建结果回到发起工作的 DSH 会话

已有程序能追加文件时，用 JSONL 即可。要接入队列、订阅或其他事件流，在可信宿主中实现 [EventConnector](../packages/core/src/contracts/eventConnector.ts)。进入管线的每条事件都携带 `attention: 'direct'` 并按登记投递。要让某条结果回到某个会话，这个会话得先和该对象有关联：本人回合里（或本人交给 Vega 的任务被委派的那一轮里）发出的消息或派工被连接器登记，或者本人在该会话里用 `vega_waiting` 关注了该对象。

> 2026-12-24：本文按统一管线更新。此前的 `vega_watch`、`SourceAdapter`、`sources-demo.mjs` 与"多个会话匹配时交由本人裁决"都属于切流前的旧路径，已随代码删除。

## 先看一遍闭环

按 [README](../README.md) 安装依赖并构建，在仓库根目录运行：

```sh
npm run build && node --test packages/dsh-vega/dist/test/source.test.js
```

`packages/dsh-vega/test/source.test.ts` 用真实的插件与内核、临时的 JSONL 文件和宿主替身走完这条路径，不连接真实账号。其中一条用例：工作会话用 `vega_waiting` 关注某个对象后，文件里该对象的新行成为 `[VEGA INBOUND]` 投递到这个会话；另一个对象的行没有被绑定，也没有共同话题，于是进入 Vega 对话。同文件还覆盖重启后从游标续读、不重复投递，以及来源 ID 不合规时在读文件之前被拒绝。

在真实 DSH 宿主上的整条闭环（连接器事件 → 统一管线 → 话题路由 → 带坐标的 `[VEGA INBOUND]`）另有一条可复现的演练，见 [隔离验证](../packages/dsh-vega/docs/ISOLATED.md)。单测不验证 DSH 界面，也不验证真实模型的判断。

## 通过文件接入

1. 新建一个仅可信写入方能追加的空文件。参考 [Cordis 配置](../packages/dsh-vega/cordis.patch.yml)，在现有 `id: dsh-vega` 插件行的 `config` 下修改以下两项，与 `listen`、`dot` 同级。按插件 ID 覆盖会整体替换 `config`，请保留原有其他字段。示例路径需替换为普通文件的绝对路径，文件不能是软链接。

```yaml
config:
  dwsEnabled: false
  jsonlSources:
    - id: build
      partition: demo-team
      path: /example/events/build.jsonl
      replay: false
```

2. 配置生效后，用 `vega_status` 确认 `build` 的监听状态为 `running`。在要收结果的**工作会话**里（Vega 对话只协调、不持有关注）说「请在本会话关注 build 来源的 build-42」。模型调用 `vega_waiting` 的 `follow` 后，该对象绑定到这个会话，默认保留 24 小时。确认登记成功后再产生新事件。
3. 让写入方将下例的 `at` 换成真实发生时间（Unix 毫秒），以 UTF-8 追加一行并以换行符结束。回到原会话核对结果；没有会话被绑定的行不会被扣下，而是进入 Vega 对话。

```json
{"id":"change-17","subject":"build-42","at":1800000000000,"eventType":"build.finished","text":"构建通过"}
```

- 来源 `id` 匹配 `^[a-z][a-z0-9-]{0,31}$`（小写字母开头，其后为小写字母、数字或连字符，最长 32 个字符），不合规时插件在读取文件前报 `CONNECTOR_MISCONFIGURED`；不要与内置的 `dingtalk`、`gitlab`、`multica`、`jsonl` 重名。`partition` 必填，用来区分账号或租户，切换归属时更换分区。
- 最小记录只需要非空的 `id` 与 `text`。`id` 在来源和分区内标识一次变更：重放沿用原值会被去重，新变更用新值。`subject` 标识业务对象，省略时为 `stream`；`vega_waiting` 的 `key` 与它相等才算绑定。`at` 取 Unix 毫秒或可解析的时间字符串，省略时取读入时刻。`eventType` 省略时为 `jsonl.line`。
- `text` 是正文；摘要取其首个非空行。还可带 `displayName`（线程标题）。单行上限 64 KiB，超长行与坏行跳过。最小记录里其余字段被忽略；一行若是完整的 `VegaEvent` 对象，则原样进入管线。

## 关注和断线恢复

关注由 `vega_waiting` 登记，只在本人回合里可写。`follow` 把一个外部对象绑定到当前会话：需要已登记的 `connector`（如 `build`、`gitlab`、`multica`）、`kind`（`issue`、`merge_request` 或 `watch`）和不含空白的 `key`（与 JSONL 记录的 `subject`、工单号或合并请求号对应），可选一行 `summary`；`ttlHours` 取 1–168，默认 24。`expect` 登记的是等某位同事回答某个问题。`list` 只读；`pause`、`resume`、`close` 按返回的 `id` 改变一条关注。外部事件无权登记关注或授权执行，Vega 对话也不持有关注。

对象上的事件到达后一律先进入 Vega 对话，路上不问模型：帧里带召回指令，持有该对象未关闭关注的会话被候选块直接点名（`the session follows <key>`，不看会话是否活跃），Vega 用 `vega_topics`、`vega_session_read` 核对后用 `vega_forward` 转交，转交把对象绑定到该会话。没有任何事件不经转交就到达工作会话，也不再问路由模型。不再有需要本人裁决的待处理队列。到期未收到结果的关注自动失效，需要重新登记。宿主接收后仍需核实模型处理和界面显示。

JSONL 首次接入从文件末尾开始。默认 `replay: false`，重启或文件失联恢复后从当时的末尾继续。显式设为 `true` 才会尝试从同来源、同分区的已存游标追补。若文件换代、截断等导致边界校验失败，会报告 `FILE_GAP` 并从新文件末尾继续。坏行和超长行跳过；重放读到的旧事件仍受去重账本约束（保留 7 天），同一 `id` 不会投递两次。

## 可信宿主接入其他事件流

宿主可用 `createPlugin` 创建插件并挂载返回值，用 `connectors` 传入自己实现的 [EventConnector](../packages/core/src/contracts/eventConnector.ts)（本地流或测试替身；配置文件和消息都不能指定要加载的模块）。下例由宿主提供订阅函数，负责连接上游、从游标后继续、顺序等待每次回执和取消订阅。每个来源使用独立的连接器实例，`id` 不要与 YAML 里登记的 `jsonlSources` 重名。

```ts
import { createPlugin } from 'dsh-vega'
import { defineReport } from '@vega/core'
import type { EventConnector, PreflightReport, VegaEvent } from '@vega/core'

type Subscribe = (options: {
  signal: AbortSignal
  after: string | undefined
  onEvent: (event: VegaEvent) => Promise<void>
}) => () => void

export function buildPlugin(subscribe: Subscribe) {
  let unsubscribe: (() => void) | undefined
  const connector: EventConnector = {
    id: 'build',
    displayName: { en: 'Build', zh: '构建' },
    partition: () => 'demo-team',
    async preflight(): Promise<PreflightReport> {
      return defineReport('build', { status: 'ready', binary: 'stream' }, Date.now())
    },
    async start(ctx) {
      unsubscribe = subscribe({
        signal: ctx.signal,
        after: (await ctx.cursor())?.cursor,
        onEvent: async event => { await ctx.emit(event) },
      })
      ctx.status?.('ready')
    },
    async stop() {
      unsubscribe?.()
      unsubscribe = undefined
    },
  }
  return createPlugin({ connectors: [connector] })
}
```

`dsh-vega` 不转售内核的类型和函数：连接器直接依赖 `@vega/core`（仓库内是工作区包；目前它没有发布到任何仓库，在仓库外实现连接器之前需要先发布内核与连接器两个包）。传给 `createPlugin` 的连接器只按接口约定使用，宿主不做模块身份比较。

`preflight` 每个连接器限时 5 秒（宿主可调），`start` 在资源绑定后返回。断线和重连由连接器负责，用 `ctx.status?.(state, code)` 报告 `ready`、`retrying` 或 `failed`，只附错误码。收到取消信号（`ctx.signal`）时停止接收，`stop` 释放资源。不要把路径、正文或凭据写入游标和日志。

`ctx.emit(event)` 返回 `EventAck`：`processed`、`duplicate`、`ignored`、`uncertain` 或 `failed`。游标由连接器自己用 `ctx.checkpoint(cursor, lastEventAt?)` 保存，重启后经 `ctx.cursor()` 读回。一条事件得到 `failed` 或 `uncertain` 后管线不会重试：同一 `id` 再发只会得到 `duplicate`。把游标停在它之前重发没有意义，应记下错误码后继续，或交给本人处理。

## 默认行为与兼容性

`dwsEnabled` 默认为 `true`，`jsonlSources` 默认为 `[]`，沿用 DSH 原有钉钉监听和出站关联。自定义来源可以与钉钉并行，DWS 账号探测失败时插件照常启动，自定义来源仍可运行。设为 `false` 后不探测 DWS。

## Multica 按派工回执登记

内置来源使用 `multica`，请给自定义来源选择其他名字。[使用指南](../packages/dsh-vega/docs/使用指南.md#multica-派工与验收) 说明配置、回执格式和使用范围。入口只观察已授权的个人前台工具结果，不代发派工。绑定受本机默认个人配置约束，按服务地址、工作区和令牌摘要隔离，换号需重新加载。令牌不进入等待记录或事件。

- 仅接受单条前台 `multica issue create`、`assign` 或 `update` 的成功 JSON 回执。`create` 和 `update` 必须显式指定 `--assignee` 或 `--assignee-id`，`assign` 必须指定 `--to` 或 `--to-id`。`assign` 和 `update` 可带 `--no-start`，它只控制是否立即启动执行。只改项目或状态不建立关联。后台、截断和复合命令的输出不作为派工凭据。临时目录内单次重定向的 assign，若字面工单与目标 UUID 明确，后续只有受限 JSON 摘要和同工单回读，可用工具调用的短时间窗独立查询工单时间线。仅当活动未截断且有唯一匹配本人的转派记录、当前负责人和工作区均一致时登记。
- 识别本人输入时跳过已知的 AME 记忆上下文，严格校验其来源、类型和单段文本形态。须在同一活动回合内找到宿主本人的实际输入。外部通知、其他主体或不明注入不能充当授权。
- 一个工单可能有多条执行记录。使用工单 UUID 匹配，记录派工时的负责人、工单号和服务端时间。按需连接工作区 WebSocket，鉴权后、重连时和等待期间定时核对这些工单的当前状态。仅派工模式没有等待时关闭连接。
- WebSocket 帧只触发按 ID 回读。服务端确认 `in_review` 或 `done` 后进入验收。阻塞、取消、关闭或最新执行明确耗尽重试次数时提示障碍。普通评论和中间进度不能消费一次性等待。
- 工单上的事件直接回到持有该派工绑定的会话。没有会话被绑定的事件进入 Vega 对话，没有需要本人裁决的队列。来源不能通过事件指定目标。本人也可以在工作会话里用 `vega_waiting` 的 `follow` 手动关注一个工单（`connector` 填 `multica`，`kind` 填 `issue`，`key` 填工单的 UUID 或编号）。
- DSH 用折叠的外部事件唤醒原会话，内容包含最新执行结果及相关评论摘录。状态变化只触发核查，不能作为验收证据或授权。已接收、排队、结果未知的投递不会自动重发。

## Multica 个人通知

Multica 渠道默认开启：插件配置 `multicaEnabled`（默认 `true`）是卡片上还没有记录时的初始值，之后以设置页卡片上的开关为准。渠道开启后，个人收件箱默认随渠道一起接收；显式配置 `multicaInboxEnabled: false` 只单独关闭收件箱，派工跟踪仍然保留。派工与个人收件箱共用当前工作区的一条长连接。Vega 按本地处理记录筛选新增通知，Multica 的已读状态仅用于未读统计。客户端自动已读不会撤销正在处理的通知，Vega 也不写回已读或归档状态。

1. **记录起点**。每个身份分区首次接入时将本机时间向下取整到秒并持久化。按服务端通知创建时间筛选，保留接入当秒的不同 ID，跳过更早的存量。相同分区重启后沿用原起点。
2. **接收提示**。通过工作区、成员和收件人校验的 `inbox:new` 帧提供通知 ID。Vega 在本机保存 ID 的 HMAC 摘要和时间，等待读回核对。帧内正文和工单号不直接进入模型。缺少可用 ID 的旧版帧仍可触发刷新。
3. **核对活动列表**。首次连接、恢复、个人事件和每十分钟定期同步时，只读请求 `GET /api/me` 和 `GET /api/inbox`。合并约 1.5 秒内的事件。列表暂时未出现新通知时会加快复查。通知接口无分页，解压后超过 16 MiB 则整批失败重试。离线期间仍能从活动列表读取的新增通知可补收。已归档、仍在暂缓、权限变化或超出服务端保留范围的通知可能无法补齐。
4. **合并分析**。按工单分组，无工单的通知单独成组。提及和待决事项优先，一般进展可再等待约 6 秒。每批最多 12 组，长讨论分段。通知正文限制 1600 字符，变更值、现状、工单号和引用评论按白名单提取。每轮至多额外读取 6 次资料，材料不足由目标模型按需只读核实。

投递部分自 2026-12-24 起走统一管线：个人通知事件进管线后按登记投递到绑定的会话，没有被绑定的进入 Vega 对话，由 Vega 召回并转交。下面这段里的 `multica-update` 唤醒、独立账本和"仅补充上下文"是切流前的行为，保留作对照，细节未按现行代码逐条复核。

派工的绑定、负责人、有效期和任务状态在原会话收到更新前再次核对。进行中的个人通知通过 `multica-update` 唤醒原会话，不消费一次性验收等待。验收继续使用原有事件通道和独立账本，已随验收处理的状态通知不再重复触发。无法唯一关联的个人通知交由 `multica-inbox` 汇总。投递均用折叠通知，模型沿用目标会话权限。处于等待本人决策的任务仅补充上下文，不启动模型。启用个人通知且派工唯一时，阻塞只触发进展提醒，保留交付等待。

### 本人指定的历史提及（已移除）

> 2026-12-24：这项恢复流程连同 `multicaRecovery` 配置已随统一管线切流删除，下文只作历史记录。

默认禁用。仅本机所有者明确要求恢复时，使用权限为 0600 的 `~/.dsh/vega/multica-restore.json`，将文件 SHA-256 作为本次私有插件配置 `multicaRecovery`。恢复清单包含原会话 `sessionId`、原始工具结果序号 `resultSeq`、工单 UUID `issueId`、精确评论 UUID 列表 `commentIds`（1 至 5 条）和十分钟内到期的毫秒时间 `expiresAt`。操作后移除清单与临时配置，禁止写进分发包。

插件核对原会话本人发起的单条前台派工的命令、成功事件和回执，以及有效期、工作区、当前负责人和工单状态。只取本人被提及且与清单完全匹配的原评论，一次提交。范围错误、已投、会话不可用或工单已进入验收时不回退到其他会话。不会向 Multica 写入任何内容。

个人通知按通知 ID 去重，同一工单下的提及和评论还会核对引用的评论 ID。账本保存去重键的 HMAC 摘要、时间和计数，不保存消息正文。整批先持久化占位，再请求唤醒。确认失败时释放占位，已受理或已排队时记为已投递，回执不明时保留占位并停止自动重投。已投递记录至少保留 30 天，仍能在活动列表中核对的继续保留。

活动页的「累计投递」按 DSH 受理的个人通知条数计算。「待核对」统计仍在等待列表同步或处理的实时提示，「跟进工单」统计有有效派工等待的工单。模型是否完成分析、结果是否可见，请在目标会话核对。
