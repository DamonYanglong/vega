#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { DemoFeed, DemoHost, example } from './demo.js'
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
} else console.log('运行 npm run demo 进行离线演示，或 npm run package 构建 ZCode 插件。')
