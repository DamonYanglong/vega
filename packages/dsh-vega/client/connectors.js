// 连接器依赖健康卡片：每个内置连接器的预检状态、安装/登录提示、「重新检测」与开关。
// 开关跟着卡片走：目录登记进来的每个连接器自动得到开关，账户在别处绑定的（钉钉）没有。
// 宿主的翻译表只认「扁平键名 → 字符串」：带点的键名整串登记，不写嵌套对象，否则界面原样显示键名。
Object.assign(dict.zh, {
  connTitle: '连接器依赖',
  connHint: 'Vega 通过这些本机工具接收外部事件。未就绪的渠道会暂停并提示一次，不影响其他渠道。在卡片上开启或关闭一个渠道，选择会保留。',
  'connState.idle': '已就绪', 'connState.running': '运行中', 'connState.starting': '启动中', 'connState.suspended': '已暂停', 'connState.stopped': '已停用', 'connState.failed': '异常',
  'connStatus.ready': '就绪', 'connStatus.missing-binary': '未安装', 'connStatus.unauthenticated': '未登录', 'connStatus.misconfigured': '配置有误', 'connStatus.error': '检测失败',
  'connHintKind.install': '安装', 'connHintKind.login': '登录',
  connRecheck: '重新检测', connRechecking: '正在检测…', connCopy: '复制', connCopied: '已复制',
  connTurnOn: '开启', connTurnOff: '关闭',
  connLoading: '正在检测连接器…', connOffline: '暂时无法读取连接器状态，请稍后刷新。',
  connNone: '没有可用的连接器。', connUnknown: '没有这个连接器。', connDisabled: '当前已停用',
  connChecked: '检测于 {time}（北京时间）',
})
Object.assign(dict.en, {
  connTitle: 'Connector dependencies',
  connHint: 'Vega receives external events through these local tools. A channel that is not ready is suspended and reported once; other channels are not affected. Turn a channel on or off on its card; the choice is kept.',
  'connState.idle': 'Ready', 'connState.running': 'Running', 'connState.starting': 'Starting', 'connState.suspended': 'Suspended', 'connState.stopped': 'Off', 'connState.failed': 'Failed',
  'connStatus.ready': 'Ready', 'connStatus.missing-binary': 'Not installed', 'connStatus.unauthenticated': 'Not signed in', 'connStatus.misconfigured': 'Misconfigured', 'connStatus.error': 'Check failed',
  'connHintKind.install': 'Install', 'connHintKind.login': 'Sign in',
  connRecheck: 'Recheck', connRechecking: 'Checking…', connCopy: 'Copy', connCopied: 'Copied',
  connTurnOn: 'Turn on', connTurnOff: 'Turn off',
  connLoading: 'Checking connectors…', connOffline: 'Connector status is unavailable. Refresh in a moment.',
  connNone: 'No connectors are registered.', connUnknown: 'Unknown connector.', connDisabled: 'Currently off',
  connChecked: 'Checked at {time} (Beijing time)',
})

const connectorsCss = `
  .vg-page .vg-conn{display:grid;gap:8px;margin-top:18px}
  .vg-page .vg-conn h2{margin:0;font-size:15px}
  .vg-page .vg-conn-card{display:grid;gap:6px;background:var(--dsw-alias-bg-layer-1);border-radius:12px;padding:12px 14px;border:1px solid var(--vg-line)}
  .vg-page .vg-conn-card code{display:inline-block;max-width:100%;padding:3px 7px;border-radius:6px;background:var(--dsw-alias-bg-base);border:1px solid var(--vg-line);font-size:12px;overflow-wrap:anywhere}
  .vg-page .vg-conn-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
  .vg-page .vg-conn-actions button{min-height:32px;padding-inline:12px}
`

/** 一份报告可以同时给出安装提示与登录提示：每条提示各占一行，标明用途，各自可复制。 */
const connHints = report => [
  ...(report.installHint ? [{ kind: 'install', text: report.installHint }] : []),
  ...(report.loginHint ? [{ kind: 'login', text: report.loginHint }] : []),
]

/** 检测时间按北京时间显示，日期格式跟随浏览器语言。 */
const connClock = time => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai' }).format(time)

/** 卡片上的开关只跟着 card.switchable 走：账户在别处绑定的连接器（或未声明该标记的宿主）没有开关，只保留「重新检测」。 */
function VegaConnectorCard({ t, card, busy, recheck, toggle }) {
  const [copied, setCopied] = useState('')
  const report = card.report || {}
  const status = card.enabled ? report.status : 'disabled'
  const names = card.displayName || {}
  const name = names.en || card.id
  const alias = names.zh && names.zh !== names.en ? ` · ${names.zh}` : ''
  const hints = connHints(report)
  const stateKey = `connState.${card.state}`
  const copy = async (text, key) => {
    try { await navigator.clipboard.writeText(text); setCopied(key) } catch { /* 剪贴板不可用时保持原文可选中复制。 */ }
  }
  return h('div', { className: 'vg-conn-card', 'data-connector': card.id },
    h('div', { className: 'vg-flex vg-apart' },
      h('strong', null, name, h('span', { className: 'vg-meta' }, alias, card.toolName ? ` · ${card.toolName}` : '')),
      h('span', { className: 'vg-pill' + (status === 'ready' ? '' : ' vg-error') },
        status === 'disabled' ? t('connDisabled') : `${t('connStatus.' + report.status) || report.status} · ${t(stateKey) || card.state}`)),
    report.message && h('div', { className: 'vg-meta' }, report.message),
    hints.map(hint => h('div', { className: 'vg-conn-actions', 'data-hint': hint.kind },
      h('span', { className: 'vg-meta' }, t(`connHintKind.${hint.kind}`)),
      h('code', { dir: 'ltr' }, hint.text),
      button(t(copied === hint.text ? 'connCopied' : 'connCopy'), () => { void copy(hint.text, hint.text) }, false, 'vg-quiet'))),
    h('div', { className: 'vg-conn-actions' },
      // 开关排在最前：渠道开启时是「关闭」，关闭后它是这张卡片唯一的按钮。检测进行中两者都等待。
      card.switchable && button(t(card.enabled ? 'connTurnOff' : 'connTurnOn'), () => { void toggle(card.id, !card.enabled) }, busy, 'vg-quiet'),
      card.enabled && button(t(busy ? 'connRechecking' : 'connRecheck'), () => { void recheck(card.id) }, busy, 'vg-quiet')),
    report.checkedAt > 0 && h('div', { className: 'vg-meta' }, t('connChecked', { time: connClock(report.checkedAt) })))
}

function VegaConnectorsCards({ ctx, t, revision }) {
  const [view, setView] = useState({ busy: true, cards: null, error: '' })
  const pending = useRef(null)

  async function load(command) {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setView(old => ({ ...old, busy: true, error: '' }))
    try {
      const response = await request(ctx, command ? { mode: 'connectors', command } : { mode: 'connectors' }, controller.signal)
      if (controller.signal.aborted) return
      const cards = response?.ok && response.snapshot?.connectors
      if (!Array.isArray(cards)) throw new Error(response?.error || 'connUnknown')
      setView({ busy: false, cards, error: '' })
    } catch (error) {
      if (!controller.signal.aborted) setView(old => ({ ...old, busy: false, error: error?.message === 'Unknown connector.' ? 'connUnknown' : 'connOffline' }))
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }

  React.useLayoutEffect(() => {
    void load()
    return () => { pending.current?.abort(); pending.current = null }
  }, [revision])

  const { cards, busy, error } = view
  return h('section', { className: 'vg-conn', 'aria-labelledby': 'vg-conn-title' },
    h('style', null, connectorsCss),
    h('h2', { id: 'vg-conn-title' }, t('connTitle')),
    h('p', { className: 'vg-meta' }, t('connHint')),
    busy && !cards && h('div', { className: 'vg-meta', role: 'status' }, t('connLoading'), h('progress', { 'aria-label': t('connLoading') })),
    error && h('p', { role: 'alert', className: 'vg-error' }, t(error)),
    cards && cards.length === 0 && h('p', { className: 'vg-meta' }, t('connNone')),
    cards && cards.map(card => h(VegaConnectorCard, {
      key: card.id, t, card, busy,
      recheck: id => { void load({ action: 'recheck', id }) },
      toggle: (id, enabled) => { void load({ action: 'toggle', id, enabled }) },
    })))
}
