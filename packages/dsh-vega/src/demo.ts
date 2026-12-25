/**
 * The practice scene of the activity panel: fictional data only. It touches no
 * host storage, no process, no session and no connector, and it is built on the
 * same journal and binding rows as the live view, so what the owner practises
 * is what they will see.
 */
import { registerBinding } from '@vega/core'
import type { KvTable, SessionBinding } from '@vega/core'
import type { ActivityAction, ActivitySnapshot } from './contract.js'
import { TaskJournal, activitySnapshot, changeWaiting, type HostStore } from './host.js'

function memoryTable<T>(): KvTable<T> {
  const rows = new Map<string, T>()
  return {
    async get(key) { return rows.get(key) },
    async put(key, value) { rows.set(key, value) },
    async delete(key) { rows.delete(key) },
    async entries() { return [...rows.entries()] },
    async size() { return rows.size },
  }
}

/** A practice scene: the targets it lists, and the same three operations the live view offers. */
export interface DemoScene {
  sessions: Array<{ id: string; title: string }>
  activity(): Promise<ActivitySnapshot>
  act(command: ActivityAction): Promise<void>
  /** The "simulate an answer" button of the practice scene; once per scene. */
  decide(): Promise<void>
}

const DOT = 'demo-dot'

export function createDemoScene(): DemoScene {
  const store: HostStore = { meta: memoryTable(), tasks: memoryTable(), bindings: memoryTable() }
  const started = Date.now()
  const instant = { at: undefined as number | undefined }
  const now = () => instant.at ?? Date.now()
  const journal = new TaskJournal(() => Promise.resolve(store), now)
  const sessions = [
    { id: 'demo-review', title: '跟进移动端验收' },
    { id: 'demo-launch', title: '核对上线清单' },
    { id: 'demo-report', title: '整理本周进展' },
  ]
  const ago = (minutes: number) => started - minutes * 60_000
  const wait = (sessionId: string, id: string, peer: string, topic: string, sentAt: number, answers: number) =>
    registerBinding(store.bindings, sessionId, {
      connector: 'dingtalk', partition: 'demo', kind: 'outbound_message', key: id, threadId: 'demo-review-room', peer, summary: topic,
      createdAt: sentAt, expiresAt: started + 3600_000, extra: { answerCount: answers },
    }, started)

  /** The stored wait of a session of the scene that sent the message named by its key; `undefined` once it is closed. */
  const waitOf = async (key: string): Promise<SessionBinding | undefined> =>
    (await store.bindings.entries()).map(([, binding]) => binding).find(binding => binding.key === key && binding.state === 'open')

  const ready = (async () => {
    for (const [index, session] of sessions.entries()) {
      instant.at = ago(80 + index * 12)
      await journal.register({ sessionId: session.id, title: session.title, instruction: session.title }, DOT)
      if (index === 2) {
        instant.at = ago(34)
        await journal.report(session.id, 'progress', '已核对本周变更与测试记录。')
        instant.at = ago(16)
        await journal.settle(session.id, 'completed', '已整理 3 项进展和 1 项待确认事项。')
        continue
      }
      await wait(session.id, `demo-out-${index}`, '测试同事甲', index === 0 ? '移动端验收结论' : '灰度发布窗口', ago(index === 0 ? 42 : 27), index === 0 ? 1 : 0)
    }
    // The first task sent two messages: one was answered, the other was not, so it waits for that answer.
    instant.at = ago(42)
    await journal.settle('demo-review', 'completed', '已请测试同事核对两个平台。')
    instant.at = ago(11)
    await journal.begin('demo-review')
    await journal.report('demo-review', 'waiting', '安卓已通过，等 iOS 复测结果后再汇总。')
    instant.at = ago(7)
    await journal.report('demo-launch', 'decision', '是否按 10% 灰度方案整理上线清单？只整理草稿，不执行发布。')
    instant.at = undefined
  })()

  let answered = false
  return {
    sessions,
    async activity() { await ready; return activitySnapshot(store, Date.now(), DOT) },
    async act(command) {
      await ready
      if (command.action === 'deliver' || command.action === 'ignore' || !await changeWaiting(store, command, Date.now())) throw new Error('STALE')
    },
    async decide() {
      await ready
      if (answered) throw new Error('STALE')
      answered = true
      const id = 'demo-launch'
      // The answer settles the message the task sent: that wait is the one the kernel registered for its key.
      const wait = await waitOf('demo-out-1')
      if (!wait) throw new Error('STALE')
      await changeWaiting(store, { action: 'close', id: wait.id }, Date.now())
      await journal.begin(id)
      await journal.report(id, 'progress', '收到示例回复：按 10% 整理，只生成草稿。')
      await journal.settle(id, 'completed', '已整理 10% 灰度清单：核对准入条件、观察错误率、确认回滚负责人。未执行发布。')
    },
  }
}
