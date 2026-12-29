# Vega 二期 · 交接说明

> **阅读提示**：本文件是按时间倒序的交接日志，带日期的条目描述的是当时的状态。整理公开历史时，开发期的提交被压缩成了一个提交，日志里提到的开发期提交号在本仓库里检索不到；现行实现以代码和其余文档为准。

> **2026-12-29 21:00 单聊发送人黑名单：课代表泡泡这类单聊在连接器收到时就丢弃（用户要求：不进召回也不进 Vega；基于 #11 分支；提 PR 不合并）**：16:01/16:02 课代表泡泡的报价卡片触发候选块假阳性（`ssp_id` 当编号，已在 #11 改为只认 `strongAnchor`），根治办法是源头丢弃。分支 `feat/dingtalk-ignore-senders`（基于 `refactor/events-reach-vega-first`，两处都改了集成测试，堆叠成 PR #12）：
> 1. **连接器**：`connectors/src/dingtalk/ignoreSenders.ts`——名字或 open id 精确匹配（NFKC 归一、去控制字符、去首尾空白；形近名不匹配），`connector.ts` 的 `emit` 入口对 `chatType === 'o2o'` 且命中的事件直接返回 `'ignored'`（监听器视为已受理，不重试、不补读）；不写账本、不进管线、不进 Vega、不进日志正文；群里的同名发送人不受影响。契约 `VegaConfig.listen.ignoreSenders`（最多 50 个、每个 ≤ 64 字符）。
> 2. **面板**：`connection.ts` 的 connect 命令、`ding-connection:v1` 绑定和视图加 `ignoreSenders`，服务端归一化去重后存储，旧记录没有该字段读出为空、脏记录（非字符串、超长）读出时同样清洗；`client/connection.js` 在「单聊消息」勾选时显示「忽略的单聊发送人」输入框（逗号/顿号/分号/换行分隔），超限或单条过长不能提交，摘要行显示「忽略 N 个单聊发送人」；`plugin.ts` 透传到连接器配置，兼容模式走 `listen.ignoreSenders`。
> 3. **验证**：连接器单测（归一化、清洗、匹配）+ 连接器丢弃用例（同名单聊丢弃、按 id 丢弃、形近名放行、同群放行、监听器完好）；面板命令校验（空串/超长/超 50 拒绝）、保存与读回、旧记录与脏记录兼容；客户端草稿/命令/校验；集成：假 CLI 放出两条单聊，被忽略的那条不进账本不投递、不进日志，另一条 20 秒合并窗口后进 Vega。三包 448 项通过（86 + 173 + 189，1 项跳过）。面板界面只在渲染测试里核对了字段与校验文案，没在真实 GUI 里看过。
> 4. **没做的**：黑名单只对单聊生效，群里的 @我 和白名单群消息不过滤（用户要求的是单聊）；不支持通配或正则；被丢弃的消息没有计数面板，只有 debug 日志一行。

> **2026-12-29 20:35 删掉登记直投：所有外部事件一律先到 Vega 对话，候选块点名，转交才到达工作会话（用户选择：删掉登记直投；提 PR 不合并）**：16:06 健智引用回复 WEI-1974 的验收请求，被 RTA 会话在同一单聊上的未关闭发信登记截走——「有登记就直投整条线程」把一条单聊里的两件事混在一起，而这条消息根本没交给模型。用户两次质疑「为什么还有不过模型的信息」后拍板删掉直投。`main` 已含 #10（`84a7992`）。分支 `refactor/events-reach-vega-first`：
> 1. **内核**：删 `BindingRouter`（及其用例），新增 `VegaFirstRouter`（所有事件一律进主对话）；候选块补信号——消息引用了某会话发出的消息、该会话在这条线程或对象上有未关闭登记（不看活跃度）、最近接过这条线程，编号只认 `strongAnchor`；召回行说明候选块来自哪些信号；索引回读线程路由的窗口 4 小时 → 24 小时（补 #9 的漏：路由器放宽了，索引没放宽）；`vega_forward` 在事件轮转交后关闭目标会话在该线程上、对该发送人的 `outbound_message`/`expectation` 等待（`EventTurnProof.sender` 从帧的消息行解析）。
> 2. **适配器与测试**：`createUnifiedStack` 改用 `VegaFirstRouter`。dsh-vega 的 9 个端到端用例（适配器、插件、活动、Multica、钉钉假 CLI、群白名单、文件流 ×3）改为：帧进主对话 → 候选块点名 → 主对话在事件轮 `vega_forward` → 会话被唤醒、等待关闭、`thread_routes` 写入。两处测试夹具与真实宿主对齐：投递同时写进会话事件（空闲会话先写 `turn/start`），这是事件轮证明的来源；插件测试宿主用的是真实时钟，需要转交的用例把会话活动时间挪到当前（事件轮只唤醒 48 小时内活跃的会话，#7 定的规则，保留）。三包 441 项通过（86 + 169 + 186，1 项跳过）。
> 3. **演练**：模型替身看到带候选块的帧时调用 `vega_forward`；真实宿主上 20:28、20:29、20:32 三次通过——帧进 Vega 对话，候选块按「引用 + 等待回信」点名会话，事件轮转交成功（这条路径第一次在真实宿主上跑通），等待关闭、路由写入，任务会话同样；路由模型 0 次调用。
> 4. **没做的**：`ModelTopicRouter` 仍在内核里导出（别的宿主想用模型路由时可用），插件不用，未删；主对话承担全部事件流量，每条事件多一轮模型、延迟翻倍，用户已接受；单聊发送人黑名单（课代表泡泡等在源头丢弃）是下一个 PR。

> **2026-12-29 16:05 召回不靠记忆：索引把候选会话直接写进主对话帧（用户选择：合并 #8/#9 后继续推进；提 PR 不合并）**：#8、#9 已合入 `main`（`219dda0`、`65d10b2`）。换到 `glm-5.4` 后第一条事件仍漏召回的教训是：帧里的指令再明确，也要模型愿意先查 `vega_topics`，而压缩摘要和历史轮次会把事情框成「本对话自己处理」。分支 `feat/recall-candidates-in-frame`：`candidates.ts` 新增 `recallCandidates`，只用强信号——会话的编号（转写锚点或标签卡锚点/强标签）出现在消息或线程上下文里、发送人是它的对接人（标签卡 peers 或登记的 peer）、它在等这个人的答复——返回前 3 个候选和逐条原因；管线在判「进主对话」时调用它（`UnifiedPipelineOptions.candidates`，与路由器同一个索引；索引出错则帧里没有候选块，事件照常投递），`InboundTarget` 的 main 变体带 `recall`，帧在召回行之后、消息之前输出 `--- WORKING SESSIONS THAT MAY OWN THIS ---` 块（标题、会话 id、目标、原因）。文档四处同步。
> 1. **验证**：新增用例：候选块的位置与内容（消息里的编号 + 对接人 + 等待答复三条原因）、线程上下文里的编号、无关事件没有候选块；原主对话帧用例因发送人是候选会话的对接人而多出候选块，按新行为更新。三包 447 项通过。
> 2. **没做的**：候选只凭强信号，不凭共同词；没有在真实宿主上等一条无绑定事件看模型是否按候选块转交（下一条郭钰洁或房炜杰的消息就是试验，前者应命中「郭钰洁 is a peer of the session」）。

> **2026-12-29 15:45 召回兜底两处：单聊线程续接 24 小时、主对话帧的信任规则给转交豁免（用户选择：按方案改；提 PR 不合并）**：评审会话昨晚 17:48 接过房炜杰的单聊，今天 11:01 的消息隔了 17 小时，4 小时窗口早已过期，只能靠召回。分支 `fix/dm-thread-window-and-recall-trust-rule`：`candidates.ts` 的线程窗口按线程种类取值（`threadWindowFor`：`dm` 24 小时，其余 4 小时），`BindingRouter` 的证据文案随之写「within the last day / hours」；`envelope.ts` 新增 `INBOUND_TRUST_RULE_MAIN`：主对话帧不再写「Report and reason about them」而是「Reason about them」，并在「任何对外写入需要你本轮确认」后加「vega_forward, which the recall below asks for, is not such a write」；召回行移到信任规则之后、紧贴消息，成为帧里最后一条指令。文档里的「最近 4 小时」改为「单聊 24 小时、其他线程 4 小时」。
> 补记（15:50）：换到 `glm-5.4` 后第一条事件（郭钰洁单聊「确认」）仍未召回——`session-43c9fdad` 正在推进同一需求 1044794、对接人就是钰洁。原因是这一轮前刚发生上下文压缩，压缩摘要与 flash 当天十几条回复都把该需求框成「本对话处理、Vega 可代建排期」，而召回行里「会话材料已显示归属的不必重读」正好给了跳过 `vega_topics` 的依据。改法：召回行、人设、`vega_forward` 说明都改为「召回必须从 vega_topics 开始，本对话的历史轮次不算证据」，去掉那个口子。
> 1. **验证**：新增用例：单聊线程 20 小时后续接、30 小时后不续接、群线程 5 小时后不续接；主对话帧的行序与豁免句在内核、适配器、集成三处断言；合规门禁对 `INBOUND_TRUST_RULE_MAIN` 做同样的英文与信任边界检查。三包 444 项通过。
> 2. **没做的**：没有在真实宿主上验证 glm-5.4 是否照召回指令走（主对话仍钉在 flash，需在 Vega 对话里选一次模型）。
> **2026-12-29 15:30 登记认真实的发送写法：变量 heredoc、解释器包裹、按会话 id 发单聊（用户选择：按方案改；提 PR 不合并）**：全天复盘发现召回一次都没发生，而其他事件"成功"是因为登记直投。评审会话 `session-bc455cb3` 用 dws 发了 5 条消息（`MSG=$(cat <<'EOF' …)` + `--text "$MSG"`，以及 python `subprocess` 包裹）一条都没登记：解析器把 `$MSG` 当变量展开拒绝、解释器包裹一开始就拒绝；而且即便解析通过，`--conversation-id` 指向单聊会被 `group-flag-on-single-chat` 丢弃。对照当天登记成功的 `session-1838e622` 用的是白名单写法 `--user … --content "$(cat 文件)"`。分支 `fix/dingtalk-register-variable-heredoc-and-wrapped-sends`：`parseScriptedDwsSend` 剥离 heredoc 时收集 `NAME=$(cat <<TAG …)` 赋值并把正文参数里的 `"$NAME"` 换成占位（目标参数里的变量仍拒绝）；新增 `parseWrappedDwsSend`：解释器包裹的发送不解析参数，只认唯一 send 动词旁（到下一个 dws 之前、600 字内）的字面 `--conversation-id` 与可选字面 `--profile`，dry-run / 两次 send / 非字面量拒绝；确认阶段按会话回读本人刚发出的消息（已有路径）。`confirm.ts` 去掉"按会话 id 发到单聊即忽略"：按单聊登记、对端名取会话标题、不猜开放 ID——绑定匹配只看会话 id，不需要对端。时间窗保持 90 秒（宿主只给结果时刻，放宽会误登记手发消息）。
> 1. **验证**：钉钉连接器 91 项测试通过（新增 2 项：两种写法的解析边界与回读登记；改 1 项：按会话 id 发单聊从 ignored 改为登记）。全量构建、三包测试、打包、合规门禁见 PR 检查。
> 2. **没做的**：Multica 派工 `> 文件` 写法仍不登记；没有在真实宿主上等一次评审会话的发送验证登记（下一次它发消息就是试验）。

> **2026-12-29 11:20 真实运行观察：主对话认对了会话却没有转交，召回措辞改为明确的命令（用户选择：沿用「直接干」的授权，补进 PR #7）**：重组后 11:09–11:11 有四条钉钉单聊回复（引用的是「评审 MR !570」会话前一天发出的消息，线程路由已过 4 小时）按规则进了 Vega 主对话。帧里带召回行和线程坐标，主对话看到的系统提示和工具说明都是新版本，模型仍是 `glm-5.3-flash`。它第一轮就写出了正确的会话（「评审任务在 session-bc455cb3 里进行中，这些进展属于它跟进的范围」），却没有调用任何工具，反而问用户「如果希望直接投到那个会话，跟我说一声“绑定过去”，我在你的回合里执行」。原因判断：三处文字都只说「允许」没说「现在做」——人设里召回那句紧跟着「没有用户确认不做有业务效果的动作」，工具说明把 `vega_topics` / `vega_session_read` 写成必须先走完的前置（“after … showed”），帧里的召回行没说「这一轮、不用问」。改法：召回行、人设、`vega_forward` 说明都改成「现在、这一轮、不用问；转交本身不是对外动作」，人设的「对外动作」规则加了转交豁免并写明目标会话按同一规则判断自己的动作；会话材料已显示归属时允许不再重读。DETAIL 与使用指南补了一句。
> 1. **验证**：构建、三包测试、合规门禁、`git diff --check`（见本次提交后的 PR 检查）；桌面版已重组到这次构建。
> 2. **没做的**：没有在真实宿主上验证改后的措辞是否让 flash 转交；建议把 Vega 主对话切到 `glm-5.4`。那条单聊的线程仍未绑定到 `session-bc455cb3`，后续消息还会走召回。

> **2026-12-29 11:05 召回搬进 Vega 助理：路由改为「有登记直投、否则进主对话由 Vega 找回会话并转交」（用户选择：不做方案直接干；目标是复刻 dots 类个人助理的体验，不考虑 token 成本；提 PR 不合并）**：起因是 WEI-1974 的 Multica 通知进了 Vega 主对话而没回到正在处理它的工作会话。查实：通知与那个会话之间没有派工绑定（12/28 的 `multica issue create` 是复合命令且回执重定向进文件，登记逻辑不认），于是只能靠一次性快速模型分类 + 内核证据复核；Multica 通知不设 `actor`、不写线程路由，复核里「已知协作者」那条路结构性关闭，只剩「强标识符」，这次没过。用户明确设想是「通知是一段文本 → 进入召回 → ReAct 循环 → 模型找到最符合条件的会话」，并要求直接实现。分支 `feat/recall-in-assistant`：核心层新增 `BindingRouter`（持有打开登记的会话直投，不看活跃窗口；最近 4 小时接过同一线程的活跃会话续接；其余 `none`），`createUnifiedStack` 不再构造 `ModelTopicRouter`（类与单元测试保留，不再接线）；`[VEGA INBOUND]` 进主对话时带 `RECALL_LINE`，ORIGIN 块新增 `thread` 坐标；新增只读工具 `vega_session_read`（读某个工作会话最近 N 轮）；`vega_forward` 新增「事件轮」路径：`SessionPort.verifyEventTurn` 由宿主从会话日志证明「当前轮的最后一条输入是内核投递的 `[VEGA INBOUND` 帧」并解析出连接器与线程，只允许主对话调用、目标必须活跃且未关闭，帧里写明「由 Vega 撰写、不是本人的指令」，转交同时把事件对象（issue / merge_request 线程）绑定到目标会话并写线程路由，后续事件直达；`vega_session_read` 列为第 6 个便携工具；Vega 人设改为召回指令。文档同步：DETAIL、使用指南、两份 README、SOURCES。
> 1. **验证**：绑定路由 4 条、`vega_session_read`、事件轮转交（帧文案、自动绑定、线程路由、同轮去重、仅主对话、仅活跃目标、无证明拒绝、高风险拒绝）均有用例；原依赖「路由模型被调用」的断言全部改为「0 次调用，登记直投」。三包测试 442 项通过（89 + 167 + 186，1 项跳过）；打包清单 110 个文件；合规门禁 14/14；隔离演练通过（0 次路由模型调用，帧里点名绑定与线程）。
> 2. **没做的**：没有在真实宿主上等一条无绑定的 Multica 通知走完「进主对话 → vega_topics → vega_session_read → vega_forward」全链路（需要真实事件）；`ModelTopicRouter` 与其单元测试未删除；Vega 主对话当前仍钉在 flash 模型，召回质量取决于它，建议切到主模型；派工登记对「`create … > 文件`」写法仍不认，本次未改。

> **2026-12-28 20:12 Multica 渠道默认开启（用户选择：默认值改成打开；提 PR 不合并）**：PR #5 合并后用户说「默认值也改成打开吧」，兑现第 51 行留了很久的待决事项（当时列的代价：每次启动读本机 Multica 登录；没装 CLI 的用户首次启动在 Vega 对话收到一次「需要安装」提醒，可在卡片上关掉）。分支 `feat/multica-default-on`：`DEFAULT_PLUGIN_CONFIG.multicaEnabled` 与 Config schema 默认改为 `true`，`cordis.patch.yml` 模板同步并改注释（要默认关闭须显式写 `false`）；`bundle-patch.mjs` 对本机选择的保留改为双向（本机的 `true`/`false` 都原样带进 dist，不再只在模板为 `false` 时把 `true` 抄过去）；隔离演练显式写 `multicaEnabled: false`，继续不碰本机真实 Multica 配置。代价已兑现：「fresh install」用例断言的正是没装 CLI 时卡片挂起、提示安装命令、Vega 对话收到一次提醒。测试隔离：`VegaPluginDependencies` 与目录选项新增 `multicaConfigPath`，透传给 `MulticaConnector` 的 `configPath`；共享的 `test/helpers.ts` 新增 `hermeticMultica()`（已绑定的替身客户端加一个本机不存在的配置路径），所有应用真实插件的测试（plugin、activity、integration、source）默认都注入它。文档同步：DETAIL、使用指南、两份 README、SOURCES。
> 1. **验证**：三条断言先红后绿——模板写 `true` 且 schema 默认 `true`；首次安装时 Multica 卡片为开、没装 CLI 时挂起并提示安装；卡片启动读一次配置、保存设置不动卡片、关→开再读一次。全量第一遍暴露两处仍读本机真实 Multica 的测试（集成测试没注入隔离依赖时卡片直接 `running`；打包脚本用例把「本机选择」定义成与模板相反），都已改为隔离并更新断言。三包测试 435 项通过；把 `HOME` 指到空目录再跑 dsh-vega 的 186 项照样全过、空目录里没有新增文件；打包清单 109 个文件，默认配置校验通过（本机配置已与默认一致）；合规门禁 14/14；隔离演练通过（演练配置里 `multicaEnabled: false`）。
> 2. **没做的**：没有在没装 Multica CLI 的真实机器上启动一次；版本仍是 0.8.1，未发版；本机桌面版的卡片开关早已存为开，默认值变化对本机运行态没有影响。

> **2026-12-28 19:55 Multica 连接器不再在重启后以「未绑定」启动（用户选择：改代码，并把本机配置的 `multicaEnabled` 设为 true；提 PR 不合并）**：用户发现 Multica 卡片「运行一会就报错」，点「重新检测」才恢复，期间一条通知延后。查实：卡片开关存在 `connector-enabled:v1`（multica 为开），插件配置里的种子 `multicaEnabled` 却是 false；`createConnectorCatalog` 启动时只按种子决定是否读取 Multica 登录，于是注册占位连接器（分区 `multica:unbound`），运行时又让卡片开关优先把它启用，预检拿本机配置与占位分区比对必然不等，报出误导性的「属于另一个账号」并挂起，收件箱停摆直到重新检测。今天每次重新组合插件（15:40、16:40、17:20、18:58）都复现；用户 19:26 重新检测后，19:27:03 补收了那条通知。分支 `fix/connector-bind-on-start`：目录建好后，对「种子为关、卡片开关为开、仍是占位」的 GitLab/Multica 执行一次现有的 `rebind`（种子为开的通道不重复读取，CLI 不跑第二次）；未绑定占位的预检文案改为「本机已登录，但连接器尚未绑定账号，请重新检测」。本机 `dist/cordis.patch.yml` 的 `multicaEnabled` 已按用户选择改为 true（重建时 `bundle-patch.mjs` 会保留；`npm pack` 的默认配置校验会因此按设计失败，打包前需先 `--defaults`）。
> 1. **验证**：两条新用例先红后绿——存储开关为开、种子为关时目录重建后已绑定且就绪、不再报另一个账号；种子为开的通道仍只构建一次客户端。三包测试 435 项通过；打包清单 109 个文件；合规门禁 14/14。桌面版分别在本机配置为 false 和 true 时各重新组合一次，Multica 都直接进入运行中、分区为真实哈希（19:49 的两次检测），说明代码修复单独有效。
> 2. **没做的**：没有等到真实的下一次 DSH 重启再观察；GitLab 的同类启动路径一并修正，但没有在真实 glab 上验证。

> **2026-12-28 17:20 交接出的新会话不再继承发起会话的模型（用户选择：Vega 不指定模型，也不加设置项）**：用户发现 Vega 交接出来的评审会话（`vega_handoff`）一出生就记录了 `model/selection = glm-5.3-flash`，没有用 DSH 的默认主模型（本机为 `thudm/glm-5.4`），只好手动改回。原因有两层：`HandoffService.executeHandoff` 有意把发起会话的模型传给新会话（`model: source.model`），适配层再对宿主 Agent 调 `model.select(...)`；而 Vega 对话自 12/23 起被手动选成 flash，宿主义把每个会话钉在它上次实际用的模型上，于是 flash 被带进了交接会话。`vega_task` 开的任务会话本来就不带模型，不受影响。分支 `fix/handoff-default-model`：核心层不再传 `model`，`HandoffResult` 去掉 `model`，契约 `CreateVisibleSessionInput` 删掉 `model` 字段，适配层删掉选模型的代码，`vega_handoff` 的说明改为「新会话继承目录，运行在宿主默认模型上」。新会话因此走宿主自己的规则：第一次请求用 DSH「设置 → 模型」里的默认模型，之后钉在该模型上。
> 1. **验证**：`handoff.test.ts`、`adapter.test.ts` 先红后绿——源会话有模型但交接不带、宿主 Agent 的 `select` 从未被调用、工具结果不再报告模型；三包测试 434 项通过；打包清单 109 个文件；合规门禁 14/14。
> 2. **没做的**：没有在真实宿主上走一次完整的 `vega_handoff`（它只能在用户亲自输入的那一轮里触发），隔离演练覆盖的是 `vega_task` 路径；Vega 对话自身的模型没动（仍是 flash），要换需在它的输入框里选一次，注意宿主会把那次选择顺手存成全局默认。

> **2026-12-28 16:25 对话头部入口改为「Vega」并显示插件图标（用户选择：与现有插件图标一致；验证后直接提 PR，不合并）**：用户反馈对话头部的按钮写着「活动」，而且在背景皮肤下成了纯黑圆块。原因：按钮用主文字色（`--dsw-alias-label-primary`）填实一个圆盘当图标底；第三方背景皮肤插件会把 `--dsw-alias-bg-base`、`--dsw-alias-bg-layer-1/2/3` 改写成 6%/16%/24%/34% 的半透明层，并把 `body`、`#root` 的背景设为透明，文字色不变，圆盘于是裸露成黑饼。分支 `fix/vega-header-button`：`Icon` 改为渲染包内 `icon.svg` 本身——`scripts/bundle-client.mjs` 在构建时把原文注入 `PLUGIN_ICON`，以 data URL 图片显示，不读任何主题令牌；按钮文字改为 `t('name')`（Vega），可访问名称以「Vega 活动」开头，有待决定事项时附数量；圆盘样式 `.vg-star` 改为只定尺寸的 `.vg-logo`，对话头部、活动抽屉标题、钉钉连接页和侧栏入口四处一致。活动抽屉的标题仍是「活动」。
> 1. **验证**：`test/icon.test.ts` 先红后绿，守护打包进来的图标与 `icon.svg` 逐字一致、按钮文字、圆盘不再填底色；三包测试 435 项通过；打包清单 109 个文件；真实 0.4.0-rc.1 宿主隔离演练通过，并在隔离实例上按浅色、深色和模拟皮肤（复刻皮肤插件对 `#root` 的令牌覆盖）三种状态截图核对：模拟皮肤下旧按钮的圆盘背景为 `rgb(15, 17, 21)`，新图标盒子的背景透明。
> 2. **没做的**：没有在用户的真实桌面窗口和真实皮肤插件里看效果，只模拟了令牌覆盖；侧栏入口在选中态不会随宿主变色（图标是固定色）；版本号未动。

> **2026-12-28 15:50 兼容 DSH 0.4.0-rc.1（用户确认：完整方案执行，只支持 0.4.0-rc.1 及以后）**：桌面版升到 0.4.0-rc.1 后，Vega 0.8.0 因 `engines.dsh: ^0.3.0-rc.4` 被整体拒绝（`incompatible-version`），侧栏里没有 Vega。分支 `fix/dsh-0.4-compat`（自 `main` 的 `a7b57d9`）上两个提交：兼容修复，以及按用户要求升到 0.8.1 的发版提交；已推送并开 PR，**没有合并主干，没有打标签，没有发布**。
> 1. **依赖声明**：`engines.dsh` 改为 `^0.4.0-rc.1`（下界照抄运行版本；用宿主自带的 semver 实测，`^0.4.0` 不接受 rc.1）；10 个 peer 和 14 个开发依赖对齐 0.4.0-rc.1；`cordis`、`schemastery` 升到 `~4.3.0`、`~3.21.0`（0.4.0-rc.1 的包这样要求，否则 `npm install` 报 ERESOLVE）。锁文件按公共源重新生成；布局随新版 npm 变化，DSH 包现在装在 `packages/dsh-vega/node_modules/` 下。
> 2. **源码两处**：`ports.ts` 的消息来源声明迁到 `@deepseek-ai/dsh-llm/types`（官方指南 v0.4.0-alpha.3，只影响类型检查）；`dot.ts` 读 `Workspace.path` 的地方改为 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`（指南 v0.4.0-alpha.1 删除了 `path`，此前会让「专属工作区旧标题迁移」静默跳过，不报错）。做法是先让测试替身忠于新形态（工作区视图上没有 `path`），确认标题迁移那条用例失败，再修。`dot.ts`、`ports.ts`、`observer.ts` 头注释里引用的宿主行号按 0.4.0-rc.1 逐条重新定位。
> 3. **逐项核对**：升级指南从 v0.3.0-rc.4 到 v0.4.0-alpha.3 共 41 项，只有上面两项涉及 Vega。会话创建、凭据、子进程、存储域、工具注册与事件、模型调用、工作区挂接，以及客户端的插槽、服务、CSS 变量，都对照 0.4.0-rc.1 实装源码确认未变。
> 4. **验证**：全工作区 **432 项（82 + 1 跳过 / 167 / 182）**，0 失败；跳过的是私有词根扫描（本机没有 `hygiene.roots.json`）。示例和打包清单校验通过（109 个文件）。隔离演练在打包版 0.4.0-rc.1 宿主上通过（15:42:52–15:43:12，宿主 stderr 为空）。无头浏览器打开保留的演练现场截图：侧栏的 Vega 入口与工作区、对话头部的活动头像、外部事件的折叠行、活动抽屉和任务卡都正常（浅色主题）。桌面版重新启用后 `vega_status`：运行中，钉钉监听就绪，Vega 对话仍是原来的会话，活动入口已连上。
> 5. **重新启用**：启动时被拒的包不会进组合，按行 ID 启用会报 `unknown-plugin`；对包本身执行一次启用（`set_bundle dsh-vega`）即生效，无需重启。加载后一分钟内补收了离线期间的事件（22 条入库、8 条投递）。Multica 连接器提示本机登录的账号与连接器绑定的账号不一致，处于暂停，与本轮改动无关，待用户在卡片上处理。
> 6. **没做的**：没有验证 Node 22.16.0（本机只有 Node 24，等 CI 首跑）；没有看深色主题，也没有看用户真实桌面窗口里的显示；`dsh-paste-spill`、`dsh-ops` 两个第三方插件因同类原因被拒，未处理；`ports-spawn.test.ts` 有一条用例的时序余量只有 100 毫秒，冷启动偶发失败，属既有问题，未改。
> 7. **回退**：主检出目前停在 `fix/dsh-0.4-compat`（桌面版链接的就是这里）；PR 合并后切回 `main` 并拉取。要撤掉这次兼容，切回 `main`，`npm ci`，重新构建，再重启 DSH。

> **2026-12-25 17:45 全仓开源合规审计（基于公开基线 `425749e` 的分支 `chore/open-source-audit`，未推送）**：按任务书清理了协议、包清单、文档、源码残留、CI 与门禁五个方面。用户的三个决定：① 协议保持 MIT，版权行写 `Copyright (c) 2026 DamonYanglong`；② `一期/` 从主线删除，归档在 `chore/archive-phase-one` 分支（两处文件树一致）；③ Multica 个人收件箱跟随 Multica 卡片。
> 1. **协议与包清单**：根 `LICENSE` 的版权行由旧项目名改为作者，三个包下各放一份逐字节相同的副本，打包清单因此带上了协议。新增 `THIRD_PARTY_LICENSES.md`：直接依赖除 `typescript`（Apache-2.0，仅构建工具）外都是 MIT。根目录和三个包的清单补了 `author`、`homepage`、`repository`、`bugs`；`author` 只写名字，因为合规门禁会拒绝非示例域名的邮箱。`dsh-vega` 的 10 个宿主包依赖范围从写死 `0.3.0-rc.4` 放宽到 `^0.3.0-rc.4`，锁文件只改了这 10 行。`.gitignore` 去掉旧项目名的构建目录规则，加了 `*.tgz`。
> 2. **行为变化（Multica）**：`multicaInboxEnabled` 不再有默认值，随包的默认配置里也不再带这一行。Multica 渠道开启时个人收件箱默认开启，只有显式写 `false` 才单独关闭，派工跟踪保留。此前随包默认是 `false`，所以已有安装升级后，开着 Multica 渠道的会开始收到个人通知。要单关收件箱，应写在宿主的插件配置里；写在本机从源码构建的 `dist/cordis.patch.yml` 里会在下次构建时被还原。
> 3. **删掉的残留**：活动面板里旧的手工分流（两个组件、17 个无人读取的字典键、恒为空的 `inbox` 字段、恒报过期的 `deliver` / `ignore` 动作）；设置保存时的 `gitlabEnabled` 参数，旧版本存下的值仍作为 GitLab 卡片的初始状态；两个无人引用的导出。新增一项测试锁定中英文字典键完全对称。
> 4. **文档**：13 份文档对照现行代码逐篇修正（版本号、合并窗口与上下文条数等数字、切流前的操作描述、Multica 收件箱的新规则）；两份 README 补了开源协议、贡献指引和一期归档说明。本地链接 50 个全部有效，修复前有 21 个死链。
> 5. **CI 与门禁**：新增 `.github/workflows/ci.yml`（Node 22.16.0 与 24.x 上依次安装、构建、测试、示例、校验打包清单）和 `CONTRIBUTING.md`。合规门禁新增两项：根协议与各包协议逐字节一致且版权行正确；所有 Markdown 的本地链接必须存在。源码中文行数配额按清理后的实际行数收紧（活动面板 18 → 12，示例 13 → 11，内核安全模块 3 → 2）。
> 6. **验收**：冷构建后三包测试 **432 项（83 + 167 + 182）**，0 失败 0 跳过，词根扫描实际执行并通过（对照公开基线是 425 项）。打包清单 109 个文件，六个必备文件齐全，没有测试文件和 `.ts` 实现源码，有 17 个 `.d.ts` 类型声明。隔离演练 17:42 通过，无残留进程。**未验证：Node 22.16.0，本机只有 Node 24，要等 CI 第一次运行。没有 push，没有合并 `main`，桌面版没有更新。**
> 7. **没做的**：`RouteDecision` 里四个既无生产者也无消费者的分支类型；只在类型声明里被引用的约 80 个导出类型；脚本里的用户可见中文提示（门禁目前只约束 `src` 下的 TS 文件）。三个包仍是 `private: true`，要发到 npm 需去掉。

> **2026-12-25 09:05 群白名单（用户要接一个内部上线系统的"部署完成"通知，代码不进本仓库；方向是"不能有过滤规则，做成通用模式，简单的群白名单就可以"）**：提交 `4c6e917`（代码与测试）、`0f8b8ec`（文档），未推送。**桌面版还没装，等用户确认。**
> 1. **做法**：该通知只出现在一个钉钉群里（机器人发的纯文本），没有回调。不做任何内容或发送者过滤，只用群白名单：连接页「群聊普通消息 → 选择群」就是白名单，所选群里的每条普通消息原样进入 Vega，由路由器判断交给哪个会话（与某个进行中的任务相关就交给它，否则交给 Vega 对话）。@我 和单聊不变。
> 2. **顺带发现并修掉的回归**：「选择群」「排除群」的过滤自切流（`8dfeb10`）起没有生效。界面收集了范围，宿主也传给了连接器（`listen.groupFilterMode` / `groupFilterIds`），但连接器里读它的代码和测试在那次提交里被删了：只要开了群聊普通消息，订阅的就是全部群，所有群的普通消息都进洞见。用户当时的选择是"只收单聊和 @我"，所以没有实际影响。现在过滤在连接器进内核前统一做一次，实时、断点补收、兼容模式回填三条路都经过它。
> 3. **行为变化**：① 白名单群的普通消息从旁听事件（`ambient`）变成直接事件（`direct`），会唤醒会话、消耗模型；② 断线或重启后的补收按同一范围生效，白名单群里停机期间的普通消息也会补进 Vega，与 @我 的补收一致；③ 兼容模式 `listen.groups` 里的群同样算白名单，普通消息现在会进入 Vega，此前只做旁听；④ 订阅的仍是"全部群"这条事件流，范围外的群在连接器里丢弃，不写台账、不进索引、不给模型看，所以账号仍需有全部群的订阅权限，与之前的「排除群」相同。
> 4. **验证**：新增 3 项测试（连接器的范围过滤与白名单标记、信封往返、插件层端到端），全工作区 **473 项（106 + 174 + 193）**，0 失败。端到端用假 CLI 走完整条路：连接页选「选择群」→ 未选群里的 @我 照常送达 → 未选群的普通告警不留台账 → 会话在白名单群发消息并登记 → 机器人发的上线通知带着 `listed` 标记回到该会话。做过反向确认：去掉修复后，端到端测试在"告警不该留台账"处失败。隔离演练 09:03 通过；演练走的是 @我 那条路，白名单只有单测和端到端覆盖。合规门禁 11 项通过。**真实钉钉上的效果还没看到。**
> 5. **桌面版（待用户确认后再做）**：主检出 `feat/dsh-phase2` 在 `f4a4c2e`，与重构分支是线性历史，可快进；做法同 12-24 20:55 记录第 4 条（快进后在主检出重建，`~/.dsh` 不动，⌘Q 生效）。装完后由用户自己操作：活动 → 钉钉连接 → 更改范围 → 勾选「群聊普通消息」→ 选「选择群」→ 勾选那个上线通知群 → 保存。
> 6. **一处过时的文档说法已改**：使用指南和详设原来写"任何群内精确引用本账号已登记出站消息的回复仍会回到原任务会话"。切流后这对旁听的普通群消息已不成立（旁听事件不路由），现在只在白名单群里成立，文档按现状改了。这条变化不在 12-24 19:16 记录第 5 条的清单里，**用户还不知道**。
> 7. **文档**：使用指南（选项表、费用说明、两条常见问题）、DETAIL（"管理钉钉连接"一条、`listen.groups` 配置行）、ACTIVITY 与 OBSERVATION（路由小节各一句）、HARNESS_GUIDE（第 9 节与演练清单）、ARCHITECTURE_BLUEPRINT（关注级别一行）。连接页新增三种范围的说明文字（中英文）。
> 8. **没做的**：外部插件机制（登记服务、MCP 回执进连接器等）仍搁置，等白名单试用结果；连接器默认开还是默认关仍待用户决定（见 12-24 20:55 记录第 6 条）。

> **2026-12-24 20:55 连接器开关放到卡片上（用户提出"按可插拔设计，插入的连接器都应自动支持渲染或打开"后的实现）**：起因是用户问 Multica 为什么停用、要一个开关，而设置页只有 GitLab 一个下拉，Multica 只能改配置文件。提交 `97151bc`（代码与测试）、`f4a4c2e`（文档），未推送。
> 1. **做法**：连接器目录给每张卡片加 `switchable` 标记（不在 `fixed` 名单里的都是 `true`，钉钉除外）；卡片据此渲染「开启/关闭」，走面板原有的 `toggle` 命令；选择由内核存在 `connector-enabled:v1`，重启后保持，优先于初始值。以后登记进来的连接器自动得到卡片和开关，不需要为它写界面。
> 2. **去掉的**：设置表单里的「GitLab 通知」下拉，以及保存设置时联动切换 GitLab 的那段插件代码。留着它，保存一次设置就会把用户在卡片上关掉的渠道重新打开。旧设置里保存的 `gitlabEnabled`、插件配置的 `gitlabEnabled` / `multicaEnabled` 只在卡片上没有记录时作为初始值。
> 3. **验证**：新增 3 项测试（卡片的开关按钮与宿主字典、目录的标记与 Multica 开启/关闭、插件里"保存设置不切换连接器，卡片开关才切换"），全工作区 **470 项（106 + 172 + 192）**，0 失败。第三项做过反向确认：把删掉的联动代码放回去，它如预期失败。隔离演练 20:52 通过。**卡片上的开关在真实界面上还没看到，要用户重启后确认。**
> 4. **桌面版**：主检出的 `feat/dsh-phase2` 从 `14e7c49` 快进到 `f4a4c2e`，20:54:38 在主检出重新构建；`~/.dsh` 没有改动，存储格式没有变化（开关用的 `connector-enabled:v1` 是原有的键）。要完全退出（⌘Q）再打开才生效。回退：主检出退回 `14e7c49`，重新构建，重启 DSH。另：19:47 记录第 8 条的两处修复，用户 20:23 重启后的截图里已确认生效（徽标是中文，GitLab 就绪、运行中）。
> 5. **用户重启后会看到**：设置页少了「GitLab 通知」下拉；钉钉卡片只有「重新检测」，GitLab 和 Multica 卡片各多一个按钮（已开启的显示「关闭」，停用的显示「开启」）。Multica 默认关闭，要用户在它的卡片上点一次「开启」。
> 6. **待用户决定（没有替他定）：连接器默认开还是默认关。** 用户说"插入的连接器都应该自动支持渲染或者自动打开"，我追问过默认状态，用户没有选，所以默认状态保持现状（GitLab 跟随已保存的开关或配置，Multica 默认关）。改成默认开启的代价：每次启动都会读本机各工具的登录（现在只有开了才读）；没装某个工具的用户首次启动会在 Vega 对话里收到一条"需要安装"的提醒（每个问题只提醒一次，可在卡片上关掉）。改动量小（目录里的初始值），等用户一句话。
> 7. **没做的**：Multica 个人收件箱（`multicaInboxEnabled`）仍是只能改配置文件的项，卡片开关管的是渠道本身；目录里 GitLab、Multica"读本机登录并重建连接器"仍是各写一支的分支（`clientOf` / `rebind`），新增一个需要登录的连接器时要在这里加一支，卡片和开关是自动的，账号读取不是。
> 8. **文档**：使用指南新增"开启 GitLab、Multica 等其他连接器"一节和两条常见问题（此前使用指南和详设都没写过设置页和 GitLab 渠道怎么开）；DETAIL 新增"连接器卡片与开关"一节和 `gitlabEnabled` 配置行；HARNESS_GUIDE 第 9 节、ARCHITECTURE_BLUEPRINT 两处各补了一句。

> **2026-12-24 19:47 委派任务的登记（用户决定后的实现；含 20:00 的桌面版试用和 20:13 的两处修复）**：19:16 记录第 4 条里待用户决定的事项，用户选择 (b)：**由 Vega 按本人指令开出的任务，任务会话在被委派的那一轮里发出的消息照常登记**。提交 `f597abe`，未推送。
> 1. **做法**：`vega_task` 执行时核对 Vega 对话当前回合里本人的消息（`currentOwner`），`vega_tasks` 续办本来就核对本人的回复；核对通过，就在交给任务会话的指令首行写 `[VEGA TASK owner-instruction]`。`sessionOwnerTurn` 在任务会话（`tasks` 表里有行）里把以该标记开头的 Vega 消息认作本人回合。
> 2. **不算的**：任务会话里被回信唤醒的回合（本人亲自在那个会话发言的除外）；Vega 对话被外部消息唤醒时开出的任务；标记之后回合里又进来的其他消息（插话进来的外部消息等）。
> 3. **验证**：新增 3 项单测（本人回合判定、`vega_task` 的标记、整条链路从 `vega_task` 到绑定），全工作区 464 项（106 + 172 + 186），0 失败。隔离演练加了委派一段，真机 19:44、19:46 两次通过，宿主 stderr 为空。**续办那一步只有单测覆盖，真机演练走的是开任务那一步。**
> 4. **可见变化**：任务会话的第一条消息和续办消息，首行多了这行英文标记。
> 5. **同类但没改的一处**：`vega_handoff` 开出的可见会话，它被交接的第一轮仍不登记。要接的话在 `createVisibleSession` 一侧改。
> 6. **文档**：随包的 DETAIL（"登记"一段与路由表）、HARNESS_GUIDE（"Owner turns" 与第 11 节）、SECURITY、SOURCES、ISOLATED 已对齐。
> 7. **桌面版试用（20:00，用户确认后做的）**：主检出的 `feat/dsh-phase2` 从 `8f9f348` 快进到 `96cca2d`，并在主检出里重新构建；desktop profile 的链接不变（指向主检出），`~/.dsh` 下没有改动，两个提交之间也没有改存储格式。回退：主检出退回 `8f9f348`，重新构建，再重启 DSH。更正 19:16 记录第 8 条：真实桌面 profile 链接的主检出从 17:20 起已是统一管线的构建，不是重构前的旧版；重构前的旧版只在 Git 历史里。
> 8. **桌面版试用中发现并修复的两处（20:13，提交 `292df1c`、`086118e`）**：① 设置页连接器卡片的徽标显示的是键名（`connStatus.misconfigured · connState.suspended`）。宿主的翻译表只认"扁平键名 → 字符串"，卡片把状态和提示用途写成了嵌套对象。已改成带点的扁平键名。此前的单测用的是原样返回键名的假 `t()`，现在按宿主的查找方式读字典，并拒绝嵌套条目。② 在设置页打开 GitLab 开关后，连接器报"已登录为某账号，但绑定到 @"并暂停，重启才恢复。原因是连接器目录只在"建目录时开关已开"的情况下才去读 `glab` 的登录；现在开关打开或重新检测时都会读，连接器没有账号时提示语写"no account"。全工作区 467 项（106 + 172 + 189），0 失败；隔离演练 20:12 通过。这两处在真实界面上的效果还没看到，要用户重启后确认。

> **2026-12-24 19:16 收口续记（含 19:22 在提交后 HEAD 上的复跑；按"三步"指令，另一会话）**：下一条 17:15 的记录出自并行会话，其测试数有误，以本条为准。两条记录都不代表已推送。
> 1. **提交**（`refactor/pluggable-multi-harness`，未推送）：`744f080` 测试脱敏 → `4044147` 洞见、汇报与知识检索下沉内核 → `8dfeb10` 宿主切到统一管线并删除旧路由 → `8fb4660` 删除 `routes/match.ts` 与内核旧孤岛、契约按层归位、连接器源层契约迁到 `packages/connectors/src/shared/sourceContracts.ts`、宿主契约瘦身与无效配置清理 → `66947f2` `packages/dsh-vega/src/**/*.ts` 纳入英文门禁（含 `dot.ts` 人设与工具描述）→ `fb6fe21` 可复现的隔离演练 → `b84df08` 设置页连接器卡片逐条展示安装/登录提示并各自可复制 → `91bc033` JSONL 关注用例 → 本条所在的文档提交。并行会话的提交：`85b3112`、`8f9f348`（今天 17:20 之前）。两个会话共用同一工作树，编辑前先重读。
> 2. **测试数更正**：17:15 记录的"488 项（172 + 141 + 175）"里内核数不对。`91bc033` 上实测全工作区 `npm run build && npm test`：`@vega/core` 106、`@vega/connectors` 172、`dsh-vega` 183，合计 **461**，0 失败。19:22 在提交后的 HEAD（`41c4a32`）复跑，结果相同。
> 3. **隔离闭环（可复现）**：先 `npm run build`，再 `node packages/dsh-vega/scripts/isolated-drill.mjs`，在打包版 DSH 0.3.0-rc.5 上约 15 秒走完"连接器采集事件 → UnifiedEventPipeline → ModelTopicRouter → 携带 `[VEGA INBOUND]` 与 origin 坐标投递到目标会话"，并读回台账、绑定和会话事件。现行脚本当天四次通过（18:56、19:03、19:03，以及 19:22 在提交后的 HEAD `41c4a32` 上），证据摘录见 [ISOLATED.md](../packages/dsh-vega/docs/ISOLATED.md)。17:15 记录里的 `/tmp/dsh-vega-iso-e2e` 目录已不存在，无法复核，以本脚本为准。
> 4. **演练落实的两条设计规则**（初版演练因此失败，不是故障）：① 只有**本人回合**里的发送才建立绑定；② 没有 @我的**普通群消息是 `ambient`**，只进洞见引擎、不路由，它的台账行按现有测试约定停在 `reserved`。
>    **规则①是切流带来的行为变化，需要用户决定。** 连接器自 12-23（`d0c6d4d`）起就带这条规则，但切流前宿主走旧路径，任何会话的前台发送都会登记；`8dfeb10` 把它接到宿主上之后，由 Vega 对话委派的任务会话发出的消息不再登记，回信只能靠路由器按话题内容找回。12-19 验证过的"任务会话发钉钉 → 回信回到该会话"因此不再有保证，现在也没有测试覆盖这条路径。可选处理：(a) 保持现状，在任务指令里写明任务会话的发送不会被跟踪；(b) 把"本人在 Vega 对话回合里用 `vega_task` 委派"视为授权，任务会话首轮里的发送允许登记；(c) 任务会话对外发送一律回到原会话由本人确认。本轮没有改动，等用户选择。**用户随后选择 (b)，已实现，见上方 19:47 的记录。**
> 5. **切流时停用或删除的能力**（尚未逐项请用户确认是否接受）：话题复核开关 `topicReview`；Multica 历史提及恢复 `multicaRecovery`；`vega_waiting` 的 `decision` 动作；`observation.focus`；限时全群观察（`observation.until`）与打包脚本的试用安装模式；未匹配事件的手工分流与忽略（现在进入 Vega 对话）；Multica 工单绑定的暂停与恢复；回信转达到 Vega 对话（`dot.relay`）；静默发送者名单 `silentSenders`；续问窗口 `followupWindowMs` 与账本保留期 `retentionMs`（内核固定为绑定 24 小时、台账 7 天）；话题路由开关 `topicRouting`；旧投递渲染器 `renderDelivery`、`topicTimeline`、`formatBeijing`。
> 6. **文档**：按现行实现改了 [HARNESS_GUIDE](HARNESS_GUIDE.md)（新增"连接器"一节与演练清单项）、[SOURCES](SOURCES.md)（原先引用的 `sources-demo.mjs` 已随 `8dfeb10` 删除；`vega_watch`、`SourceAdapter` 改为 `vega_waiting follow` 与 `EventConnector`）、随包发布的 [DETAIL](../packages/dsh-vega/docs/DETAIL.md)（"回信怎样回到工作会话"重写，去掉待确认列表）、OBSERVATION.md（已于 2026-12-25 移除）当时覆盖的路由小节、README 与 DESIGN 的指向说明。**只做了部分对齐**：ACTIVITY、INSIGHTS、OBSERVATION 的观察统计部分和使用指南仍含 12-19/12-20 的描述（全群观察、多个候选等），未按现行代码逐条复核。
> 7. **一次需要知情的安全事件**：较早一轮插件测试用了裸 `dwsCommand`，`resolveDwsCommand` 回退到真实的 `/opt/homebrew/bin/dws`，真实执行了只读命令（`--version`、`profile list`、`contact user get-self`）和一次约 1–2 秒的 `dws event consume` 订阅。没有发送消息，也没有写入任何内容。假宿主此后拒绝测试目录之外的一切程序。
> 8. **未验证**：设置页卡片在真实界面的显示（只有基于构建产物的单测）；真实模型下的路由质量（演练用按脚本回答的模型替身）；真实钉钉往来；委派任务的回信路径（开任务一步已由演练验证，见 19:47 的记录；续办一步未在真机验证）。真实桌面 profile 仍是旧构建，本轮没有改动。（这一句有误，见 19:47 记录第 7 条的更正。）
> 9. **仍可清理的遗留**：钉钉源层的限时全群观察残留（`listen.allGroupsUntil`、`observationEnd`、`prepareObservation`、`enableBatches`、`DingTalkConnectorOptions.hooks`）；`client/observation.js` 的试用窗口分支；使用指南"单聊按话题跟进"里的时序细节；以及第 6 条列出的未复核文档。

> **2026-12-24 17:15 多宿主可插拔架构重构收口完成（已切流并端到端实测通过）**：按 [ARCHITECTURE_BLUEPRINT.md](ARCHITECTURE_BLUEPRINT.md) 完成全部 5 个阶段与真机隔离闭环收口：
> 1. **三包正式并轨运行**：`@vega/core`（零宿主与渠道依赖，含统一管线、100% 快速模型话题路由、标签卡后台增量构建与按需刷新、旁听群洞察与早报、本地知识检索、会话交接、便携工具集与预检医生，`LEGACY_CORE_ISLAND` 已清零）、`@vega/connectors`（`dingtalk`、`gitlab`、`multica`、`jsonl` 四大标准 `EventConnector`）、`dsh-vega`（`plugin.ts` 已正式切至 `createUnifiedStack` + `VegaRuntime` 实时流，旧 `legacy` 双轨路由与 `routes/match.ts` 已彻底删除，内嵌双包自包含打包）。
> 2. **切流边界与真机契约修复**：补齐 `TopicProfile` 后台刷新器与已结会话新增回合重开判定、`activeThread` 按 `connector + thread.id` 严格隔离、`knownPeer` 精确匹配对端、路由默认超时 `25s`、`vega_waiting(follow)` 外部对象订阅、旧版 `vega.json` `topic-profile:v2` 标签卡迁移、设置页保存联动刷新连接器健康卡片、单进程共享同一 `vega` 存储域句柄（消除真机 `DomainError: domain 'vega' is already open`），以及对接真实 DSH v4 `sessionQuery.observeSession`（`[Symbol.dispose]`、`data.message.content`、JSON 字符串工具参数解析）。
> 3. **验证证据**：① 全工作区 `npm test` **488 项单测 100% 通过**（`@vega/connectors` 172 + `@vega/core` 141 + `dsh-vega` 175），含 20 个维护者私有敏感词根的 `repo-hygiene.test.ts` 开源合规门禁 `0` 违规；② 真实打包版 `DeepSeek Harness.app` 隔离实例（`DSH_HOME=/tmp/dsh-vega-iso-e2e`）端到端闭环实测通过：工作会话发信 → 实时 `@我` 回复进入 `DingTalkConnector` → `UnifiedEventPipeline` → `ModelTopicRouter` 核验原文证据命中该工作会话 → 投递英文 `[VEGA INBOUND]` + 完整 `ORIGIN` 坐标 JSON 并唤醒工作会话完成第 2 轮总结，`stderr` 零报错；③ 本机存量 `~/.dsh/storages/vega.json` 只读迁移预演 100% 通过（18 张既有 `topic-profile:v2` 标签卡与模型/连接设置无损保留）。
> 4. **开源发布前唯一注意事项**：当前工作树与源码已 100% 脱敏，但早期 Git 历史提交及部分历史 commit author 邮箱仍含内部信息；对外推送到公开 GitHub 仓库前请先执行孤儿分支压缩（squash / orphan branch）或 `git filter-repo` 清洗历史提交。

> **2026-12-20 统一查询版**：原 `vega_briefing` 只读单项导致「你的信息里是没有这些报警的信息吗？」在读取前失败。新版保留精确编号追问；普通提问由主会话模型选择只读检索工具并可按关联查证，旧工具遇到非编号句式也转入真实检索。本人桌面 RPC 回合之外不授予正文查询权；没有再写入全量聊天。主会话有近期汇报目录，不能只查 `vega_status` 判断报警有无。已生成的摘要/汇报可在原保留期内读；重载后旧的群聊预览不能复原，不回拉历史。详见试用与数据边界（INSIGHTS.md，已于 2026-12-25 移除）。

> **2026-12-20 主对话汇报**：用户明确不要输入框旁的可点击汇总。已删除底栏，改用 `conversation.chat.turnTail`，按主会话已完成回合的编号和结束事件序号定位。原 08:00 夜报已生成 1 份、7 项的主对话早报。它不是伪造的用户或助手发言；不使用 `appendPluginRecord`，不唤醒有工具的 Agent。`vega_briefing` 只读本人追问的对应单项。验收要区分 `briefings.morningPublished`、`requested`、`morningVisible` 和实际用户确认。详情见主对话汇报（INSIGHTS.md，已于 2026-12-25 移除）。

> **最新纠正**：本期不实现正文脱敏。只预留未挂载的 `HostPorts.transformGroupText`，不要恢复姓名、编号、链接、凭据、联系方式、引用或转发等内容过滤。长度、观察授权、去重、回源与无工具分析的边界不变。仅使用当前事件的正文，不补拉历史。

> **消息动态（2026-12-19 晚）**：用户随后确认把本轮新增普通群聊用于当前模型的无工具批量摘要、重要提醒、待办建议和夜报。不是把原文注入常驻对话。参考动态说明（INSIGHTS.md，已于 2026-12-25 移除）和观察说明（OBSERVATION.md，已于 2026-12-25 移除）。截止仍为 2026-12-20 20:12:15（北京时间）。只检查状态数字；不回读历史、不代用户回复、不自动执行或创建业务任务，不续期、不重建订阅、不执行全局退订。重建保留本机窗口；不要清空 dist。分发包默认关闭全群和分析。

> **续交接（2026-12-19，对话优先版）**：用户指出不要先显示管理面板。现在侧栏 `vega-chat` 直达常驻对话，只有主对话顶部有 `vega-activity` 头像，活动抽屉按任务展示时间线与决策。已实现等待跨回合、回复续办及主动回传。先看 [试用与验收](ACTIVITY.md)。下文为 17:55 的交接基线，不要按旧步骤重装或向同事发测试消息。尚未目视验收深浅色、真实模型、真实钉钉闭环或冷启动。

> 写于 2026-12-19 17:55（北京时间），由 DSH 会话 "lead" 转出。新会话接手时**先通读本文件**；需要细节再读
> `docs/DESIGN.md`（决策与进度）、`packages/dsh-vega/docs/DETAIL.md`（插件说明与配置）、`packages/dsh-vega/docs/ISOLATED.md`（验证记录与复现步骤）。
> 调研、方案与截图在 DSH 工作区：`/Users/demo-owner/Documents/deepseek-harness/default-workspace/dot-research/`
> （`plan-dot-in-dsh.md` 方案与执行记录、`plan-dot-interaction.md` Dot 交互对齐方案、`codex-dot.md` Codex Dot 调研、
> `dsh-capabilities.md` DSH 插件能力地图、`vega-phase1-review.md` 一期复盘、`spike-dws.md` DWS 真实契约、`screens/01~07*.png`）。

## 1. 一句话

Vega 是一个 DSH Host 插件 `dsh-vega`（内嵌与宿主无关的 `@vega/core`）：它常驻监听钉钉，把同事的回复送回**发起工作的那个会话**（Dot 式"反馈回到发起会话"），并提供一个常驻的 **Vega 对话**作为入口——你对它说目标，它开任务会话、回收结果、主动向你汇报。目标是做成 Codex/ChatGPT Dot 那样的长期助理。

## 2. 用户已拍板的决策（不要再问）

| 决策 | 结论 |
|---|---|
| 命名 | 项目 Vega；DSH 插件包 `dsh-vega`；ZCode 等其他 harness 以后另行包装（核心与宿主适配分层） |
| 一期范围 | 钉钉回信回源（单聊 + @我 + 指定群）+ Vega 对话入口；默认助手中枢、设置页、Bash 借道、读宿主内部库**不做** |
| 出站登记 | 自动观测会话里 Bash 跑的 `dws chat message send\|reply`（`tools/result`），不提供专用发送工具 |
| 回信 | 回源到发起任务的那个会话，**同时转达**到 Vega 对话；歧义（多个候选）请用户裁决；未匹配低优先级注入 |
| 唤醒行标题 | 用 DSH 内置 `webhook` 来源 → 「收到外部事件」 |
| Dot 的定位 | Dot 只是一个对话入口，其他会话照常存在，不是所有事都经 Dot |
| 对外动作审批 | 先不做（用户："先不用考虑回复的问题，先把收信息并处理这条路径跑了"）；切片 3 再补 |
| 委派任务的登记 | 2026-12-24 用户确认："那也是我发的指令"。由 Vega 按本人指令开出的任务，任务会话在被委派的那一轮（开任务、续办）里发出的消息照常登记；被回信唤醒的回合不算 |
| 验收 | 先用测试数据 mock（假 dws + 假模型 + 隔离 DSH profile）；真实钉钉等用户自己的真实往来，**不给同事发测试消息** |
| 交互对齐 | 按 `plan-dot-interaction.md` 三个切片推进：① Vega 对话（已完成）② Activity 面板 ③ 通知/巡检/审批 |

## 3. 代码地图

```text
/Users/demo-owner/IdeaProjects/vega            分支 feat/dsh-phase2（未推送，main 未动）；一期原型已从主线移除，归档在分支 chore/archive-phase-one
  packages/core          @vega/core  与宿主无关：契约 types.ts、路由 routes/match.ts、账本 ledger.ts、DWS 解析/确认/监听/补收 dws/*、
                                  不可信输入模板 compose.ts、编排 vega.ts（ingest / observeOutbound / 转达 / 任务）
  packages/dsh-vega      DSH bundle：ports.ts（HostPorts 实现：storageDomain / subprocess / 会话唤醒）、observer.ts（tools/result → 出站）、
                                  dot.ts（Vega 对话：创建/置顶/人设/vega_task/任务回传）、plugin.ts（Config 与装配）、index.ts（入口，内嵌 core）、
                                  scripts/bundle-core.mjs（把 core 产物复制进 dist/core）、scripts/cdp-screenshots.mjs（无头浏览器截图）
  docs/DESIGN.md         设计索引、已定决策、契约镜像命令、进度
  docs/HANDOFF.md        本文件
```

契约：`packages/core/src/types.ts` 是 core 与宿主适配层之间唯一的类型契约；`packages/dsh-vega/src/contract.ts` 是它的逐字镜像，由 `test/contract-sync.test.ts` 强制同步。改了契约要重新生成镜像（命令见 `docs/DESIGN.md`）。

## 4. 现在的状态

- **desktop profile 已装着最新版**（`plugin_manager install_bundle` 以 `link:` 方式引用本包目录）。`vega_status`（任何会话可调）返回：`running: true`，监听 `o2o+at` 就绪，`dotSessionId` 有值。
- Vega 对话：`~/.dsh/vega`（工作区「Vega」同名、已置顶），会话标题「Vega」，有人设与 `vega_task` 工具，已说过开场白。
- 测试：`npm test -w @vega/core` 100 项、`npm test -w dsh-vega` 59 项（含"假宿主 + 假 dws + 真实核心"的端到端：`test/integration.test.ts`），全绿。
- 隔离实例（`DSH_HOME=/tmp/dsh-vega-isolated`）已停掉，目录可删。

## 5. 已验证 / 未验证

**已验证（隔离实例 = 真实 DSH Host + 假 dws + 假模型，全部虚构数据）**
- 发送 → `tools/result` 观测 → 四步确认登记 → 同事引用回复 → 以「收到外部事件」唤醒原会话 → 模型总结（`screens/02~04`）
- Vega 对话：说目标 → `vega_task` 开任务会话 → 任务会话发钉钉 → 结果回传 → 回复转达到 Vega 对话（`screens/05~07`）
- 装载到 desktop profile 后：监听真实运行（DWS 侧两条订阅），Vega 对话已建并置顶

**未验证（需要用户参与）**
- 真实钉钉回信的完整闭环（等用户下一次真实往来）
- 真实模型下 Vega 对话的人设效果、`vega_task` 调用质量、任务结果回传后的汇报质量（假模型只按脚本走）
- Host 重启后 Vega 对话的 agent 重建时人设/工具重装（逻辑在 `agent/created`，`installDotAgent`；meta 表的 `dot-agent` 键记录了是否装上，可用来核实）

## 6. 真机踩过的坑（都已修复，改代码时别退回去）

| 坑 | 修复位置 |
|---|---|
| cordis 对未在 `inject` 声明的服务，属性访问会抛 `cannot get property "x" without inject`；`inject` 里的名字一律是激活前置条件 | `plugin.ts` `optionalService()` 用 `ctx.get(name)` |
| DSH Bash 工具注册名是小写 `bash`；核心只认归一化的 `Bash` | `observer.ts` `CORE_BASH_TOOL_NAME` |
| 工作区私有包 `@vega/core` 不能靠 pnpm 解析 | `scripts/bundle-core.mjs` 构建时内嵌到 `dist/core/`，入口优先加载内嵌 |
| 运行时 `zod` 必须与 `dsh-storage-domain` 同版本（4.6.6） | `packages/dsh-vega/package.json` 固定版本 |
| 桌面 Host 的 PATH 不含 Homebrew | `dws.ts` `resolveDwsCommand`：裸名字探测失败再试 `/opt/homebrew/bin/dws`、`/usr/local/bin/dws` |
| access token 只有 2 小时，`profile list` 的 `status: expired` 不是不可用 | `dws.ts` `selectProfile` 接受 `isCurrent` 的 expired 账号 |
| 去重密钥曾"有 credentials 用 credentials，否则域内表"，激活顺序竞态会让密钥漂移 → 补收重投 | `ports.ts` `loadSecret`：域内 `secrets` 表是唯一事实源，credentials 只做镜像 |
| YAML 不展开 `~`，`~/.dsh/vega` 被建到 Host 当前目录下 | `dot.ts` `resolveDotCwd`，配置留空用默认 |
| 复用已记录的 Vega 会话时不建目录 → 工作区注册失败 → 会话不可见 | `dot.ts` `joinWorkspace` 先 `mkdir` |
| `sessionController.create()` 内部就触发 `agent/created`，create 之后再写 dotSession 则人设/工具装不上 | `dot.ts` `createSession` 的 `beforeActivate` 在 create **之前**执行 |
| 空会话不进侧栏列表 | `dot.ts` `introduceDot` 开场白（一次性） |
| 通知行的 `summary` 不要再加"钉钉 · 发言人"前缀（转达/任务结果类） | `ports.ts` `noticeSummary` |

## 7. 下一步（按优先级）

1. **陪用户试用**（真实模型、真实钉钉）：在「Vega」里说一个真目标；在业务会话里发一条真钉钉等回复。发现问题按 §8 的流程修。
2. **切片 2「Activity 面板"**：侧栏面板列出 等待中（等谁 / 话题 / 发起会话 / 已等时长 / 最近回复）、任务（进行中 / 完成 / 需要你）、未关联与歧义事件（低优先级卡片，点击投递或忽略）。Host 侧数据已在 storageDomain（`artifacts` / `tasks` / `deliveries`），需加 Remote 查询方法；Client 侧按 dsh-doc `references/ui-plugin.md` 写 `client.js`，用 `sidebar.panellist` + `main` 面板；操作：打开会话、暂停、解除。
3. **切片 3**：回信到达 toast + 未读；`schedule` 每日巡检送进 Vega 对话；审批补回（对外发送默认需确认，可配置免确认名单）。
4. **M2 多来源**：工单系统（工单号）/ 需求系统（需求 ID）/ 告警系统（服务告警）接入同一管线——出站观测对应工具调用形成凭据，按检查点轮询。**M3**：其余 Dot 能力。

## 8. 操作手册

```sh
cd /Users/demo-owner/IdeaProjects/vega
npm run build && npm test -w @vega/core && npm test -w dsh-vega      # 构建 + 全部测试
# 改契约后重新生成镜像：
{ head -5 packages/dsh-vega/src/contract.ts; cat packages/core/src/types.ts; } > /tmp/c && mv /tmp/c packages/dsh-vega/src/contract.ts
# desktop profile 以 link 引用本包：改了 dist 后用 plugin_manager 把 include:dsh-vega 关一下再开，触发 recomposition（不用重启 DSH）
```

隔离实例复现（真实 Host + 假 dws + 假模型，用于不碰 desktop 的验证与截图）：

```sh
ISO=/tmp/dsh-vega-isolated; mkdir -p $ISO
export DSH_HOME=$ISO FAKE_API_KEY=fake-key FAKE_DWS=$ISO/fake-dws/dws FAKE_DWS_SCENARIO=$ISO/fake-dws/scenario.json FAKE_DWS_LOG=$ISO/fake-dws/calls.log PATH="$ISO/fake-dws:$PATH" ELECTRON_RUN_AS_NODE=1
DWS_BIN="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"   # 打包版自带的 dsh CLI
E="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"
"$E" "$DWS_BIN" plugin --profile web add /Users/demo-owner/IdeaProjects/vega/packages/dsh-vega   # 首次
node packages/dsh-vega/test/fixtures/fake-model/server.mjs &                                        # 假模型 127.0.0.1:63998
"$E" "$DWS_BIN" --profile web --patch packages/dsh-vega/test/fixtures/isolated-overlay.patch.yml --host 127.0.0.1 --port 63999 --no-open
# 截图：packages/dsh-vega/scripts/cdp-screenshots.mjs（无头 Edge --remote-debugging-port=9333；open/text/click/xy/type/shot）
```

假 dws 场景里出站消息的 `createTime` 要落在观测时刻之前几秒（核心校验出站时间在观测时刻 −10 分钟～ +5 秒内）；事件在监听就绪后按 `firstEventDelayMs` / `eventIntervalMs` 推送。

## 9. 工作约定（用户的习惯，来自本次协作与记忆库）

- 中文沟通；交互/界面改动**先给带取舍的方案，确认后再编码**；交付要有截图（深浅色前后对比），自己先看图再交付。
- 先核对前提与缺失信息；区分事实、推测、建议；重要交付前回答"最没把握的是什么、最大的遗漏是什么"。
- 功能分支开发、不直接提交 `main`；Conventional Commits，不加 AI 署名；推送/发版/对外同步要用户确认。
- 不给同事发测试消息；源码、测试、日志不含真实 ID/姓名。
- 用户要求持续汇报进展（"请在本会话持续向用户报告进展"），被打断（限流等）后要能自动续跑，建议开 goal。
