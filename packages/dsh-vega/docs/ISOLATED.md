# 隔离验证：假宿主 + 假 dws + 真实核心

## 可复现的隔离演练（统一管线，2026-12-24）

```sh
npm run build                                           # 三个包都要先构建
node packages/dsh-vega/scripts/isolated-drill.mjs        # 退出码 0 即闭环成立，约 20 秒
```

最近一次在 **DSH 0.4.0-rc.1** 上的通过记录（2026-12-29 20:32，分支 `refactor/events-reach-vega-first`，事件一律先到 Vega 对话再转交）：20:32:00 开始、20:32:21 通过，约 20 秒，监听 3 个，路由模型 0 次调用。此前（2026-12-28，分支 `fix/dsh-0.4-compat`）15:42:52 开始、15:43:12 通过，宿主 stderr 为空。保留的现场另用无头浏览器截图核对过界面（虚构数据，浅色主题）：侧栏「插件」下的 Vega 入口与「工作区」下的 Vega 工作区、对话头部的活动头像、外部事件的折叠行（标题「收到外部事件」）、活动抽屉及其中的任务卡均正常显示。

一条命令在**打包版 DSH 宿主**上走完闭环，全程只用夹具替身和虚构数据：临时目录是整个 `DSH_HOME`，以链接方式装入本包，模型是 `test/fixtures/fake-model/server.mjs`，CLI 是 `test/fixtures/fake-dws/dws`；端口由系统分配，用户的 profile、真实 CLI 与真实模型服务都不读不写。通过的演练自行删除目录，失败的保留现场。

演练步骤与它依赖的设计规则：

1. 插件启动：预检、连接器监听、Vega 对话。
2. 以浏览器的方式登录（带令牌的启动 URL 签发 cookie），经宿主 API 建工作会话并以**本人**身份提问。**只有本人回合里的发送才会建立绑定**，所以必须由本人发问；被外部消息唤醒的回合不绑定。
3. 模型替身调用 `bash` 经 CLI 替身发送；宿主上报 `tools/result`，连接器回读回执并把会话绑定到线程。
4. 放出回帖：**@我** 并引用那条消息。普通群消息已不是旁听事件：白名单群（演练配置 `listen.groups` 里的 `cid-1`、`cid-2`）里的每条普通消息都作为直接事件进入 Vega，未列入白名单的群不订阅普通消息；演练的回帖走的是 @我 这条路。
5. 连接器产出事件 → `UnifiedEventPipeline` → Vega 对话收到带 origin 坐标的 `[VEGA INBOUND]` 帧，候选块按「引用了该会话发出的消息」和「该会话在这条线程上等回信」点名工作会话；路上不问路由模型。模型替身在该事件轮里调用 `vega_forward`，转交唤醒工作会话，关闭它的等待并记录线程路由，工作会话的模型作答。
6. 本人在 Vega 对话里要一个任务：模型替身调用 `vega_task`，任务会话在它被委派的那一轮里发信。这一轮不是本人的回合，但跑的是本人的指令：Vega 在指令首行加了标记，这一轮里的发送照样登记，第二条回帖同样先到 Vega 对话、被候选块点名后转交给任务会话。

脚本读回三类证据：插件存储里的台账行与绑定、宿主 API 返回的会话事件（界面看到的记录）、两个替身的调用日志。本机实测输出（北京时间，2026-12-29 20:32）：

```text
20:32:05 the owner asked in working session session-05f7c966-…
20:32:06 binding: dingtalk outbound_message thread=cid-1 key=msg-out-1 state=open summary="请验收第三部分"
20:32:06 the reply is released: an @-mention quoting msg-out-1
20:32:11 ledger: dingtalk message=msg-in-reply-1 conversation=cid-1 state=accepted session=the Vega conversation
        [VEGA INBOUND connector=dingtalk | tool=dws | eventType=user_im_message_receive_at | sentAt=…]   (frame in the Vega conversation)
        --- WORKING SESSIONS THAT MAY OWN THIS (from the index; read with vega_session_read, then vega_forward) ---
        - 第三部分验收跟进 · session session-05f7c966-… · the message quotes a message the session sent; the session sent a message in this thread and awaits its answer (msg-out-1)
        the Vega conversation handed it over: {"sessionId":"session-05f7c966-…","message":"对方在群里回复了：「@测试用户甲 第三部分验收通过，只剩两处边界用例待补。」请跟进，并把结论整理成清单。"}
        hand-over in the working session (collapsed row "Handed over by Vega from an external event"): [VEGA FORWARD from=session-95d51cae-… | at=…]
        the session answered: 对方已回复：「第三部分验收通过，只剩两处边界用例待补」。我把结论整理进清单；下一步：等对方补齐用例后再对一次。
        binding after the hand-over: state=closed answerCount=1 · thread route recorded: yes
20:32:21 passed
```

委派任务那一段的输出（同一次演练）：

```text
20:32:11 the owner asked the Vega conversation for a task
20:32:12 the task session session-fea12114-… bound its send: dingtalk outbound_message thread=cid-2 key=msg-out-2 state=open summary="请验收第四部分" · a task of the Vega conversation: yes ("第四部分验收跟进")
20:32:12 the second reply is released: an @-mention quoting msg-out-2
20:32:21 ledger: dingtalk message=msg-in-reply-2 conversation=cid-2 state=accepted session=the Vega conversation
[drill] candidate block for the second reply: "- 第四部分验收跟进 · session session-fea12114-… · the message quotes a message the session sent; the session sent a message in this thread and awaits its answer (msg-out-2)"
         user (webhook/vega) "[VEGA FORWARD from=session-95d51cae-… | at=…]\nFrom ses…
[drill] the task session answered: 对方已回复：「第四部分验收通过，可以合入」。我把结论整理进清单。
```

现行脚本（端口由系统分配）当天四次通过（18:56、19:03、19:03、19:22，最后一次在提交后的 HEAD `41c4a32` 上）；改成「一切先到 Vega 对话、转交才到达工作会话」后，2026-12-29 20:28、20:29、20:32 在分支 `refactor/events-reach-vega-first` 上又通过三次。加上委派任务一段（提交 `f597abe`）后在 19:44、19:46 又通过两次；19:46 那次保留了现场，宿主的 stderr 为空。此前固定端口的版本 18:48 通过两次，18:51 启动失败一次（`EADDRINUSE 127.0.0.1:63997`）。失败原因属于推断：固定端口落在系统临时端口范围（49152–65535）内，当时被别的连接占用。

`test/isolated-drill.test.ts` 守住脚本依赖的部分：CLI 替身的闸门（`emitWhen`：首条事件等文件出现才发出，无闸门时不拖延），以及脚本只用临时目录下的新 home、不引用用户目录。演练本身需要打包版宿主，不在单测里运行。

以下 12-19 的各节是切流前旧路径（引用精确匹配、`artifacts` 凭据）的验证记录，留作历史；现行契约见 `../../docs/HARNESS_GUIDE.md`。

## 已验证（本机，2026-12-19）

`npm test -w dsh-vega` 里的 `test/integration.test.ts` 不启动 DSH，而是把**真实的 `@vega/core`** 接到**真实的 `createHostPorts`** 上，宿主服务用测试替身，`dws` 用夹具脚本：

```text
会话 sess-1 ──Bash: dws chat message send --group cid-1 ──▶ tools/result
      │ toObservedToolCall（工具名 bash → Bash，取 command / exitCode / stdout）
      ▼
core.observeOutbound ── query-send-status → +messages-mget → conversation-info ──▶ artifacts +1
      │
dws event consume（假进程，stderr 打 ready 行，1.5 s 后吐一条引用回复）
      ▼
core.ingest ── 引用精确命中 ──▶ ports.deliver ──▶ sessionController.resolveAgent('sess-1')
      └─ agent.followup(createUserMessage({ source: { kind:'vega', form:'notice', summary } })) ──▶ sessions.flush
      ▼
账本 accepted = 1；重放不重复
```

覆盖到的契约点：

| 契约 | 来源 | 在测试里如何体现 |
|---|---|---|
| `tools/result` 的 `exec.name === 'bash'`、`arguments.command`、前台结果 `value.kind === 'foreground'` | `NM/dsh-tool-bash/src/index.ts:489-498`、`:196-220` | `bashExec` / `bashForegroundResult` 夹具 |
| `Agent.id` 即会话 ID | `NM/dsh-agent/src/types.ts:16-19` | `exec.agent.id` 透传到 `ObservedToolCall.sessionId` |
| 非 `user` 来源归为 context 节点；`form:'notice'` + `summary` 渲染为折叠通知行 | `dsh-client-ui-chat/.../message.ts:96`、`ContextBody.tsx:602-607` | 断言 `source = { kind:'vega', form:'notice', summary }` |
| dws ready 行、订阅 ID、`stdin` 关闭即受控退出 | `dot-research/spike-dws.md` §2 | 假 dws 的 `consume()` 与 `ports.spawn` 的 stdin/SIGTERM 停机 |
| `dws contact user get-self` → 本人 openDingTalkId | `dot-research/spike-dws.md` §3（字段名经核实） | 启动时多出一次 `contact user get-self` 调用，本人消息从一开始就能被标记 |
| `dwsCommand` 为绝对路径时核心所有 dws 调用都用它 | 桌面应用宿主 PATH 不含 Homebrew | 测试用 `join(fake.binDir, 'dws')`，不依赖 PATH |

命令：

```sh
npm run build && npm test -w @vega/core && npm test -w dsh-vega
```

## 装载前已离线核实（源码依据）

| 关注点 | 结论 | 依据 |
|---|---|---|
| `@deepseek-ai/*` 导入解析到宿主副本 | **是**。`dsh-app-boot` 的 ResolutionRouter 按 bundle 清单 `peerDependencies` 声明的名字，把裸说明符路由到宿主自己的包（同时钩住 CJS `_resolveFilename` 与 ESM 的 `resolveSync`） | `dsh-app-boot/lib/index.js:1718-1722`（`readPeerNames`）、`:2051-2056`、`:2242`（`ResolutionRouter`）、`:2439`（`_resolveFilename` 钩子） |
| peer 版本与运行时匹配 | `engines.dsh: ^0.3.0-rc.4` 对运行时 `0.3.0-rc.4` 成立（`semver.satisfies(..., { includePrerelease: true })`）；各 peer 声明的版本与宿主一致：cordis 4.2.1、schemastery 3.20.1、dsh-* 0.3.0-rc.4 | `dsh-app-boot/lib/index.js:1423-1446` |
| 0.4.0-rc.1 复核（2026-12-28） | `engines.dsh: ^0.4.0-rc.1` 对运行时 `0.4.0-rc.1` 成立（同一判定函数实测；`^0.4.0` 不接受 rc.1）；有 `engines.dsh` 时 peer 范围不参与裁决；宿主内 cordis 4.3.0、schemastery 3.21.0，存储域仍依赖 zod 4.6.6 | `dsh-app-boot/src/plugin-compatibility.ts:51-61`（0.4.0-rc.1） |
| `@vega/core` 依赖 | 原先 `"@vega/core": "*"` 是工作区私有包，pnpm 安装会失败。现已改为**构建时内嵌**：`scripts/bundle-core.mjs` 把 `packages/core/dist/src` 复制到 `dist/core/`，入口优先加载内嵌核心（`test/bundle.test.ts` 守护） | `packages/dsh-vega/src/index.ts`、`scripts/bundle-core.mjs` |
| 运行时 `zod` | `ports.ts` 运行时 import `zod`，是真实依赖，必须与 `dsh-storage-domain` 依赖的版本一致（4.6.6），否则类型与实例分裂 | `@deepseek-ai/dsh-storage-domain/package.json` |
| dws 在宿主 PATH 上 | 运行中的 Host 进程 PATH 含用户登录 PATH（含 Homebrew），但 `dwsCommand` 仍建议填绝对路径以防环境差异 | `ps eww <host pid>` 实测 |

## 真实 DSH Host 里的隔离验证（2026-12-19，打包版自带 `dsh` CLI）

打包版自带 `dsh` CLI（`app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`，`web` / `plugin add` / `headless` / `--dump-config`），配合 `DSH_HOME` 指向临时目录即可得到**真正隔离的 profile**，不碰正在使用的 `desktop`。

```sh
export DSH_HOME=/tmp/dsh-vega-isolated
dsh plugin --profile web add <仓库检出路径>/packages/dsh-vega   # link: 安装，bundles 列表出现 dsh-vega
dsh --profile web --patch packages/dsh-vega/test/fixtures/isolated-overlay.patch.yml --host 127.0.0.1 --port 63999 --no-open
```

覆盖层把 `dwsCommand` 指向测试夹具里的假 dws，并以 `FAKE_DWS_SCENARIO` 驱动；全部数据虚构，不触碰真实钉钉。

| 验证项 | 结果 | 证据 |
|---|---|---|
| bundle 被真实 Loader 装载 | ✅ | `--dump-config` 出现 `# == dsh-vega` 行与完整 config；启动日志无 error / warning |
| `Config` 校验与 `apply` 执行 | ✅ | 首次启动抓到真实问题并修复：cordis 对未在 `inject` 声明的服务，属性访问会抛 `cannot get property "credentials" without inject`；可选服务改为 `ctx.get(name)`（同 dsh-schedule） |
| `ctx.subprocess` 拉起 dws 监听进程 | ✅ | 假 dws 调用日志：`profile list` → `contact user get-self` → `event consume … --flatten --profile … --format ndjson`；进程存活、重启实例后再次拉起 |
| 事件经真实管道进入 ingest 并持久化 | ✅ | `storages/vega.json` 的 `checkpoints["dingtalk:o2o+at"]` 记录了假事件的时间与消息 ID（未匹配凭据故不投递，符合预期） |
| 去重密钥跨重启稳定 | ✅ | 修复前：密钥存储位置随 `credentials` 服务是否可用而漂移（激活顺序有竞态）；修复后域内 `secrets` 表是唯一事实源，credentials 只做镜像；重启前后密钥逐字节一致 |
| 投递到真实会话（`resolveAgent` 冷会话 → `followup` → `sessions.flush`） | ✅ | 用 `dsh headless` 在隔离 home 建了一个持久化会话（模型调用因无 key 失败，但会话落盘），预置一条指向它的出站凭据后重启：假 dws 推来引用回复 → 账本 `accepted`、凭据 `replyCount=1`、有效期延长 |
| 提交到会话日志的消息形态 | ✅ | 解压 `session.v4.jsonl.zstd`：`turn/start {turn:2}` 之后是 `user/message`，`source = {kind:"vega", form:"notice", summary:"钉钉 · 测试用户乙：收到，稍后回复"}`，正文含 `[VEGA INBOUND …]` 行、模板、引用 ID 与同事原话；随后运行时照常装配 runtime-context / skill-catalog / time-context 并进入 step（模型因无 key 失败，预期） |
| **模型发起的 Bash 发送被观测并登记** | ✅ | 隔离 profile 挂上本地假模型（`test/fixtures/fake-model/server.mjs`，OpenAI 兼容，经 `dsh-llm-pi-ai` 手写网关）：通知唤醒回合 → 模型返回 `bash` tool_call `dws chat message send --group cid-1 …` → 真实 Bash 工具执行假 dws → `tools/result` 触发确认链 `profile list → query-send-status → +messages-mget → conversation-info` → 凭据 `msg-out-2` 登记到该会话（群、cid-1） |
| **登记后的回信再次唤醒** | ✅ | 群监听收到引用 `msg-out-2` 的事件 → 引用精确命中 → 账本 `accepted`、凭据 `replyCount=1` → 新回合，模型总结「志远已回复「收到，稍后回复」…等她进一步反馈即可」；两个监听范围的检查点各自推进 |
| 折叠通知行的界面形态 | ⏳（用户侧目视） | 该会话已在隔离实例里（`session-5122fed8…`，第 3–5 轮），在 Web GUI 打开即可看到；会话日志里每条通知都是 `source={kind:'vega',form:'notice',summary}`，源码依据见下 |

### 完整复现（模型 → 发送 → 登记 → 回信 → 总结）

```sh
ISO=/tmp/dsh-vega-isolated
node $ISO/fake-model/server.mjs &                       # 假模型，监听 127.0.0.1:63998
export DSH_HOME=$ISO FAKE_API_KEY=fake-key FAKE_DWS=$ISO/fake-dws/dws \
       FAKE_DWS_SCENARIO=$ISO/fake-dws/scenario.json FAKE_DWS_LOG=$ISO/fake-dws/calls.log \
       PATH="$ISO/fake-dws:$PATH" ELECTRON_RUN_AS_NODE=1
# 覆盖层是仓库内的 packages/dsh-vega/test/fixtures/isolated-overlay.patch.yml，
# 它在 dsh-vega 配置之外再插入：
#   - insert: id llm-pi-ai-fake-local, name '@deepseek-ai/dsh-llm-pi-ai/provider',
#     config: { provider: fake-local, apiKeyEnv: FAKE_API_KEY, api: openai-completions, baseURL: http://127.0.0.1:63998/v1, models: [{ id: fake-model, contextWindow: 128000 }] }
#   - id: agent-default-model, config: { provider: fake-local, model: fake-model }
# 会话的模型选择在创建时固定：用同一覆盖层建会话
dsh --profile headless --patch packages/dsh-vega/test/fixtures/isolated-overlay.patch.yml --json "say OK"   # 记下 sessionId
# 把 vega.json 的 artifacts['dingtalk:msg-out-1'].sessionId 改成该会话，清空 deliveries / checkpoints，再起 web
dsh --profile web --patch packages/dsh-vega/test/fixtures/isolated-overlay.patch.yml --host 127.0.0.1 --port 63999 --no-open
```

假 dws 场景里 `msg-out-2` 的 `createTime` 要落在观测时刻之前几秒（核心校验出站时间在观测时刻 −10 分钟～ +5 秒内），事件 A 在监听就绪后约 20 秒、事件 B 再过约 70 秒。

## 真实 desktop profile 装载（2026-12-19 15:45）

`plugin_manager install_bundle` 以 `link:` 方式装进 desktop profile（`application: applied`，Plugins 页出现 `dsh-vega`）。真实环境立刻暴露两个只在真机才会出现的问题，均已修复并经 `vega_status` 复核：

| 问题 | 现象 | 修复 |
|---|---|---|
| 宿主 PATH 不含 Homebrew | 默认 `dwsCommand: dws` 找不到可执行文件 | `resolveDwsCommand`：裸名字先按 PATH 探测，不通再试 `/opt/homebrew/bin/dws`、`/usr/local/bin/dws` |
| access token 只有 2 小时 | 启动时 `profile list` 的 `status` 为 `expired`，账号选择报「没有 isCurrent 且 active 的 dws 账号」 | `expired` 只表示下一条命令会刷新令牌，`isCurrent` 的账号照常选用 |

装载后的真实状态：`vega_status` → `running: true`，监听 `o2o+at` 就绪、0 次重启；Host 进程下挂着 `dws event consume user_im_message_receive_at user_im_message_receive_o2o_all --flatten --profile <账号> --format ndjson`，DWS 侧两条远端订阅（@我、全部单聊）。去重密钥已镜像进 credentials（`~/.dsh/.credentials.yaml` 有 `dsh-vega` 记录）。

界面形态由无头 Edge 渲染隔离实例截图确认（`dot-research/screens/`）：用户消息是气泡；Vega 送来的外部消息是折叠的「收到执行请求」行（DSH 对自定义来源的 turn-trigger 固定用这个标题，`turn-trigger.ts:42`），展开才见 `[VEGA INBOUND …]` 与数据块；轨迹页能看到每轮的 `[VEGA INBOUND]` 输入与模型的 `bash dws chat message send …` 调用。

## 切片 1「Vega 对话」的真实装载（2026-12-19 17:30）

装载到 desktop profile 后连续抓到三个真机问题，均已修复并复核（`~/.dsh/vega` 存在；工作区「Vega」已登记并挂上会话；会话已置顶；监听 0 次重启）：

| 问题 | 现象 | 修复 |
|---|---|---|
| YAML 不展开 `~` | `cordis.patch.yml` 里写的 `~/.dsh/vega` 是字面量，目录被建到 Host 当前目录（profile 目录）下 | 配置留空用默认，统一经 `resolveDotCwd` 展开 `~/` |
| 复用会话时不建目录 | 第一次装载留下的会话 ID 被复用，但复用路径不 `mkdir`，工作区注册因目录不存在失败，会话不可见 | 挂工作区前确保目录存在 |
| 激活时序 | 创建会话时 `resolveAgent` 立刻触发 `agent/created`，而那时 `setDotSession` 还没执行，人设与工具装不上 | 先把会话 ID 写进核心再激活；单测的假宿主现在模拟这一时序 |

## 尚未在真实 DSH 里验证

1. **真实钉钉链路**：监听已在 desktop Host 里真实运行；「会话里发消息 → 同事回复 → 原会话被唤醒 + Vega 对话收到转达」留到下一次真实业务往来验证，不给同事发测试消息。
2. **Vega 对话的开任务与回传**：需要在「Vega」会话里真实对话一次（模型调用 `vega_task`、任务会话完成、结果回到 Vega 对话），由用户试用。

## 下一步：真实装载（需要用户确认）

`plugin_manager install_bundle` 作用于当前 `desktop` profile；本机是打包版，没有隔离 profile 的 CLI 路径。建议分三步放开，每步可回退：

1. **只验装载与观测**：安装 bundle，Config 里 `listen` 全关（不订阅钉钉）。检查 Plugins 页出现 `Vega` 且无诊断错误；会话里 `vega_status` 可调用；让模型用 Bash 跑一次带 `--dry-run` 的 `dws chat message send`（回执被判 unsupported，不会登记，也不发消息），日志里应出现 `outbound observed`。
2. **开单聊监听**：`listen.o2o: true`，`vega_status` 看 `o2o+at` 就绪。
3. **真实往来验收**：下一次真实业务往来中，同事回复后原会话被唤醒并给出总结；截图折叠通知行。
