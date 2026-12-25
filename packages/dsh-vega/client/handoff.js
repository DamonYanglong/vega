// 会话交接回合尾卡（对齐 Codex ::created-thread）：零轮询，仅在当前会话挂载及会话目录变化时按需读取，支持一键跳转到新会话。
export function validHandoffRow(row) {
  const isSession = s => typeof s === 'string' && /^session-[A-Za-z0-9_-]{1,128}$/.test(s)
  return !!row && typeof row.id === 'string' && isSession(row.sourceSessionId) && isSession(row.targetSessionId) &&
    Number.isSafeInteger(row.sourceTurn) && row.sourceTurn >= 0 &&
    typeof row.title === 'string' && row.title.trim() !== '' &&
    typeof row.workspaceTitle === 'string' && typeof row.autoStarted === 'boolean' &&
    Number.isSafeInteger(row.transferredTotal) && row.transferredTotal >= 0
}

export function indexHandoffs(rows) {
  const byTurn = new Map()
  if (!Array.isArray(rows)) return byTurn
  for (const row of rows) {
    if (!validHandoffRow(row)) continue
    const list = byTurn.get(row.sourceTurn) ?? []
    if (!list.some(item => item.targetSessionId === row.targetSessionId)) {
      list.push(row)
      byTurn.set(row.sourceTurn, list)
    }
  }
  return byTurn
}

const handoffCss = `
  .vg-handoff{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-block:12px 4px;padding:12px 14px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;line-height:1.5}
  .vg-handoff-main{display:grid;gap:3px;min-width:0;flex:1 1 220px}
  .vg-handoff-top{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary)}
  .vg-handoff-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-weight:550;color:var(--dsw-alias-link);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}
  .vg-handoff-ws{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover)}
  .vg-handoff-title{font-size:14px;font-weight:600;overflow-wrap:anywhere}
  .vg-handoff-meta{font-size:12px;color:var(--dsw-alias-label-secondary)}
  .vg-handoff-open{display:inline-flex;align-items:center;gap:5px;min-height:32px;padding:5px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);font:inherit;font-size:12.5px;font-weight:550;cursor:pointer;white-space:nowrap}
  .vg-handoff-open:hover:not(:disabled){opacity:.88}
  .vg-handoff-open:disabled{opacity:.48;cursor:default;background:transparent;color:var(--dsw-alias-label-secondary)}
  .vg-handoff-open:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
`

function createHandoffFeed(ctx) {
  const states = new Map()
  const sessionsList = ctx.sessions?.list
  let directoryStamp = sessionsList?.getSnapshot?.()?.ids?.join('\n') ?? ''

  function ensure(sessionId) {
    let entry = states.get(sessionId)
    if (!entry) {
      entry = { byTurn: new Map(), listeners: new Set(), controller: null, fetchedStamp: null, fetchedEpoch: null }
      states.set(sessionId, entry)
    }
    return entry
  }

  async function load(sessionId) {
    const entry = ensure(sessionId)
    const epoch = connectionKey(ctx.connection)
    if (epoch === undefined || !entry.listeners.size) return
    if (entry.fetchedEpoch === epoch && entry.fetchedStamp === directoryStamp && !entry.controller) return
    entry.controller?.abort()
    const controller = new AbortController()
    entry.controller = controller
    const stampAtStart = directoryStamp
    try {
      const reply = await request(ctx, { mode: 'handoffs', sessionId }, controller.signal)
      if (controller.signal.aborted) return
      entry.controller = null
      entry.fetchedEpoch = epoch
      entry.fetchedStamp = stampAtStart
      entry.byTurn = reply?.ok ? indexHandoffs(reply.snapshot?.handoffs) : new Map()
      for (const notify of entry.listeners) notify()
    } catch {
      if (!controller.signal.aborted) entry.controller = null
    }
  }

  function invalidateAll() {
    directoryStamp = sessionsList?.getSnapshot?.()?.ids?.join('\n') ?? String(Date.now())
    for (const [sessionId, entry] of states) {
      if (entry.listeners.size) void load(sessionId)
    }
  }

  ctx.effect(() => {
    const offs = [
      ctx.connection.generation.subscribe(invalidateAll),
      ctx.connection.state.subscribe(invalidateAll),
    ]
    if (sessionsList?.subscribe) {
      offs.push(sessionsList.subscribe(() => {
        const next = sessionsList.getSnapshot?.()?.ids?.join('\n') ?? ''
        if (next !== directoryStamp) invalidateAll()
      }))
    }
    return () => {
      offs.forEach(off => off())
      for (const entry of states.values()) {
        entry.controller?.abort()
        entry.listeners.clear()
      }
      states.clear()
    }
  })

  return {
    subscribe(sessionId, notify) {
      const entry = ensure(sessionId)
      entry.listeners.add(notify)
      void load(sessionId)
      return () => {
        entry.listeners.delete(notify)
        if (!entry.listeners.size) {
          entry.controller?.abort()
          entry.controller = null
        }
      }
    },
    get(sessionId, turnNumber) {
      return states.get(sessionId)?.byTurn.get(turnNumber)
    },
    refresh(sessionId) {
      const entry = states.get(sessionId)
      if (entry) {
        entry.fetchedStamp = null
        void load(sessionId)
      }
    },
  }
}

function installConversationHandoffs(ctx) {
  const ns = 'vega-handoff'
  ctx.effect(() => ctx.locale.register(ns, {
    zh: {
      badge: '已新建交接会话',
      started: '已携带交接上下文自动启动首轮',
      injected: '已写入交接上下文',
      transferred: '已过户 {n} 项外部等待',
      sidebar: '左侧项目列表可见',
      open: '打开新会话 →',
      archived: '该会话已归档',
    },
    en: {
      badge: 'Handoff session created',
      started: 'Started with handoff context',
      injected: 'Handoff context attached',
      transferred: '{n} watches transferred',
      sidebar: 'Visible in sidebar',
      open: 'Open session →',
      archived: 'Archived',
    },
  }))
  const label = ctx.locale.bind(ns)
  const feed = createHandoffFeed(ctx)
  const subscribeLocale = fn => ctx.locale.subscribe(fn)
  const locale = () => ctx.locale.getSnapshot()

  function Card({ row }) {
    useSyncExternalStore(subscribeLocale, locale)
    const metaParts = [
      row.autoStarted ? label('started') : label('injected'),
      ...(row.transferredTotal > 0 ? [label('transferred', { n: row.transferredTotal })] : []),
      label('sidebar'),
    ]
    return h('div', { className: 'vg-handoff', role: 'region', 'aria-label': row.title },
      h('div', { className: 'vg-handoff-main' },
        h('div', { className: 'vg-handoff-top' },
          h('span', { className: 'vg-handoff-badge' }, label('badge')),
          row.workspaceTitle && h('span', { className: 'vg-handoff-ws' }, row.workspaceTitle)),
        h('div', { className: 'vg-handoff-title', dir: 'auto' }, row.title),
        h('div', { className: 'vg-handoff-meta' }, metaParts.join(' · '))),
      h('button', {
        type: 'button',
        className: 'vg-handoff-open',
        disabled: row.archived === true,
        onClick: () => { if (!row.archived) ctx.uiWorkspace?.openSession?.(row.targetSessionId) },
      }, row.archived ? label('archived') : label('open')))
  }

  function TurnHandoffs({ turn, sessionId }) {
    const turnNumber = turn?.turn
    const ended = !!turn?.end
    useEffect(() => {
      if (ended && typeof sessionId === 'string') feed.refresh(sessionId)
    }, [ended, sessionId, turnNumber])
    const subscribe = React.useCallback(
      notify => (typeof sessionId === 'string' && Number.isSafeInteger(turnNumber) ? feed.subscribe(sessionId, notify) : () => {}),
      [sessionId, turnNumber]
    )
    const rows = useSyncExternalStore(subscribe, () =>
      typeof sessionId === 'string' && Number.isSafeInteger(turnNumber) ? feed.get(sessionId, turnNumber) : undefined
    )
    if (!rows?.length) return null
    return h(React.Fragment, null, h('style', null, handoffCss),
      rows.map(row => h(Card, { key: row.id, row })))
  }

  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: 'vega-handoffs', order: -12,
  }, TurnHandoffs))
}
