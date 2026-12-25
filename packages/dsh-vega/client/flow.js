// 对话抽屉正文。构建时与通用控件置于同一个 Client factory，数据与操作均由外层提供。
Object.assign(dict.zh, {
  flowConversations: '相关会话', flowEmpty: '还没有活动。把目标告诉 Vega，它跟进的任务和回信会出现在这里。',
  flowBack: '返回活动', flowDecisions: '有 {count} 项等你决定', flowSuggestions: '待确认的消息',
  flowDraft: '在对话里回复', flowDraftHint: '只会预填任务引用。请用一行回复（最多 1,000 字符），确认后自行发送。',
  flowSimulate: '模拟回复：按 10% 整理', 'done.demoDecision': '已模拟回复，未执行实际发布。',
  flowResult: '成果', flowUpdate: '最新进展', flowWaits: '跟进事项', flowHistory: '时间线',
  flowPeer: '等待 {peer} 回复', flowPeers: '正在跟进 {count} 项', flowObject: '等待 {source} · {peer}',
  'flow.watch': '已登记关注', 'flow.event': '等待结果',
  'flow.expired': '已超时', 'flow.created': '已创建', 'flow.running': '进行中', 'flow.waiting': '等待回复', 'flow.paused': '已暂停跟进',
  'flow.decision': '等你决定', 'flow.completed': '已完成', 'flow.failed': '需要你 · 回合失败',
  'flow.reply': '收到回信', 'flow.sent': '已发送', 'flow.progress': '进展',
})
Object.assign(dict.en, {
  flowConversations: 'Related conversations', flowEmpty: 'No activity yet. Tell Vega your goal to start tracking tasks and replies here.',
  flowBack: 'Back to activity', flowDecisions: 'Awaiting your decision: {count}', flowSuggestions: 'Messages to review',
  flowDraft: 'Reply in Vega chat', flowDraftHint: 'Only the task reference is prefilled. Add one line of up to 1,000 characters and send it yourself.',
  flowSimulate: 'Simulate reply: use 10%', 'done.demoDecision': 'Reply simulated. Nothing was deployed.',
  flowResult: 'Result', flowUpdate: 'Latest update', flowWaits: 'Follow-ups', flowHistory: 'Timeline',
  flowPeer: 'Waiting for {peer} to reply', flowPeers: 'Following up on {count} items', flowObject: 'Waiting for {source} · {peer}',
  'flow.watch': 'Registered', 'flow.event': 'Awaiting results',
  'flow.expired': 'Expired', 'flow.created': 'Created', 'flow.running': 'In progress', 'flow.waiting': 'Waiting for a reply', 'flow.paused': 'Follow-up paused',
  'flow.decision': 'Needs your decision', 'flow.completed': 'Completed', 'flow.failed': 'Needs you · Turn failed',
  'flow.reply': 'Reply received', 'flow.sent': 'Sent', 'flow.progress': 'Progress',
})

const flowCss = `
  .vg-flow{--vg-attention:var(--dsw-alias-state-warn-primary);padding-block:6px 20px;overflow-wrap:anywhere}
  .vg-flow .vg-flow-row,.vg-flow .vg-flow-call{display:flex;text-align:start;align-items:center;gap:10px;border:0;border-radius:10px;width:100%;background:transparent;color:inherit;font:inherit;line-height:1.5;padding:13px 10px;cursor:pointer;white-space:normal}
  .vg-flow .vg-flow-row:hover,.vg-flow .vg-flow-call:hover,.vg-flow summary:hover{background:var(--vg-tint)}
  .vg-flow .vg-flow-call{font-size:13px;font-weight:550;margin-block:6px;padding:10px;background:color-mix(in srgb,var(--vg-attention) 11%,transparent)}
  .vg-flow .vg-flow-arrow{flex:none;color:var(--vg-muted);margin-inline-start:auto}
  .vg-flow .vg-flow-content{display:grid;grid-template-columns:minmax(0,1fr);gap:5px;flex:1}
  .vg-flow .vg-flow-title,.vg-flow .vg-flow-snippet{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
  .vg-flow .vg-flow-title{font-size:14px;font-weight:600}
  .vg-flow .vg-flow-snippet{font-size:13px;color:var(--vg-muted)}
  .vg-flow .vg-flow-state{display:inline-flex;gap:6px;align-items:center;font-size:12px;color:var(--vg-muted)}
  .vg-flow .vg-flow-state::before{content:'';width:7px;height:7px;border-radius:100%;background:var(--vg-status,var(--dsw-alias-state-idle-primary));flex:none}
  .vg-flow [data-state=running]{--vg-status:var(--vg-accent)}
  .vg-flow [data-state=decision]{--vg-status:var(--vg-attention);color:var(--vg-ink);font-weight:600}
  .vg-flow [data-state=failed]{--vg-status:var(--vg-error);color:var(--vg-error)}
  .vg-flow [data-state=completed]{--vg-status:var(--dsw-alias-state-success-primary)}
  .vg-flow .vg-flow-detail{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;padding:0 4px}
  .vg-flow .vg-flow-detail>.vg-button{justify-self:start}
  .vg-flow .vg-flow-detail h2{font-size:17px;line-height:1.45}
  .vg-flow .vg-flow-detail h3{font-weight:550;font-size:13px}
  .vg-flow .vg-flow-detail section{display:grid;gap:8px;grid-template-columns:minmax(0,1fr);margin-top:4px}
  .vg-flow .vg-flow-detail .vg-list{margin:0}
  .vg-flow .vg-flow-events{padding:0;margin:2px 0;list-style:none}
  .vg-flow .vg-flow-events li{position:relative;margin-inline-start:4px;padding:0 0 16px 16px}
  .vg-flow .vg-flow-events li:not(:last-child)::after{content:'';position:absolute;inset:12px auto -6px 0;border-inline-start:1px solid var(--dsw-alias-border-l2)}
  .vg-flow .vg-flow-events li::before{content:'';position:absolute;top:6px;left:-3px;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-border-l2)}
  .vg-flow .vg-flow-events li:first-child::before{background:var(--vg-accent)}
  .vg-flow .vg-flow-events .vg-quote{border:0;padding:4px 0 0}
  .vg-flow .vg-flow-events .vg-copy{font-size:13px}
  .vg-flow .vg-flow-suggestions{border-top:1px solid var(--vg-line);margin-top:10px;padding-top:8px}
  .vg-flow summary{padding:10px;border-radius:8px;cursor:pointer;font-size:13px;color:var(--vg-muted)}
  .vg-flow summary:focus-visible{outline:2px solid var(--vg-accent);outline-offset:2px}
  .vg-flow summary .vg-pill{margin-inline-start:8px}
  .vg-flow .vg-flow-suggestions .vg-row{padding:12px 10px}
  .vg-flow :is(.vg-flow-row,.vg-flow-call,.vg-button,summary){scroll-margin-block:90px 12px}
  @container (max-width:360px){.vg-flow .vg-flow-row{padding-inline:5px;gap:5px}.vg-flow .vg-flow-detail{padding-inline:0}}
`

// 未登记为任务的会话也可有等待；同一会话的多条凭据只占一行，不改写宿主快照。
function flowItems({ snapshot, names, t }) {
  const bySession = new Map(snapshot.tasks.map(task => [task.id, { id: task.id, task, waits: [] }]))
  for (const wait of snapshot.waiting) {
    if (!bySession.has(wait.sessionId)) bySession.set(wait.sessionId, { id: wait.sessionId, waits: [] })
    bySession.get(wait.sessionId).waits.push(wait)
  }
  const stamp = wait => wait.lastReplyAt ?? wait.sentAt
  return [...bySession.values()].map(({ id, task, waits }) => {
    waits.sort((a, b) => stamp(b) - stamp(a))
    const latest = waits[0]
    const title = task?.title || names.get(id) || latest?.topic || t('unnamed')
    const timeline = [...(task?.timeline ?? [])].sort((a, b) => b.at - a.at)
    const taskAt = Math.max(task?.updatedAt ?? 0, task?.settledAt ?? 0, task?.createdAt ?? 0, timeline[0]?.at ?? 0)
    const waitAt = latest ? stamp(latest) : 0
    const expired = w => customSource(w) && w.expiresAt <= snapshot.now
    const active = waits.filter(w => !w.paused && !expired(w))
    const state = !task || (task.state === 'waiting' && waits.length && !active.length)
      ? (active.length ? 'waiting' : waits.some(expired) ? 'expired' : 'paused') : task.state
    const update = task?.state === 'decision' || task?.state === 'failed' ? task.lastText || timeline[0]?.text : timeline[0]?.text || task?.lastText
    const reply = latest?.lastReply ? `${latest.peer} · ${latest.lastReply}` : latest?.topic
    const summary = state === 'decision' || state === 'failed' || taskAt > waitAt ? update || reply : reply || update
    const context = active.length > 1 ? t('flowPeers', { count: active.length })
      : active.length && !active[0].replyCount ? t(customSource(active[0]) ? 'flowObject' : 'flowPeer',
        { peer: active[0].peer, source: sourceName(active[0], t) }) : ''
    return { id, title, task, waits, timeline, state, summary, context, at: Math.max(taskAt, waitAt) }
  }).sort((a, b) => b.at - a.at)
}

function FlowStamp({ item, ui: { t, clock } }) {
  const label = item.state === 'waiting' && item.waits.some(w => !w.paused && customSource(w)) ? 'event' : item.state
  return h('span', { className: 'vg-flex vg-apart vg-meta' },
    h('span', { className: 'vg-flow-state', 'data-state': item.state }, t(`flow.${label}`)),
    h('span', null, clock(item.at)))
}

function FlowTimeline({ item, ui: { t, clock }, result }) {
  const { task, waits } = item
  const events = [...item.timeline]
  // 兼容历史记录：只用能从快照确认的事实补出时间点，不推测未发生的状态转换。
  if (task && !events.length) {
    events.push({ kind: 'created', at: task.createdAt })
    if (task.settledAt) events.push({ kind: task.state, at: task.settledAt })
  }
  for (const wait of waits) {
    if (customSource(wait)) {
      events.push({ kind: 'watch', at: wait.sentAt, text: `${wait.source} · ${wait.peer}` })
    } else if (!item.timeline.some(e => e.kind === 'sent' && e.at === wait.sentAt)) {
      events.push({ kind: 'sent', at: wait.sentAt, text: wait.peer })
    }
    if (wait.lastReplyAt && !item.timeline.some(e => e.kind === 'reply' && e.at === wait.lastReplyAt)) {
      events.push({ kind: 'reply', at: wait.lastReplyAt, text: wait.peer })
    }
  }
  return h('section', null, h('h3', null, t('flowHistory')),
    h('ol', { className: 'vg-flow-events' }, events.sort((a, b) => b.at - a.at).map(({ at, kind, text }, i) =>
      h('li', { key: `${at}-${kind}-${i}` },
        h('div', { className: 'vg-flex vg-apart vg-meta' }, h('span', null, t(`flow.${kind}`)), h('span', null, clock(at))),
        text && text !== result && text !== item.title && h(Preview, { t, text })))))
}

function FlowDetail({ item, ui, back, backRef }) {
  const { t, jump, reply, demo, locked } = ui
  const { task, waits, state } = item
  const result = task?.lastText || item.timeline[0]?.text
  const open = !demo && jump(item.id)
  const draft = !demo && reply && (task?.state === 'waiting' || task?.state === 'decision') && ui.names.has(task.id) && button(t('flowDraft'), () => reply(task), locked,
    state === 'decision' ? 'vg-primary' : '', { title: t('flowDraftHint') })
  const simulate = demo && task?.id === 'demo-launch' && task.state === 'decision' &&
    button(t('flowSimulate'), () => ui.act({ action: 'demoDecision', id: task.id }), locked, 'vg-primary')
  return h('div', { className: 'vg-flow-detail' },
    button(`← ${t('flowBack')}`, back, false, 'vg-quiet', { ref: backRef }),
    h('h2', { dir: 'auto' }, item.title), h(FlowStamp, { ui, item }),
    result && h('section', null, h('h3', null, t(state === 'completed' ? 'flowResult' : 'flowUpdate')), h(Preview, { t, text: result })),
    (draft || open || simulate) && h('div', { className: 'vg-flex' }, draft, open, simulate),
    draft && h('p', { className: 'vg-meta' }, t('flowDraftHint')),
    waits.length > 0 && h('section', null, h('h3', null, t('flowWaits')),
      h('div', { className: 'vg-list' }, waits.map(wait => h(Waiting, { key: wait.id, item: wait, ui: { ...ui, jump: () => null } })))),
    h(FlowTimeline, { item, ui, result }))
}

function Flow({ ui }) {
  const { t, snapshot } = ui
  const items = React.useMemo(() => flowItems(ui), [snapshot, ui.names, t])
  const links = activityLinks(ui, ui.extras)
  const [selected, select] = useState(null)
  const [limit, setLimit] = useState(8)
  const [expanded, expand] = useState(false)
  const current = items.find(row => row.id === selected)
  const decisions = items.filter(row => row.state === 'decision')
  const backRef = useRef(null)
  const origin = useRef(null)
  const root = useRef(null)
  const arrow = h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', className: 'vg-flow-arrow', 'aria-hidden': true },
    h('path', { d: 'M6 3.5 10.5 8 6 12.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
  function show(id, event) {
    origin.current = event.currentTarget
    select(id)
  }
  // 保留列表节点以恢复键盘焦点；不在数据更新时抢焦点。最后一条等待解除后自动回到活动流。
  React.useLayoutEffect(() => {
    if (selected && !current) { select(null); return }
    if (!origin.current) return
    const target = selected ? backRef.current : origin.current.isConnected ? origin.current : root.current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
    if (!selected) origin.current = null
  }, [selected, current?.id])
  function onKeyDown(event) {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    // 内层确认/选择器先处理 Esc，避免取消时把整个抽屉一起关掉。
    const insideControl = event.target.closest('.vg-box')
    if (!current && !insideControl) return
    event.preventDefault()
    event.stopPropagation()
    if (!insideControl) select(null)
  }
  const more = Math.min(20, items.length - limit)
  return h('div', { className: 'vg-flow', ref: root, tabIndex: -1, onKeyDown }, h('style', null, flowCss),
    current && h(FlowDetail, { item: current, ui, back: () => select(null), backRef }),
    h('div', { hidden: !!current },
      decisions.length > 0 && h('button', { type: 'button', className: 'vg-flow-call', onClick: e => show(decisions[0].id, e) },
        t('flowDecisions', { count: decisions.length }), arrow),
      !items.length && !links.length && !snapshot.inbox.length && h('p', { className: 'vg-empty' }, t('flowEmpty')),
      items.slice(0, limit).map(row => h('button', { type: 'button', key: row.id, className: 'vg-flow-row', onClick: e => show(row.id, e) },
        h('span', { className: 'vg-flow-content' }, h('span', { className: 'vg-flow-title', dir: 'auto' }, row.title),
          row.summary && row.summary !== row.title && h('span', { className: 'vg-flow-snippet', dir: 'auto' }, row.summary),
          row.context && row.context !== row.summary && h('span', { className: 'vg-meta', dir: 'auto' }, row.context),
          h(FlowStamp, { ui, item: row })), arrow)),
      more > 0 && button(t('more', { count: more }), () => setLimit(limit + more), false, 'vg-quiet'),
      links.length > 0 && h('section', { className: 'vg-flow-suggestions' },
        h('h2', null, t('flowConversations')),
        links.map(id => h('div', { className: 'vg-row vg-flex vg-apart', key: id },
          h('span', { className: 'vg-flow-title', dir: 'auto' }, ui.names.get(id) || t('unnamed')), ui.jump(id)))),
      snapshot.inbox.length > 0 && h('details', { className: 'vg-flow-suggestions', open: expanded, onToggle: e => expand(e.currentTarget.open) },
        h('summary', null, t('flowSuggestions'), pill(snapshot.inbox.length)),
        expanded && snapshot.inbox.map(item => h(Inbox, { key: item.id, item, ui })))))
}
