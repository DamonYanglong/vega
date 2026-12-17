#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { DemoFeed, DemoHost, example, forwardExample } from './demo.js'
import { Relay } from './relay.js'
import { Store } from './store.js'

if (process.argv[2] === 'demo') {
  const store = new Store(':memory:', randomBytes(32))
  const host = new DemoHost()
  const relay = new Relay(new DemoFeed(),host,store)
  try {
    await relay.start(example())
    await new Promise<void>(r => setImmediate(r))
    const {queue,duplicates} = relay.snapshot()
    assert.equal(queue.length,3)
    assert.equal(duplicates,1)
    for (const {id} of queue) {
      const card = relay.snapshot(id).current!
      const draft = await relay.preview(id,card.history.map(h => h.messageId))
      const result = await relay.confirm(id,draft.token)
      assert.equal(result.outcome,'completed')
      console.log(card.message.sender,card.message.text,'→',result.sessionId)
    }
    assert.deepEqual(host.calls.map(c=>c.sessionId),['demo-1','demo-2','demo-1'])
    console.log('离线演示通过 · 4 次到达 · 1 次去重 · 2 个独立会话 · 1 次续接 · 无外部调用')
  } finally { await relay.pause(); store.close() }
} else if (process.argv[2] === 'demo-forward') {
  const host=new DemoHost()
  const relay=new Relay(new DemoFeed(),host,new Store(':memory:',randomBytes(32)))
  try {
    await relay.start(forwardExample(),true)
    await new Promise<void>(r=>setImmediate(r))
    const state=relay.snapshot()
    assert.equal(state.forward?.sent,3)
    assert.equal(state.duplicates,1)
    assert.deepEqual(host.calls.map(c=>c.sessionId),['demo-1','demo-1','demo-1'])
    for (const {sessionId,prompt} of host.calls) {
      const {source,current}=JSON.parse(prompt.slice(prompt.indexOf('{')))
      console.log(source,current.sender,current.text,'→',sessionId)
    }
    console.log('离线直转通过 · 4 次到达 · 1 次去重 · 3 条输入 · 1 个模拟会话')
  } finally { await relay.close() }
} else console.log('运行 npm run demo 或 npm run demo:forward 进行离线演示，或 npm run package 构建 ZCode 插件。')
