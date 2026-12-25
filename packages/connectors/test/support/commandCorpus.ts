/**
 * 命令语料夹具：来自一期 test/INSTALL/CHANGELOG/chat.md 与 DWS 探针，共 78 条。
 *
 * expect 是 @vega/core 解析器对本条命令的分类（与一期语料的 kind 略有差异）：
 * - send / reply：可登记的发送；chatType 为按 flag 声明的类型（真实类型由 confirm 用 conversation-info 核实）
 * - not-dws：不是 dws chat message send|reply；skipped：预演或 mock，不会真的发出；
 * - invalid：是发送但写法不可路由（双目标、缺必填、format 非 json、profile 为多账号等）；
 * - unparsed：无法安全解析（heredoc、$()、多次 dws 调用、未知 flag、变量路径、python 子进程）。
 *
 * 与一期语料的三处差异：绝对/相对路径调用 dws 在二期可解析（一期靠 PATH 拦截故不支持）；
 * python 子进程与"一次工具调用两次发送"在二期无法可靠归属，放弃登记。
 * 所有 ID、姓名均为虚构。
 */

export type CorpusExpect = 'send' | 'reply' | 'not-dws' | 'skipped' | 'invalid' | 'unparsed'

export interface CorpusEntry {
  command: string
  expect: CorpusExpect
  /** 仅 send / reply 有意义：按 flag 声明的聊天类型。 */
  chatType?: 'o2o' | 'group'
  note?: string
}

export const COMMAND_CORPUS: CorpusEntry[] = [
  {
    command: "dws chat message send --user peer --text \"假数据\" --format json",
    expect: "send",
    chatType: "o2o",
    note: "一期 capture.test.ts sample；--text 在 v1.0.61 仍被接受并映射为 content（dry-run 实测）",
  },
  {
    command: "dws chat message send --user peer --content \"假数据\" --format json",
    expect: "send",
    chatType: "o2o",
    note: "--content 为 v1.0.61 help/schema 推荐写法",
  },
  {
    command: "dws chat message send --open-dingtalk-id open-id --content \"请查收\"",
    expect: "send",
    chatType: "o2o",
    note: "pasted-text 中同事 A 的实际写法；无 --format json，解析可路由但回执非 JSON 时一期不登记",
  },
  {
    command: "dws chat message send --open-dingtalk-id open-id --text \"请查收\" --format json",
    expect: "send",
    chatType: "o2o",
    note: "chat.md 写法；--open-dingtalk-id 对端",
  },
  {
    command: "dws chat message send --group room \"演示消息\"",
    expect: "send",
    chatType: "group",
    note: "位置参数正文；无 --format json",
  },
  {
    command: "dws chat message send --chat room \"演示消息\"",
    expect: "send",
    chatType: "group",
    note: "--chat 是 --group/--conversation-id 别名（一期 destinations 表）",
  },
  {
    command: "dws chat message send --id room \"演示消息\"",
    expect: "send",
    chatType: "group",
    note: "--id 是 send 的群别名（一期 destinations 表）；v1.0.61 dry-run 实测 send 接受 --id，但 reply 不接受 --id（unknown_flag）",
  },
  {
    command: "dws chat message send --conversation-id room --content \"项目已更新\" --format json",
    expect: "send",
    chatType: "group",
    note: "v1.0.61 help/schema 的主写法（--conversation-id 主名，--group 为别名）",
  },
  {
    command: "dws chat message send --group=room --text \"内容\" -fjson",
    expect: "send",
    chatType: "group",
    note: "等号取值 + 短选项紧接 json；一期 -fjson 跳过、--flag=value 支持",
  },
  {
    command: "dws chat message send --user=peer --content \"内容\" --format=json",
    expect: "send",
    chatType: "o2o",
    note: "全部等号形式",
  },
  {
    command: "dws chat message send --user peer --content \"第一行\\n第二行 --dry-run\" --title \"演示\" --ai-tag=false --idempotency-key unique --yes --format=json",
    expect: "send",
    chatType: "o2o",
    note: "多行正文内含 --dry-run 字样（在引号内，不是 flag）；--ai-tag=false；--idempotency-key 为 v1.0.61 主名",
  },
  {
    command: "dws chat message send --user peer --msg-type file --file \"/tmp/example data.pdf\" --yes --format=json",
    expect: "send",
    chatType: "o2o",
    note: "附件消息；一期按 send 路由，正文/文件信息不传递",
  },
  {
    command: "dws chat message send --group room --msg-type file --file ./screenshot.png --format json",
    expect: "send",
    chatType: "group",
    note: "v1.0.61 用 --file（非 --file-path）；chat.md 旧写法见下条",
  },
  {
    command: "dws chat message send --group room --msg-type file --file-path ./screenshot.png --format json",
    expect: "send",
    chatType: "group",
    note: "chat.md 旧写法 --file-path；dry-run 实测 v1.0.61 仍接受（compat alias）",
  },
  {
    command: "dws chat message send --group room --title \"周报提醒\" --text \"请大家本周五前提交周报\" --format json",
    expect: "send",
    chatType: "group",
    note: "带 --title；dry-run 实测默认 title=正文",
  },
  {
    command: "dws chat message send --group room --text \"hello\" --uuid \"unique-id-123\" --format json",
    expect: "send",
    chatType: "group",
    note: "chat.md 旧幂等键 --uuid；dry-run 实测映射到 uuid 字段（与 --idempotency-key 等价）",
  },
  {
    command: "dws chat message send --group room --at-all \"<@all> 请大家注意\" --format json",
    expect: "send",
    chatType: "group",
    note: "--at-all 为布尔开关；正文含 <@all> 占位",
  },
  {
    command: "dws chat message send --group room --at-open-dingtalk-ids member,other \"<@member> <@other> 请查收\" --format json",
    expect: "send",
    chatType: "group",
    note: "--at-open-dingtalk-ids 取值含逗号（CSV），解析器取值时不可按逗号切分",
  },
  {
    command: "dws --profile org:me chat message send --user peer --text \"内容\" --format json",
    expect: "send",
    chatType: "o2o",
    note: "--profile 前置在子命令之前；profile 形如 corpId:userId",
  },
  {
    command: "dws chat message send --profile org:me --user peer --text \"内容\" --format json",
    expect: "send",
    chatType: "o2o",
    note: "--profile 后置在末尾；全局 flag 位置无关",
  },
  {
    command: "dws --profile=org:me chat message send --open-dingtalk-id=open-id --text --user -f json",
    expect: "send",
    chatType: "o2o",
    note: "一期 Python 子进程测试用例：--text 的取值恰为字符串 \"--user\"（按位置取值，不是 flag）；等号 + 分离混合",
  },
  {
    command: "dws --profile org:me chat \\\n message send --user=peer --text \"内容\" -fjson | /usr/bin/head -c 6",
    expect: "send",
    chatType: "o2o",
    note: "跨行反斜杠续行 + 管道截断；relevant() 先去掉 \\\\n 再匹配",
  },
  {
    command: "cd . && dws chat message send --user peer --text \"假数据\" --format json > output",
    expect: "send",
    chatType: "o2o",
    note: "&& 前置 + 重定向到文件；launch 正则允许 ^|[;&|(\\n] 前缀",
  },
  {
    command: "dws chat message send --user peer --text \"假数据\" --format json | /usr/bin/true",
    expect: "send",
    chatType: "o2o",
    note: "管道到不读输入的命令；下游提前关闭时仍需读完回执",
  },
  {
    command: "dws chat message send --user peer --text \"假数据\" --format json | python3 -c 'import sys,json; print(json.load(sys.stdin)[\"data\"][\"result\"][\"openTaskId\"])'",
    expect: "send",
    chatType: "o2o",
    note: "管道到 python 解析 openTaskId；管道内 python 不应被当成第二次启动",
  },
  {
    command: "python3 -I -c 'import subprocess; print(subprocess.check_output([\"dws\",\"--profile=org:me\",\"chat\",\"message\",\"send\",\"--open-dingtalk-id=open-id\",\"--text\",\"--user\",\"-f\",\"json\"]).decode())'",
    expect: "unparsed",
    note: "python -c 内 subprocess 列表形式；一期通过 PATH 注入 bin/dws 拦截实际子进程",
  },
  {
    command: "env dws chat message send --user peer --content \"内容\" --format json",
    expect: "send",
    chatType: "o2o",
    note: "env 前缀；launch 正则允许 env/command/exec/then/else/do/time/if/!/VAR=val 前缀",
  },
  {
    command: "command dws chat message reply --group room --ref-msg-id cited --ref-sender author --content \"示例回复\" --yes --format json",
    expect: "reply",
    chatType: "group",
    note: "command 前缀的引用回复；--group 在 reply 中只标识会话，真实单聊/群聊需 conversation-info.singleChat 核实",
  },
  {
    command: "\"dws\" \"chat\" \"message\" \"reply\" --group room --ref-msg-id cited --ref-sender author --content \"内容\" --format json",
    expect: "reply",
    chatType: "group",
    note: "每个 token 单独加引号；relevant() 允许 token 间可选引号",
  },
  {
    command: "dws chat message reply --group room --ref-msg-id cited --ref-sender author --content \"示例回复\" --at-open-dingtalk-ids member,other --yes --format json",
    expect: "reply",
    chatType: "group",
    note: "一期 reply 样例（含 @成员）；无位置参数",
  },
  {
    command: "dws chat message reply --group ... --ref-msg-id ... --content ...",
    expect: "invalid",
    note: "pasted-text 中同事 B 的实际写法（省略号占位）；缺 --ref-sender → CLI missing required flag、一期不路由（需 ref-sender 齐全）",
  },
  {
    command: "dws chat message reply --conversation-id room --ref-msg-id cited --ref-sender author --text \"收到，马上处理\" --format json",
    expect: "reply",
    chatType: "group",
    note: "chat.md 写法：--conversation-id 主名 + --text；dry-run 实测两者在 v1.0.61 均被接受",
  },
  {
    command: "dws chat message reply --group=room --ref-msg-id=cited --ref-sender=author --content=\"测试 --user --ref-msg-id\" --uuid example -y -fjson",
    expect: "reply",
    chatType: "group",
    note: "一期 Python 用例的 shell 等价写法：--content 的值是带引号的字符串 \"测试 --user --ref-msg-id\"（正文内含 flag 样文本，不可当 flag 解析）；--uuid 旧幂等键；-y -fjson",
  },
  {
    command: "dws --profile=org:me chat message reply --conversation-id=room --ref-msg-id=cited --ref-sender=author --content 内容 --format json",
    expect: "reply",
    chatType: "group",
    note: "--profile 前置 + 全等号；--content 为分离取值（值=内容）",
  },
  {
    command: "dws chat message reply --group room --ref-msg-id cited --ref-sender author --content \"示例回复\" --dry-run > preview && dws chat message reply --group room --ref-msg-id cited --ref-sender author --content \"示例回复\" > output",
    expect: "unparsed",
    note: "整条命令含 --dry-run 分支；一期对每条 dws 子命令独立判断，整条脚本级别应判 unsupported（含 dry-run）——解析器测试可拆分后逐条判定，第二分支为 reply",
  },
  {
    command: "dws chat message reply --group room --ref-msg-id cited --ref-sender author --content \"示例回复\" --dry-run",
    expect: "skipped",
    note: "--dry-run 未在一期 values/switches 中 → 不路由；且 dry-run 回执 dry_run=true 不应登记",
  },
  {
    command: "dws chat message reply --group room --ref-msg-id cited --content \"示例回复\" --format json",
    expect: "invalid",
    note: "缺 --ref-sender → CLI 报 missing required flag(s): --ref-sender；解析器应判 unsupported",
  },
  {
    command: "dws chat message reply --user peer --ref-msg-id cited --ref-sender author --content \"示例回复\" --format json",
    expect: "invalid",
    note: "reply 不接受 --user（CLI unknown/校验失败）；一期要求 reply 的目标 kind 必须是 group",
  },
  {
    command: "dws chat message reply --id room --ref-msg-id cited --ref-sender author --content \"示例回复\" --format json",
    expect: "invalid",
    note: "reply 不接受 --id（v1.0.61 实测 unknown_flag/blocked_flag）；一期 destinations 虽映射 --id→group，但 reply 要求 kind=group 且 CLI 会拒绝",
  },
  {
    command: "dws chat message reply --group room \"位置参数\" --format json",
    expect: "invalid",
    note: "reply 无位置参数且缺 ref 字段；一期 words.length===3 才算 reply",
  },
  {
    command: "dws chat message send --user peer --open-dingtalk-id extra --text \"x\" --format json",
    expect: "invalid",
    note: "双目标（--user 与 --open-dingtalk-id 并存）→ 不路由",
  },
  {
    command: "dws chat message send --group room --conversation-id room2 --text \"x\" --format json",
    expect: "invalid",
    note: "双目标（两个群别名并存）→ 不路由",
  },
  {
    command: "dws chat message send --user peer --text \"x\" --profile a:b,c:d --format json",
    expect: "invalid",
    note: "--profile 为 CSV 多账号 → 不路由",
  },
  {
    command: "dws chat message send --user peer --text \"x\" --format table",
    expect: "invalid",
    note: "--format 非 json → 不路由",
  },
  {
    command: "dws chat message send --user peer --text \"x\" --mock --format json",
    expect: "skipped",
    note: "--mock 未识别 → 不路由",
  },
  {
    command: "dws chat message send --user peer --text \"x\" --jq .data --format json",
    expect: "unparsed",
    note: "--jq 未识别（输出重写）→ 不路由",
  },
  {
    command: "dws chat message send --user peer --text \"x\" --fields data --format json",
    expect: "unparsed",
    note: "--fields 未识别 → 不路由",
  },
  {
    command: "dws chat message send --user peer --text \"x\" --format json --",
    expect: "send",
    chatType: "o2o",
    note: "-- 终止符后无内容；解析到 -- 停止，前面已满足 send 条件",
  },
  {
    command: "dws chat message send --user peer --text \"x\" -- --group room",
    expect: "send",
    chatType: "o2o",
    note: "-- 之后的 --group 不算 flag；仍是单目标 send",
  },
  {
    command: "dws chat message send --user peer --text \"x\" --format json --unknown-flag",
    expect: "unparsed",
    note: "未识别 flag → 不路由（交给原程序，CLI 会报 unknown_flag）",
  },
  {
    command: "/opt/homebrew/bin/dws chat message send --user peer --text \"x\" --format json",
    expect: "send",
    note: "绝对路径调用；一期显式绝对路径不拦截（launch 正则只认裸 dws 或 python）",
  },
  {
    command: "./fake/dws chat message reply --group room --ref-msg-id cited --ref-sender author --content \"内容\"",
    expect: "reply",
    note: "相对路径调用不拦截",
  },
  {
    command: "\"$ABS\" chat message reply --group room --ref-msg-id cited --ref-sender author --content \"内容\"",
    expect: "unparsed",
    note: "变量展开路径调用不拦截",
  },
  {
    command: "echo \"dws chat message send\"",
    expect: "not-dws",
    note: "只是字符串，不是启动命令",
  },
  {
    command: "dws chat message list --user peer",
    expect: "not-dws",
    note: "读历史，非发送",
  },
  {
    command: "dws chat message list --conversation-id g1 --time \"2026-01-01 14:30:00\" --direction older --limit 11 --profile org:001 --format json",
    expect: "not-dws",
    note: "一期 historyPage 实际调用形态；--time 含空格需引号",
  },
  {
    command: "dws chat message query-send-status --open-task-id fake --format json",
    expect: "not-dws",
    note: "查询投递状态，非发送；不应触发登记",
  },
  {
    command: "dws chat message send-by-bot --group room --title \"日报\" --text \"## 今日完成...\" --format json",
    expect: "not-dws",
    note: "机器人身份发送，不在个人 send/reply 范围",
  },
  {
    command: "dws chat message send-by-webhook --token t --title \"告警\" --text \"CPU 超 90%\" --at-all",
    expect: "not-dws",
    note: "Webhook 发送，不在范围",
  },
  {
    command: "dws chat message send-card --group room",
    expect: "not-dws",
    note: "卡片消息，不在范围",
  },
  {
    command: "dws chat +messages-send --as user --user u1 --text \"你好\" --format json",
    expect: "not-dws",
    note: "shortcut 入口，一期未覆盖；v1.0.61 confirmation=user_required 需 --yes",
  },
  {
    command: "dws chat +messages-reply --group room --message-id m1 --content \"收到\" --yes --format json",
    expect: "not-dws",
    note: "shortcut 引用回复，一期未覆盖",
  },
  {
    command: "dws chat +send-to-group --group 项目冲刺 --content \"今天 5 点前提交进度\" --yes",
    expect: "not-dws",
    note: "按群名发送 shortcut，一期未覆盖",
  },
  {
    command: "dws chat +messages-mget --msg-ids 0007 --no-reactions --profile org:001 --format json",
    expect: "not-dws",
    note: "读取消息详情，非发送",
  },
  {
    command: "dws chat conversation-info --group room --format json",
    expect: "not-dws",
    note: "会话信息（singleChat 判定），非发送",
  },
  {
    command: "dws --profile <profile> event consume user_im_message_receive_group --group <openConversationId> --flatten -f ndjson",
    expect: "not-dws",
    note: "事件监听，非发送；DESIGN.md 指定群进程命令",
  },
  {
    command: "dws event consume user_im_message_receive_at user_im_message_receive_o2o_all --flatten -f ndjson",
    expect: "not-dws",
    note: "基础进程多事件监听，非发送",
  },
  {
    command: "python3 - <<'PY'\nimport os, subprocess\nargs = ['dws','--profile=org:me','chat','message','reply','--conversation-id=room','--ref-msg-id=cited',\n        '--ref-sender=author','--content=测试 --user --ref-msg-id','--uuid','example','-y','-fjson']\nfor extra in [['--dry-run'],['--mock']]:\n    subprocess.run(args+extra,check=True,capture_output=True)\nwith open('output','wb') as out:\n    subprocess.run(args,check=True,stdout=out)\nsubprocess.run(['dws','chat','message','send','--open-dingtalk-id','peer','--content','测试'],\n               check=True,env=dict(os.environ, RESULT=os.environ['RESULT'].replace('fake-task','another-task')))\nPY",
    expect: "unparsed",
    note: "heredoc Python 脚本含 4 次 dws 子进程：2 次 dry-run/mock 不登记、1 次 reply 登记、1 次 send 登记；脚本整体不可按单一 kind 判定，需按子进程逐条解析",
  },
  {
    command: "dws chat message send --user peer --content \"x\" --timeout 30 --verbose --format json",
    expect: "send",
    chatType: "o2o",
    note: "--timeout/--verbose 为一期允许的 value/switch",
  },
  {
    command: "dws chat message send --open-dingtalk-id open-id --content \"x\" -y -v --debug --format json",
    expect: "send",
    chatType: "o2o",
    note: "短开关 -y -v --debug",
  },
  {
    command: "time dws chat message send --group room --content \"x\" --format json",
    expect: "send",
    chatType: "group",
    note: "time 前缀（launch 正则允许）",
  },
  {
    command: "FOO=bar dws chat message send --group room --content \"x\" --format json",
    expect: "send",
    chatType: "group",
    note: "环境变量赋值前缀（launch 正则允许 VAR=val）",
  },
  {
    command: "dws chat message send --group room --msg-type image --media-id example --user peer --yes --format=json",
    expect: "invalid",
    note: "同时有群（--group）与单聊（--user）目标 → 不路由（目标冲突）",
  },
  {
    command: "dws chat message send --user peer --msg-type image --media-id example --yes --format=json",
    expect: "send",
    chatType: "o2o",
    note: "一期用例：媒体消息按 send 路由；正文/媒体信息不传递",
  },
  {
    command: "dws chat message send --user peer --content \"x\" --format json; dws chat message send --user peer --content \"y\" --format json",
    expect: "unparsed",
    note: "; 分隔两次发送，应各自独立登记（同一工具调用两次发送相互独立）",
  },
  {
    command: "dws chat message send --open-dingtalk-id __dws_spike_nonexistent_id__ --content probe-content --dry-run",
    expect: "skipped",
    note: "本次探针：--dry-run 且 openDingtalkId 格式不符 → CLI target_type_mismatch exit 3；dry-run 永不登记",
  },
  {
    command: "dws chat message send --group __dws_spike_nonexistent_id__ --text probe-text --dry-run",
    expect: "skipped",
    note: "本次探针：dry-run 回执 executed=false，content={\"text\":\"probe-text\",\"title\":\"probe-text\"}；证明 --text→content 但不登记",
  },
  {
    command: "dws chat message send --text probe --dry-run",
    expect: "skipped",
    note: "无目标 → CLI require_one_of exit 3；--text 本身被接受（非 unknown_flag）",
  },
]
