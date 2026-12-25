// 全局设置页：精简直观的模型与投递方式选择。
// 连接器的开关不在这里：每个连接器在自己的健康卡片上开关（见 connectors.js），设置表单不再单独放 GitLab 通知。
Object.assign(dict.zh, {
  setTitle: '设置',
  setHeading: '设置',
  setModelTitle: '后台模型',
  setModelAuto: '自动',
  setModelFollow: '跟随主对话',
  setBusyTitle: '繁忙时投递',
  'setBusy.follow-dsh': '跟随 DSH',
  'setBusy.steer': '插话',
  'setBusy.wait-idle': '等空闲',
  'setBusy.queue': '排队',
  setSave: '保存',
  setSaved: '已保存',
  setLoading: '加载中…',
  setOffline: '暂时无法读取设置，请稍后刷新。',
})

Object.assign(dict.en, {
  setTitle: 'Settings',
  setHeading: 'Settings',
  setModelTitle: 'Background model',
  setModelAuto: 'Auto',
  setModelFollow: 'Follow main chat',
  setBusyTitle: 'When session is busy',
  'setBusy.follow-dsh': 'Follow DSH',
  'setBusy.steer': 'Steer',
  'setBusy.wait-idle': 'Wait until idle',
  'setBusy.queue': 'Queue',
  setSave: 'Save',
  setSaved: 'Saved',
  setLoading: 'Loading…',
  setOffline: 'Settings are unavailable. Refresh in a moment.',
})

const settingsCss = `
  .vg-page.vg-settings{box-sizing:border-box;overscroll-behavior:contain}
  .vg-settings .vg-wrap{max-width:550px;margin-inline:auto}
  .vg-settings .vg-set-body{display:grid;gap:12px;margin-top:14px;grid-template-columns:minmax(0,1fr)}
  .vg-settings .vg-set-card{display:grid;gap:8px;background:var(--dsw-alias-bg-layer-1);border-radius:12px;padding:13px 14px;border:1px solid var(--vg-line)}
  .vg-settings select{width:100%;appearance:auto;font:inherit;background:var(--dsw-alias-bg-base);color:inherit;border:1px solid var(--vg-line);padding:8px 11px;border-radius:9px;text-overflow:ellipsis}
  .vg-settings select:focus-visible{outline:2px solid var(--vg-accent);outline-offset:2px}
  .vg-settings .vg-set-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
  .vg-settings .vg-set-actions button{min-height:34px;padding-inline:14px}
`

function VegaSettingsForm({ t, data, busy, submit }) {
  const savedFast = typeof data.fastModel === 'string' ? data.fastModel : ''
  const savedBusy = ['follow-dsh', 'steer', 'wait-idle', 'queue'].includes(data.busyDelivery) ? data.busyDelivery : 'follow-dsh'
  const [fastDraft, setFastDraft] = useState(savedFast)
  const [busyDraft, setBusyDraft] = useState(savedBusy)
  const models = Array.isArray(data.availableModels) ? data.availableModels : []
  const byProvider = new Map()
  for (const m of models) {
    if (!m || typeof m.value !== 'string') continue
    const group = m.provider || m.providerId || 'Models'
    if (!byProvider.has(group)) byProvider.set(group, [])
    byProvider.get(group).push(m)
  }
  const picked = models.find(m => m.value === fastDraft)
  const unlisted = fastDraft && fastDraft !== 'off' && !picked
  const dirty = fastDraft !== savedFast || busyDraft !== savedBusy

  return h(React.Fragment, null,
    h('label', { className: 'vg-set-card' },
      h('strong', null, t('setModelTitle')),
      h('select', {
        disabled: busy,
        value: fastDraft,
        onChange: event => setFastDraft(event.target.value),
      },
      h('option', { value: '' }, t('setModelAuto')),
      h('option', { value: 'off' }, t('setModelFollow')),
      unlisted && h('option', { value: fastDraft }, fastDraft),
      [...byProvider.entries()].map(([providerName, items]) => h('optgroup', { key: providerName, label: providerName },
        items.map(m => h('option', { key: m.value, value: m.value }, m.name)))))),
    h('label', { className: 'vg-set-card' },
      h('strong', null, t('setBusyTitle')),
      h('select', {
        disabled: busy,
        value: busyDraft,
        onChange: event => setBusyDraft(event.target.value),
      },
      ['follow-dsh', 'steer', 'wait-idle', 'queue'].map(mode => h('option', { key: mode, value: mode }, t('setBusy.' + mode))))),
    h('div', { className: 'vg-set-actions' },
      button(t('setSave'), () => submit({
        action: 'save',
        revision: data.revision,
        fastModel: fastDraft,
        busyDelivery: busyDraft,
      }), busy || !dirty, 'vg-primary'),
      dirty && button(t('cancel'), () => { setFastDraft(savedFast); setBusyDraft(savedBusy) }, busy, 'vg-quiet')))
}

function VegaSettingsPage({ ctx, t, back, close }) {
  const [view, setView] = useState({ busy: true, data: null, notice: '', error: '' })
  const heading = useRef(null)
  const pending = useRef(null)

  async function load(command) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setView(old => ({ ...old, busy: true, error: '', ...(command ? {} : { notice: '' }) }))
    try {
      const response = await request(ctx, command ? { mode: 'settings', command } : { mode: 'settings' }, controller.signal)
      if (controller.signal.aborted) return
      const next = response?.ok && response.snapshot?.settings
      if (!next || typeof next.revision !== 'string' || !Array.isArray(next.availableModels)) throw new Error('unavailable')
      setView({ busy: false, data: next, notice: command ? 'setSaved' : '', error: '' })
    } catch {
      if (!controller.signal.aborted) {
        setView(old => ({ ...old, busy: false, error: 'setOffline', notice: '' }))
      }
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }

  React.useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true })
    void load()
    return () => { pending.current?.abort(); pending.current = null }
  }, [])

  const { data, busy, notice, error } = view
  return h('div', { className: 'vg-page vg-settings' },
    h('style', null, settingsCss),
    h('div', { className: 'vg-wrap' },
      h('header', { className: 'vg-head' },
        h('div', { className: 'vg-flex vg-apart' },
          button(t('flowBack'), back, false, 'vg-quiet'),
          h('div', { className: 'vg-flex' },
            button(t('refresh'), () => { void load() }, busy, 'vg-quiet'),
            button('×', () => close(), false, 'vg-quiet vg-close', { title: t('exit'), 'aria-label': t('exit') }))),
        h('h1', { tabIndex: -1, ref: heading }, t('setHeading'))),
      h('div', { className: 'vg-set-body' },
        busy && !data && h('div', { className: 'vg-meta', role: 'status' }, t('setLoading'),
          h('progress', { 'aria-label': t('setLoading') })),
        notice && h('p', { role: 'status', className: 'vg-meta vg-ok' }, t(notice)),
        error && h('p', { role: 'alert', className: 'vg-error' }, t(error)),
        data && h(VegaSettingsForm, {
          key: data.revision,
          t,
          data,
          busy,
          submit: cmd => { void load(cmd) },
        }),
        h(VegaConnectorsCards, { ctx, t, revision: data?.revision }))))
}
