/**
 * Replays the practice scene of the activity panel through the local typert
 * gateway: the same remote the panel of the host calls. No DSH host, no
 * account and no storage take part; the data is fictional and lives in memory.
 */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { VegaRemote } from '../dist/src/activity.js'

const ctx = new Context()
try {
  new TypertRegistry(ctx)
  const gateway = new TypertGatewayService(ctx, {})
  new VegaRemote(ctx, { running: false })
  const peer = { ctx, id: 'demo', principal: { kind: 'owner' }, interactions: 'none', signal: new AbortController().signal }
  const request = input => gateway.invoke({ namespace: 'vega', method: 'activity', args: { input }, peer })
  const run = async (input) => {
    const result = await request(input)
    assert.ok(result.ok, result.error)
    return result.snapshot
  }
  const state = { running: '进行中', waiting: '等待回复', decision: '等你决定', completed: '已完成', failed: '需要你 · 回合失败' }

  console.log('# Vega 对话 · 任务跟进演练\n')
  console.log('以下均为虚构数据。通过本地 DSH 网关运行面板使用的同一服务，不访问钉钉、真实会话或持久化存储。\n')

  // 1. The practice scene as "体验示例" opens it.
  const start = await run({ mode: 'reset' })
  const names = new Map(start.sessions.map(session => [session.id, session.title]))
  console.log('## 最近任务\n')
  for (const task of start.tasks) console.log(`- **${task.title}** · ${state[task.state]}${task.lastText ? `：${task.lastText}` : ''}`)
  console.log('\n## 等待回复\n\n| 发起会话 | 对象 | 话题 | 已等 | 已回复 |\n|---|---|---|---|---|')
  for (const wait of start.waiting) console.log(`| ${names.get(wait.sessionId)} | ${wait.peer} | ${wait.topic} | ${Math.floor((start.now - wait.sentAt) / 60000)} 分钟 | ${wait.replyCount} |`)

  // 2. The three operations of a wait: pause, resume, close. Each is one bounded command; nothing is sent to anyone.
  // The wait the simulated answer settles below is left open for it.
  console.log('\n## 操作回放\n')
  const wait = start.waiting.find(row => row.replyCount === 1)
  for (const action of ['pause', 'resume', 'close']) {
    const next = await run({ mode: 'demo', command: { action, id: wait.id } })
    const item = next.waiting.find(row => row.id === wait.id)
    assert.equal(item?.paused, action === 'close' ? undefined : action === 'pause')
    if (item) assert.equal(item.expiresAt, wait.expiresAt)
    console.log(`- ${wait.topic} → ${{ pause: '已暂停，有效期不变', resume: '已恢复', close: '已解除' }[action]}。`)
  }
  const again = await request({ mode: 'demo', command: { action: 'close', id: wait.id } })
  assert.equal(again.ok, false)
  console.log(`- 重复解除 → 已拦截：${again.error}`)
  const byHand = await request({ mode: 'demo', command: { action: 'deliver', id: wait.id, sessionId: 'demo-report' } })
  assert.equal(byHand.ok, false)
  console.log(`- 手工投递 → 不再提供：${byHand.error}`)

  // 3. "模拟回复": the task that waits for a decision completes, and the message it sent is answered.
  console.log('\n## 从决定到成果：核对上线清单\n')
  const decision = start.tasks.find(task => task.state === 'decision')
  assert.equal(decision.id, 'demo-launch')
  const decided = await run({ mode: 'demo', command: { action: 'demoDecision', id: decision.id } })
  const finished = decided.tasks.find(task => task.id === decision.id)
  assert.equal(finished.state, 'completed')
  for (const step of finished.timeline) console.log(`- ${step.text}`)
  console.log(`\n**成果**：${finished.lastText}\n`)
  const twice = await request({ mode: 'demo', command: { action: 'demoDecision', id: decision.id } })
  assert.equal(twice.ok, false)
  console.log(`- 再次模拟 → 已拦截：${twice.error}`)

  // 4. "重置" restores the whole sample.
  const restored = await run({ mode: 'reset' })
  assert.deepEqual([restored.waiting.length, restored.tasks.length, restored.inbox.length], [2, 3, 0])
  console.log('\n## 重置示例\n\n- 恢复为 2 条等待、3 个任务；未关联的事件直接进入 Vega 主对话，没有待分流清单。\n')
  console.log('在 DSH 侧栏点 **Vega**，进入对话后点顶部星形头像 **活动 → 体验示例**。仓库根目录执行 `npm run demo -w dsh-vega` 可重放。')
} finally {
  await ctx.fiber.dispose()
}
