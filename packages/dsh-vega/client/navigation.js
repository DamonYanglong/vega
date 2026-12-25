// 导航和草稿操作独立于 React，构建时内联到 DSH 的单文件工厂。
// 直连客户端可以在流式 generation 尚未建立时使用 unary RPC；明确断线仍需撤下旧预览。
export function connectionKey(connection) {
  const state = connection.state.getSnapshot()
  if (state === 'disconnected' || state === 'connecting') return undefined
  return connection.generation.getSnapshot()?.id ?? 'direct'
}

export async function openVegaChat(ctx, panelId, getHome, signal) {
  const selected = () => ctx.layout.panelInfo.getSnapshot().activePanelId === panelId
  if (signal.aborted || !selected()) return
  const navigation = ctx.layout.beginNavigation()
  const result = await getHome(signal)
  // 用户可能已在等待期间切换到另一个会话，不允许迟到的请求抢走焦点。
  if (signal.aborted || navigation.aborted || !selected()) return
  if (result?.ok && result.snapshot?.needsSetup === true) return 'setup'
  if (!result?.ok || !result.snapshot?.dotSessionId) return result?.error || 'unavailable'
  ctx.uiWorkspace.openSession(result.snapshot.dotSessionId)
}

export function prepareReply(ctx, sessionId, task, prompt) {
  if (!['waiting', 'decision'].includes(task.state) || !/^session-[\w-]+$/.test(task.id)) return 'blocked'
  const binding = ctx.sessions.binding(sessionId)
  if (!binding) return 'blocked'
  const input = ctx.conversation.input
  const editor = input.for(binding.ctx)
  if (editor.state.getSnapshot().phase !== 'plain' || !editor.canInsertReferences()) return 'blocked'
  // 草稿非空时不拼接，防止已有的正文和附件被当作任务指令转交。
  return input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'keep' })
}
