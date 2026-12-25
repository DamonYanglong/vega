import test from 'node:test'
import assert from 'node:assert/strict'
import { isSendCommand, parseDwsSend } from '../../src/dingtalk/parseCommand.js'
import { COMMAND_CORPUS } from '../support/commandCorpus.js'

/** 把解析结果折叠成语料夹具用的分类。 */
function classify(command: string): string {
  const out = parseDwsSend(command)
  return out.kind === 'send' || out.kind === 'reply' || out.kind === 'not-dws' || out.kind === 'skipped' ? out.kind
    : out.kind === 'invalid' || out.kind === 'unparsed' ? out.kind : 'other'
}

test('命令语料：78 条真实写法逐条分类（send / reply / not-dws / skipped / invalid / unparsed）', () => {
  const mismatches: string[] = []
  for (const entry of COMMAND_CORPUS) {
    const actual = classify(entry.command)
    if (actual !== entry.expect) mismatches.push(`${entry.expect} ≠ ${actual} :: ${entry.command}`)
  }
  assert.deepEqual(mismatches, [])
})

test('语料里可登记的 send / reply：目标类型与按 flag 声明的聊天类型一致，profile 形如 corpId:userId', () => {
  for (const entry of COMMAND_CORPUS) {
    const out = parseDwsSend(entry.command)
    if (!isSendCommand(out)) continue
    if (entry.chatType === 'group') assert.equal(out.target.type, 'group', entry.command)
    if (entry.chatType === 'o2o') assert.ok(out.target.type === 'user' || out.target.type === 'open', entry.command)
    if (out.profile !== undefined) assert.match(out.profile, /^[^:\s,]+:[^:\s,]+$/)
    if (out.kind === 'reply') {
      assert.ok(out.refMsgId && out.refSender, entry.command)
    }
  }
})

test('解析结果给出结构化目标与引用字段（正文不进入结果）', () => {
  const send = parseDwsSend('dws chat message send --open-dingtalk-id ou-alice-0001 --content "机密正文不该出现" --profile corp-demo:user-me --format json')
  assert.deepEqual(send, { kind: 'send', target: { type: 'open', value: 'ou-alice-0001' }, profile: 'corp-demo:user-me' })
  const reply = parseDwsSend('dws chat message reply --conversation-id cid-group-orchard --ref-msg-id mid-cited-0001 --ref-sender ou-bob-0002 --text "收到"')
  assert.deepEqual(reply, { kind: 'reply', target: { type: 'group', value: 'cid-group-orchard' }, refMsgId: 'mid-cited-0001', refSender: 'ou-bob-0002' })
  assert.ok(!JSON.stringify(send).includes('机密正文'))
})

test('失败原因可区分：非发送 / 预演或 mock / 写法不可路由 / 无法安全解析', () => {
  assert.deepEqual(parseDwsSend('ls -la'), { kind: 'not-dws' })
  assert.deepEqual(parseDwsSend('dws chat message list --user u1'), { kind: 'not-dws' })
  assert.deepEqual(parseDwsSend(''), { kind: 'not-dws' })
  assert.deepEqual(parseDwsSend('dws chat message send --user u1 --text x --mock'), { kind: 'skipped', reason: 'mock' })
  assert.equal(parseDwsSend('dws chat message send --user u1 --text x --dry-run').kind, 'skipped')
  assert.equal(parseDwsSend('dws chat message send --user u1 --text x --format table').kind, 'invalid')
  assert.equal(parseDwsSend('dws chat message send --user u1 --open-dingtalk-id ou-x --text x').kind, 'invalid')
  assert.equal(parseDwsSend('dws chat message send --user u1 --text x --zzz').kind, 'unparsed')
  assert.equal(parseDwsSend('dws chat message send --user "$(whoami)" --text x').kind, 'unparsed')
  assert.equal(parseDwsSend('cat <<EOF\ndws chat message send --user u1 --text x\nEOF').kind, 'unparsed')
  assert.equal(parseDwsSend('dws chat message send --user u1 --text x; dws chat message send --user u2 --text y').kind, 'unparsed')
  assert.equal(parseDwsSend('(dws chat message send --user u1 --text x)').kind, 'unparsed')
})

test('引号与转义：单双引号、转义空格、反斜杠续行、注释都不改变目标取值', () => {
  assert.deepEqual(parseDwsSend("dws chat message send --user 'user with space' --text x").kind, 'invalid') // 空格不是合法 ID
  assert.deepEqual(parseDwsSend('dws chat message send --user u1 --text "a \\"b\\" c" # trailing comment'),
    { kind: 'send', target: { type: 'user', value: 'u1' } })
  assert.deepEqual(parseDwsSend('dws chat message send \\\n  --user u1 \\\n  --text x'),
    { kind: 'send', target: { type: 'user', value: 'u1' } })
  assert.equal(parseDwsSend('dws chat message send --user u1 --text "unterminated').kind, 'unparsed')
})

test('-- 之后的 token 全部忽略（与一期一致）；-fjson 紧写与 -f json 等价；重复指定时后者覆盖前者（pflag 语义）', () => {
  assert.deepEqual(parseDwsSend('dws chat message send --user u1 --text x -fjson'), { kind: 'send', target: { type: 'user', value: 'u1' } })
  assert.deepEqual(parseDwsSend('dws chat message send --user u1 --text x --format table -f json'), { kind: 'send', target: { type: 'user', value: 'u1' } })
  assert.equal(parseDwsSend('dws chat message send --user u1 --text x -f json --format table').kind, 'invalid')
})

test('非 Bash 的写法不被误判为发送：echo 的字符串、注释行、python 代码里的子进程', () => {
  assert.equal(parseDwsSend('echo "dws chat message send --user u1"').kind, 'not-dws')
  assert.equal(parseDwsSend('# dws chat message send --user u1').kind, 'not-dws')
  assert.equal(parseDwsSend('python3 -c \'subprocess.run(["dws","chat","message","send","--user","u1"])\'').kind, 'unparsed')
})

test('解析器对任意输入都不抛异常', () => {
  const nasty = ['\u0000', '"', "'", '\\', '$', '${', '<<', '<<EOF', 'a |', '--', 'dws '.repeat(5000), '🎉', 'dws\tchat\tmessage\tsend\t--user\tu1']
  for (const s of nasty) assert.doesNotThrow(() => parseDwsSend(s))
  assert.deepEqual(parseDwsSend('dws\tchat\tmessage\tsend\t--user\tu1'), { kind: 'send', target: { type: 'user', value: 'u1' } })
})
