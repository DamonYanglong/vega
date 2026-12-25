// 展示规则只针对本机 DSH 的工作区树。不可修改会话目录，否则会影响搜索、归档和消息回源。
export function sidebarPlan(home, workspaces, sessions) {
  const empty = { hidden: [], extras: [] }
  const scope = home?.sidebar
  if (!Array.isArray(scope?.taskIds) || !Array.isArray(scope.extraIds) ||
      workspaces?.phase !== 'ready' || workspaces.state !== 'idle' || !Array.isArray(workspaces.items) ||
      !Array.isArray(workspaces.archivedSessionIds) || sessions?.phase !== 'ready' ||
      !Array.isArray(sessions.ids) || !sessions.byId) return empty
  const ids = new Set(sessions.ids)
  const archived = new Set(workspaces.archivedSessionIds)
  const member = id => {
    if (typeof id !== 'string' || !/^session-[A-Za-z0-9_-]{1,128}$/.test(id) || !ids.has(id) || archived.has(id)) return undefined
    const row = sessions.byId[id]
    return row?.id === id && row.formatStatus !== 'migration-required' ? row : undefined
  }
  const accessible = id => {
    const row = member(id)
    return row?.blank === false && row.origin !== 'side' && row.origin !== 'subagent'
  }
  const dot = home.dotSessionId
  if (!accessible(dot)) return empty
  const hidden = new Set([dot, ...scope.taskIds.filter(accessible)])
  const extras = []
  const placeholders = []
  let group
  const ws = typeof scope.workspaceId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(scope.workspaceId) &&
    workspaces.items.find(item => item?.workspaceId === scope.workspaceId)
  if (Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(dot)) {
    const members = new Set(ws.sessionIds)
    for (const id of scope.extraIds) {
      if (members.has(id) && accessible(id) && !hidden.has(id)) {
        extras.push(id)
        hidden.add(id)
      }
    }
    // DSH 只渲染当前的空会话。主视图引用、附件草稿、子会话的父行都要保留。
    // 空白占位只参与专属组的判定，不加入隐藏行。工作区折叠时仍以完整目录为准。
    const other = [...members].filter(id => !hidden.has(id))
    if (other.length) {
      const pinned = new Set(workspaces.pinnedSessionIds ?? [])
      const parents = new Set(Object.values(sessions.byId).map(row => row?.parentId))
      for (const id of other) {
        const row = member(id)
        if (row?.blank === true && row.running === false && row.cwd === ws.path &&
            row.origin === undefined && row.parentId === undefined && !parents.has(id) && !pinned.has(id) &&
            row.retainedBy && typeof row.retainedBy === 'object' && !Array.isArray(row.retainedBy) &&
            Object.values(row.retainedBy).every(count => count === 0)) placeholders.push(id)
      }
    }
    const folder = path => typeof path === 'string' ? path.replaceAll('\\', '/').replace(/\/+$/, '') : ''
    const root = folder(ws.path)
    if (root && other.length === placeholders.length &&
        workspaces.items.every(item => item === ws || (folder(item?.path) && !folder(item.path).startsWith(root + '/')))) {
      group = ws.workspaceId
    }
  }
  return { hidden: [...hidden], group, extras, placeholders }
}

// DSH 0.3.0-rc.4 的分组和平铺都使用 HoverCard。搜索结果没有 data-row-key。
// 只生成精确 ID 规则。样式与 React 一同卸载，不查询标题或修改宿主 DOM。
export function sidebarCss(plan) {
  const tree = '[data-sidebar-list-area] [role="tree"] '
  const row = key => '[role="treeitem"][data-row-key="' + key + '"]'
  const selectors = plan.hidden.map(id => tree + 'span:has(> ' + row('session:' + id) + ')')
  if (plan.group) {
    // 目录状态与 React 渲染先后可能不同。占位行一旦实际出现，分组立即可见。
    const keep = ['> [role="group"]', ...(plan.placeholders ?? []).map(id => '> span > ' + row('session:' + id))]
    selectors.push(tree + 'div:has(> span > ' + row('workspace:' + plan.group) + '):not(:has(' + keep.join(',') + '))')
  }
  return selectors.length ? selectors.join(',\n') + '{display:none!important}' : ''
}

export function activityLinks({ demo, sessionId, snapshot }, extras) {
  if (demo || !sessionId || sessionId !== snapshot?.dotSessionId || !extras?.length) return []
  const visible = new Set(snapshot.sessions.map(s => s.id))
  visible.delete(sessionId)
  for (const task of snapshot.tasks) visible.delete(task.id)
  for (const wait of snapshot.waiting) visible.delete(wait.sessionId)
  return extras.filter(id => visible.delete(id))
}

function installSidebar(ctx, follow, current, getHome) {
  const workspaces = ctx.get('workspaces')?.list
  const sessions = ctx.sessions?.list
  if (!workspaces?.subscribe || !sessions?.subscribe) return () => []
  const plan = () => sidebarPlan(current(), workspaces.getSnapshot(), sessions.getSnapshot())
  const changes = callback => {
    const off = [follow(callback), workspaces.subscribe(callback), sessions.subscribe(callback)]
    return () => off.forEach(stop => stop())
  }
  // React 只在规则文本变化时更新。新任务由宿主先创建、后登记，目录变化后合并一次只读核对。
  const cssText = () => sidebarCss(plan())
  function Visibility() {
    const rules = useSyncExternalStore(changes, cssText)
    return rules ? h('style', { 'data-vega-sidebar': '' }, rules) : null
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'vega-workspace-visibility', order: 11,
  }, Visibility))
  ctx.effect(() => {
    let timer
    const controller = new AbortController()
    const key = () => sessions.getSnapshot().ids?.join('\n')
    let previous = key()
    const off = sessions.subscribe(() => {
      const next = key()
      if (previous === next) return
      previous = next
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (!controller.signal.aborted && connectionKey(ctx.connection) !== undefined) {
          void getHome(controller.signal).catch(() => {})
        }
      }, 450)
    })
    return () => { clearTimeout(timer); off(); controller.abort() }
  })
  return () => plan().extras
}
