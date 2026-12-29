// 连接信息只保存在本次页面内，操作必须使用本人刚刚查看的版本。
const DING_MAX_GROUPS = 20
// 单聊发送人黑名单的上限：与宿主端的校验一致；名字或 id 以逗号、顿号、分号或换行分隔。
const DING_MAX_SENDERS = 50
const DING_SENDER_MAX = 64

function dingDraft(data) {
  const account = data.selected ?? (data.accounts.length === 1 ? data.accounts[0].id : '')
  const groupIds = !!data.selected && Array.isArray(data.groupIds)
    ? [...new Set(data.groupIds.filter(x => typeof x === 'string' && x))].slice(0, DING_MAX_GROUPS)
    : []
  return {
    account,
    o2o: data.o2o === true,
    atMe: data.atMe === true,
    whitelistGroups: groupIds.length > 0,
    groupIds,
    ignoreText: Array.isArray(data.ignoreSenders) ? data.ignoreSenders.join(', ') : '',
  }
}

/** 输入框里的发送人列表：按分隔符拆开、去空白、去重；超限或单条过长时 invalid，宿主端同样会拒绝。 */
function parseIgnoreSenders(text) {
  const list = []
  let invalid = false
  for (const raw of String(text ?? '').split(/[,，、;；\n]+/)) {
    const name = raw.trim()
    if (!name || list.includes(name)) continue
    if (name.length > DING_SENDER_MAX) invalid = true
    list.push(name)
  }
  if (list.length > DING_MAX_SENDERS) invalid = true
  return { list: invalid ? [] : list, invalid }
}

function dingChange(draft, key, value) {
  const next = { ...draft, [key]: value }
  if (key === 'account') {
    next.whitelistGroups = false
    next.groupIds = []
  }
  if (key === 'whitelistGroups' && value === false) {
    next.groupIds = []
  }
  return next
}

function dingConsent(data, draft) {
  const { account, o2o, atMe, whitelistGroups = false, groupIds = [] } = draft
  const picked = whitelistGroups ? [...new Set(groupIds)].slice(0, DING_MAX_GROUPS) : []
  if (!account || !data.accounts.some(a => a.id === account) || (data.selected && data.selected !== account)) return null
  if (whitelistGroups && (picked.length === 0 || groupIds.length > DING_MAX_GROUPS)) return null
  if (!(o2o || atMe || picked.length > 0)) return null
  const hadGroups = Array.isArray(data.groupIds) && data.groupIds.length > 0
  // 黑名单只对单聊生效：不听单聊时不随命令保存，也就不校验。
  const ignored = o2o ? parseIgnoreSenders(draft.ignoreText) : { list: [], invalid: false }
  if (ignored.invalid) return null
  const hadIgnored = Array.isArray(data.ignoreSenders) && data.ignoreSenders.length > 0
  return {
    action: 'connect',
    revision: data.revision,
    account,
    o2o,
    atMe,
    ...(picked.length > 0 || hadGroups ? { groupIds: picked } : {}),
    ...(ignored.list.length > 0 || (o2o && hadIgnored) ? { ignoreSenders: ignored.list } : {}),
  }
}

// 只读轮询最多约十秒。变更回执丢失、宿主重载或重复点击均不重放命令。
function dingDriver(call, publish, after = (cb, ms) => {
  const timer = setTimeout(cb, ms)
  return () => clearTimeout(timer)
}) {
  const controller = new AbortController()
  const { signal } = controller
  let pending = false
  let cancel
  let data
  async function load(command, attempt = 0, notice = '', awaitingSkip = false) {
    if (pending || signal.aborted || (command && (!data || command.revision !== data.revision || cancel))) return
    cancel?.()
    cancel = undefined
    pending = true
    if (!attempt) publish({ data, busy: true })
    let refresh = false
    let error = ''
    try {
      const response = await call(command ? { mode: 'connection', command } : { mode: 'connection' }, signal)
      if (signal.aborted) return
      const next = response?.ok && response.snapshot?.connection
      if (!next || !Object.hasOwn(dict.zh, 'ding.' + next.status) || !Array.isArray(next.accounts) ||
          !Array.isArray(next.channels) || typeof next.revision !== 'string') throw new Error('unavailable')
      data = next
      if (command) {
        notice = 'dingSaved'
        awaitingSkip = command.action === 'skip'
      }
      refresh = next.status === 'connecting' || next.status === 'retrying'
    } catch {
      if (signal.aborted) return
      if (command) notice = 'dingUncertain'
      error = 'dingOffline'
      refresh = !!notice || attempt > 0
    } finally { pending = false }
    const wait = [650, 1400, 2600, 4500][attempt]
    if (refresh && wait) {
      cancel = after(() => load(undefined, attempt + 1, notice, awaitingSkip), wait)
      publish({ data, busy: true, notice })
    } else {
      if (error) data = undefined
      const skipped = awaitingSkip && !refresh && data?.needsSetup === false && !data.selected
      publish({ data, notice, error, busy: false, skipped })
    }
  }
  return { load, dispose() { controller.abort(); cancel?.() } }
}

Object.assign(dict.zh, {
  dingTitle: '钉钉连接', dingWelcome: '让 Vega 跟进钉钉回信',
  dingIntro: '相关回复会回到发起工作的会话。你也可以先用 Vega，稍后在「活动」里连接钉钉。',
  dingAccount: '钉钉账号', dingChoose: '请选择账号', dingCurrent: '当前账号', dingScope: '监听范围', dingNoScope: '请至少选择一类消息。',
  dingDirect: '单聊消息', dingMention: '群里 @我的消息', dingGroups: '指定群普通消息（白名单）',
  dingGroupHelp: '只接收下方勾选群里的普通消息并进入 Vega；未勾选的群不会订阅普通消息。群里 @你的消息始终接收。',
  dingGroupPicked: '已选 {count} / {max} 个群',
  dingGroupSearch: '搜索群名称（如：上线、发布、项目名）…', dingGroupClearSearch: '清除搜索',
  dingClearSelected: '清空已选 ({count})',
  dingBadgeMuted: '免打扰', dingBadgeIncluded: '已选择',
  dingGroupEmpty: '没有匹配的群聊', dingGroupUnavailable: '暂未读取到群列表，请确认 DWS 登录状态后刷新。',
  dingIncludeNeedOne: '请至少勾选 1 个要加入白名单的群（最多 {max} 个）。',
  dingIncludeNote: '白名单：所选群里的每条普通消息都会原样进入 Vega，由 Vega 判断交给哪个会话，不按内容过滤。',
  dingSummaryInclude: '指定群普通消息（白名单 {count} 个群）',
  dingIgnore: '忽略的单聊发送人', dingIgnorePlaceholder: '名字或 id，多个用逗号分隔，最多 50 个',
  dingIgnoreHelp: '这些发送人的单聊在连接器收到时就丢弃：不进账本、不进 Vega，也不用于召回。按名字或 id 精确匹配；群里的同名发送人不受影响。',
  dingIgnoreInvalid: '最多 {max} 个发送人，每个不超过 {length} 个字符。',
  dingSummaryIgnore: '忽略 {count} 个单聊发送人',
  dingLifetime: '单聊、@我 和白名单群里的普通消息会唤醒会话分析原文，短回复可能补读同一会话的上下文，可能产生模型费用。断线或重启后按原范围补收最多 48 小时。首次连接和主动暂停期间不补收。',
  dingConsent: '确认并开始监听', dingEdit: '更改范围', dingSave: '保存范围', dingSaveResume: '保存并恢复监听',
  dingSkip: '暂不连接，先用 Vega', dingNext: '进入 Vega 对话', dingPause: '暂停监听', dingResume: '恢复监听',
  dingDisconnect: '断开连接', dingConfirm: '确认断开', dingDisconnectNote: '将停止钉钉监听并解除绑定。下次连接需重新确认账号和范围。',
  dingRetry: '重试监听', dingScan: '重新检测', dingChecking: '正在检查钉钉连接…', dingUpdating: '正在核对最新状态…',
  dingOffline: '暂时无法读取连接状态，请稍后刷新。', dingUncertain: '未收到明确回执，请先核对状态。不会自动重复操作。',
  dingSaved: '设置已提交，以下为当前连接状态。',
  'ding.setup': '待确认', 'ding.off': '未连接', 'ding.paused': '已暂停', 'ding.connected': '监听中',
  'ding.connecting': '正在应用设置', 'ding.retrying': '正在重连', 'ding.failed': '连接失败',
  'ding.missing': '未找到 DWS', 'ding.login': '请登录钉钉', 'ding.changed': '账号已变化', 'ding.disabled': '钉钉来源已停用',
  'dingHelp.missing': '请在运行 DSH 的电脑上安装钉钉工作台命令行工具 DWS，确保终端能找到 dws。完成后重新检测。',
  'dingHelp.login': '请在运行 DSH 的电脑上打开终端，执行 dws login 并完成钉钉授权，再点「重新检测」。',
  'dingHelp.changed': '无法核实原绑定账号。请切回原账号后重新检测，或断开连接后选择新账号并重新确认。',
  'ding.configured': '由宿主配置管理',
  'dingHelp.configured': '监听由插件配置控制，可能正在接收消息。请在 DSH 插件配置中检查或修改范围。切回 managed 模式后可在这里管理。',
  'dingHelp.disabled': '宿主配置已禁用钉钉。请先在 Vega 插件配置中开启 dwsEnabled。',
  'dingHelp.paused': '暂停期间不监听钉钉。恢复时沿用已确认的账号和范围。',
  'dingHelp.failed': '请检查网络、DWS 登录状态和消息读取权限，再重试。',
  'dingHelp.retrying': '部分订阅未就绪，Vega 正在尝试恢复。',
  'dingHelp.connecting': '设置生效需要几秒钟。若刷新后仍未更新，请到「插件」重新加载 Vega。', 'dingHelp.connected': '将持续接收新消息，直到你暂停或断开。',
  'dingScope.base': '单聊与 @我', 'dingScope.configured': '指定群聊',
  'dingState.ready': '已就绪', 'dingState.retrying': '重连中', 'dingState.failed': '未就绪',
})
Object.assign(dict.en, {
  dingTitle: 'DingTalk connection', dingWelcome: 'Follow DingTalk replies with Vega',
  dingIntro: 'Relevant replies go back to the conversation that started the work. You can also connect later in Activity.',
  dingAccount: 'DingTalk account', dingChoose: 'Choose an account', dingCurrent: 'Current account', dingScope: 'Listen for', dingNoScope: 'Select at least one message type.',
  dingDirect: 'Direct messages', dingMention: 'Group messages that mention me', dingGroups: 'Whitelisted group messages',
  dingGroupHelp: 'Only receives regular messages from the groups you select below; unselected groups are not subscribed. Group mentions always arrive.',
  dingGroupPicked: '{count} / {max} selected',
  dingGroupSearch: 'Search group name (e.g. release, deploy, project)…', dingGroupClearSearch: 'Clear',
  dingClearSelected: 'Clear selected ({count})',
  dingBadgeMuted: 'Muted', dingBadgeIncluded: 'Selected',
  dingGroupEmpty: 'No matching groups', dingGroupUnavailable: 'Group list is not available yet. Check your DWS sign-in and refresh.',
  dingIncludeNeedOne: 'Select at least 1 group for the whitelist (up to {max}).',
  dingIncludeNote: 'Whitelist: every regular message of the selected groups enters Vega as it is, and Vega decides which session gets it. Nothing is filtered by content.',
  dingSummaryInclude: 'Whitelisted group messages ({count} groups)',
  dingIgnore: 'Ignored direct-chat senders', dingIgnorePlaceholder: 'Names or ids, comma-separated, up to 50',
  dingIgnoreHelp: 'Direct chats of these senders are dropped by the connector as they arrive: no ledger row, nothing to Vega, nothing to recall. Exact match on the name or the id; the same sender in a group is not affected.',
  dingIgnoreInvalid: 'At most {max} senders, each up to {length} characters.',
  dingSummaryIgnore: '{count} direct-chat senders ignored',
  dingLifetime: 'Direct messages, mentions and the regular messages of whitelisted groups wake a session and may incur model charges. Short replies may include recent chat context. After interruptions, Vega checks up to 48 hours within your selected scope. First connection and manual pauses are excluded.',
  dingConsent: 'Confirm and start listening', dingEdit: 'Change scope', dingSave: 'Save changes', dingSaveResume: 'Save and resume',
  dingSkip: 'Use Vega without DingTalk', dingNext: 'Open Vega chat', dingPause: 'Pause listening', dingResume: 'Resume listening',
  dingDisconnect: 'Disconnect', dingConfirm: 'Confirm disconnect', dingDisconnectNote: 'Listening will stop and your account will be unlinked. Confirm the account and scope again to reconnect.',
  dingRetry: 'Retry listening', dingScan: 'Check again', dingChecking: 'Checking DingTalk connection…', dingUpdating: 'Checking the latest status…',
  dingOffline: 'Connection status is unavailable. Refresh in a moment.', dingUncertain: 'The change could not be confirmed. Check the status before trying again. It will not be resubmitted automatically.',
  dingSaved: 'Settings submitted. Check the current connection status below.',
  'ding.setup': 'Needs confirmation', 'ding.off': 'Not connected', 'ding.paused': 'Paused', 'ding.connected': 'Listening',
  'ding.connecting': 'Applying settings', 'ding.retrying': 'Reconnecting', 'ding.failed': 'Connection failed',
  'ding.missing': 'DWS not found', 'ding.login': 'Sign in to DingTalk', 'ding.changed': 'Account changed', 'ding.disabled': 'DingTalk disabled',
  'dingHelp.missing': 'Install the DingTalk DWS command-line tool on the computer running DSH. Make sure your terminal can find dws, then check again.',
  'dingHelp.login': 'Open a terminal on the computer running DSH, run dws login, authorize DingTalk, then check again.',
  'dingHelp.changed': 'The linked account is unavailable. Switch back and check again, or disconnect and confirm a new account.',
  'ding.configured': 'Managed by host',
  'dingHelp.configured': 'The plugin configuration controls listening and may be receiving messages. Review the scope in DSH or switch to managed mode to use these controls.',
  'dingHelp.disabled': 'DingTalk is disabled in the host configuration. Enable dwsEnabled in the Vega plugin first.',
  'dingHelp.paused': 'DingTalk listening is paused. Resume with the confirmed account and scope.',
  'dingHelp.failed': 'Check your network, DWS sign-in and message permissions, then retry.',
  'dingHelp.retrying': 'Vega is trying to restore the unavailable subscriptions.',
  'dingHelp.connecting': 'Changes can take a few seconds. If refreshing does not help, reload Vega in Plugins.', 'dingHelp.connected': 'Vega will listen for new messages until you pause or disconnect.',
  'dingScope.base': 'Direct messages and mentions', 'dingScope.configured': 'Selected groups',
  'dingState.ready': 'Ready', 'dingState.retrying': 'Reconnecting', 'dingState.failed': 'Unavailable',
})

const dingCss = `
  .vg-page.vg-ding{box-sizing:border-box;overscroll-behavior:contain}
  .vg-ding .vg-wrap{max-width:550px;margin-inline:auto}
  .vg-ding-start .vg-wrap{padding:calc(var(--dsh-frame-top-clearance,0px) + clamp(24px,6vh,76px)) 22px 36px}
  .vg-ding-start .vg-head{display:grid;gap:9px}
  .vg-ding-start h1{font-size:clamp(21px,5cqi,26px)}
  .vg-ding-start .vg-logo{height:28px;width:28px}
  .vg-ding .vg-ding-body{display:grid;gap:16px;margin-top:16px;grid-template-columns:minmax(0,1fr)}
  .vg-ding :is(.vg-list,.vg-notice){margin:0}
  .vg-ding .vg-list{overflow:hidden}
  .vg-ding .vg-ding-field{display:grid;gap:8px}
  .vg-ding .vg-ding-options{margin:0;padding:0;border:0;display:grid;gap:10px}
  .vg-ding .vg-ding-options legend{padding:0;margin-bottom:8px;font-weight:600}
  .vg-ding .vg-ding-option{display:flex;gap:11px;align-items:start;padding:12px 14px;cursor:pointer}
  .vg-ding .vg-ding-option+.vg-ding-option{border-top:1px solid var(--vg-line)}
  .vg-ding .vg-ding-option:hover{background:var(--vg-tint)}
  .vg-ding .vg-ding-option:has(:disabled){color:var(--vg-muted);cursor:default}
  .vg-ding .vg-ding-option input{appearance:auto;accent-color:var(--vg-accent);width:16px;height:16px;margin:3px 0 0;flex:none;cursor:inherit}
  .vg-ding .vg-ding-option small{display:block;line-height:1.55;margin-top:3px}
  .vg-ding select{width:100%;appearance:auto;font:inherit;background:var(--dsw-alias-bg-layer-1);color:inherit;border:1px solid var(--vg-line);padding:9px 12px;border-radius:10px;text-overflow:ellipsis}
  .vg-ding select:focus-visible{outline:2px solid var(--vg-accent);outline-offset:2px}
  .vg-ding .vg-ding-field strong{font-weight:600}
  .vg-ding .vg-ding-field input[type=text]{width:100%;min-height:36px;font:inherit;background:var(--dsw-alias-bg-layer-1);color:inherit;border:1px solid var(--vg-line);padding:9px 12px;border-radius:10px}
  .vg-ding .vg-ding-field input[type=text]:focus-visible{outline:2px solid var(--vg-accent);outline-offset:2px}
  .vg-ding .vg-ding-field small{line-height:1.55}
  .vg-ding .vg-ding-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
  .vg-ding .vg-ding-actions button{min-height:36px;padding-inline:14px}
  .vg-ding .vg-ding-status{display:grid;gap:7px;background:var(--dsw-alias-bg-layer-1);border-radius:12px;padding:14px;border:1px solid var(--vg-line)}
  .vg-ding .vg-ding-dot:before{content:'';height:7px;width:7px;border-radius:50%;background:currentColor;flex:none}
  .vg-ding .vg-ding-end{border-top:1px solid var(--vg-line);padding-top:12px}
  .vg-ding .vg-group-panel{border-top:1px solid var(--vg-line);padding:13px 14px 14px;display:grid;gap:11px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 45%,var(--dsw-alias-bg-layer-1))}
  .vg-ding .vg-group-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .vg-ding .vg-group-search-wrap{position:relative;flex:1 1 200px;display:flex;align-items:center}
  .vg-ding .vg-group-search{width:100%;min-height:32px;padding:5px 28px 5px 10px;border-radius:8px;border:1px solid var(--vg-line);background:var(--dsw-alias-bg-base);color:inherit;font:inherit;font-size:12.5px}
  .vg-ding .vg-group-clear{position:absolute;inset-inline-end:5px;border:0;background:transparent;color:var(--vg-muted);cursor:pointer;font-size:15px;line-height:1;padding:3px 5px;border-radius:5px}
  .vg-ding .vg-group-clear:hover{color:var(--vg-ink);background:var(--vg-tint)}
  .vg-ding .vg-mini-btn{min-height:28px;padding:3px 9px;font-size:12px;border-radius:7px}
  .vg-ding .vg-group-list{max-height:220px;overflow:auto;overscroll-behavior:contain;border:1px solid var(--vg-line);border-radius:10px;background:var(--dsw-alias-bg-base);display:grid}
  .vg-ding .vg-group-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 11px;cursor:pointer;font-size:13px}
  .vg-ding .vg-group-row+.vg-group-row{border-top:1px solid color-mix(in srgb,var(--vg-line) 65%,transparent)}
  .vg-ding .vg-group-row:hover{background:var(--vg-tint)}
  .vg-ding .vg-group-main{display:flex;align-items:center;gap:9px;min-width:0;flex:1}
  .vg-ding .vg-group-main input{width:15px;height:15px;flex:none;accent-color:var(--vg-accent);cursor:inherit}
  .vg-ding .vg-group-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .vg-ding .vg-badge-included{color:var(--dsw-alias-link);background:color-mix(in srgb,var(--vg-accent) 11%,transparent)}
  @container (max-width:380px){.vg-ding-start .vg-wrap{padding-inline:14px}.vg-ding .vg-ding-actions .vg-primary{width:100%}}
`

function DingGroupPicker({ t, groups, draft, busy, onUpdate }) {
  const [query, setQuery] = useState('')
  const picked = new Set(draft.groupIds || [])
  const keyword = query.trim().toLowerCase()
  const ordered = [...(groups ?? [])].sort((a, b) => {
    const sa = picked.has(a.id) ? 0 : 1, sb = picked.has(b.id) ? 0 : 1
    if (sa !== sb) return sa - sb
    return Number(a.muted) - Number(b.muted) || a.name.localeCompare(b.name, 'zh-CN')
  })
  const filtered = keyword ? ordered.filter(g => g.name.toLowerCase().includes(keyword)) : ordered
  const atLimit = picked.size >= DING_MAX_GROUPS
  const toggleGroup = id => {
    const next = new Set(picked)
    if (next.has(id)) next.delete(id)
    else if (next.size < DING_MAX_GROUPS) next.add(id)
    onUpdate({ ...draft, groupIds: [...next] })
  }

  return h('div', { className: 'vg-group-panel' },
    h('div', { className: 'vg-flex vg-apart' },
      h('p', { className: 'vg-meta' }, t('dingIncludeNote')),
      pill(t('dingGroupPicked', { count: picked.size, max: DING_MAX_GROUPS }), picked.size === 0 ? 'vg-error' : 'vg-accent')),
    groups && groups.length > 0 ? h(React.Fragment, null,
      h('div', { className: 'vg-group-toolbar' },
        h('div', { className: 'vg-group-search-wrap' },
          h('input', {
            type: 'text', className: 'vg-group-search', value: query, disabled: busy,
            placeholder: t('dingGroupSearch'),
            onChange: e => setQuery(e.target.value),
          }),
          query && h('button', {
            type: 'button', className: 'vg-group-clear', title: t('dingGroupClearSearch'),
            'aria-label': t('dingGroupClearSearch'), onClick: () => setQuery(''),
          }, '×')),
        !keyword && picked.size > 0 && button(
          t('dingClearSelected', { count: picked.size }),
          () => onUpdate({ ...draft, groupIds: [] }), busy, 'vg-mini-btn vg-quiet')),
      filtered.length > 0 ? h('div', { className: 'vg-group-list' },
        filtered.map(g => {
          const checked = picked.has(g.id)
          const disabled = busy || (!checked && atLimit)
          const badge = checked ? pill(t('dingBadgeIncluded'), 'vg-badge-included') : g.muted ? pill(t('dingBadgeMuted')) : null
          return h('label', { key: g.id, className: 'vg-group-row' },
            h('span', { className: 'vg-group-main' },
              h('input', {
                type: 'checkbox', checked, disabled,
                onChange: () => toggleGroup(g.id),
              }),
              h('span', { className: 'vg-group-name', dir: 'auto', title: g.name }, g.name)),
            badge)
        }))
        : h('div', { className: 'vg-empty' }, t('dingGroupEmpty')),
      picked.size === 0 && h('p', { role: 'status', className: 'vg-error', style: { fontSize: '12px' } }, t('dingIncludeNeedOne', { max: DING_MAX_GROUPS })))
      : h('p', { className: 'vg-meta' }, t('dingGroupUnavailable')))
}

function dingGroupSummaryLabel(t, data) {
  const count = Array.isArray(data.groupIds) ? data.groupIds.length : 0
  return count > 0 ? t('dingSummaryInclude', { count }) : null
}

function dingIgnoreSummaryLabel(t, data) {
  const count = Array.isArray(data.ignoreSenders) ? data.ignoreSenders.length : 0
  return data.o2o && count > 0 ? t('dingSummaryIgnore', { count }) : null
}

function DingScope({ t, data, busy, submit, cancel }) {
  const [draft, update] = useState(() => dingDraft(data))
  const groups = Array.isArray(data.availableGroups) ? data.availableGroups : null
  const change = (key, value) => update(old => dingChange(old, key, value))
  const command = dingConsent(data, draft)
  const selected = data.accounts.findIndex(row => row.id === draft.account)
  const accountName = row => row.current ? row.label + ' · ' + t('dingCurrent') : row.label
  function choice(key, label, help) {
    return h('label', { className: 'vg-ding-option' },
      h('input', { type: 'checkbox', checked: draft[key], disabled: busy,
        onChange: event => change(key, event.target.checked) }),
      h('span', null, t(label), help && h('small', { className: 'vg-meta' }, t(help))))
  }
  return h(React.Fragment, null,
    !data.selected && h('label', { className: 'vg-ding-field' }, h('strong', null, t('dingAccount')),
      h('select', { disabled: busy, value: String(selected),
        onChange: event => change('account', data.accounts[Number(event.target.value)]?.id ?? '') },
      h('option', { value: '-1', disabled: true }, t('dingChoose')),
      data.accounts.map((row, i) => h('option', { key: i, value: String(i), dir: 'auto' }, accountName(row))))),
    h('fieldset', { className: 'vg-ding-options' }, h('legend', null, t('dingScope')),
      h('div', { className: 'vg-list' }, choice('o2o', 'dingDirect'), choice('atMe', 'dingMention'),
        choice('whitelistGroups', 'dingGroups', 'dingGroupHelp'),
        draft.whitelistGroups && h(DingGroupPicker, { t, groups, draft, busy, onUpdate: update })),
      // 单聊开着时才有黑名单可填；填写内容只在确认范围时随命令保存。
      draft.o2o && h(React.Fragment, null,
        h('label', { className: 'vg-ding-field' }, h('strong', null, t('dingIgnore')),
          h('input', { type: 'text', value: draft.ignoreText ?? '', disabled: busy, dir: 'auto',
            placeholder: t('dingIgnorePlaceholder'), 'aria-label': t('dingIgnore'),
            onChange: event => change('ignoreText', event.target.value) }),
          h('small', { className: 'vg-meta' }, t('dingIgnoreHelp'))),
        parseIgnoreSenders(draft.ignoreText).invalid && h('p', { role: 'status', className: 'vg-error', style: { fontSize: '12px' } },
          t('dingIgnoreInvalid', { max: DING_MAX_SENDERS, length: DING_SENDER_MAX })))),
    !(draft.whitelistGroups || draft.o2o || draft.atMe) && h('p', { role: 'status', className: 'vg-meta' }, t('dingNoScope')),
    h('p', { className: 'vg-meta' }, t('dingLifetime')),
    h('div', { className: 'vg-ding-actions' },
      button(t(data.selected ? data.status === 'paused' ? 'dingSaveResume' : 'dingSave' : 'dingConsent'),
        () => { if (command) submit(command) }, busy || !command, 'vg-primary'),
      data.selected && button(t('cancel'), cancel, busy, 'vg-quiet')))
}

function DingStatus({ t, data, busy, submit }) {
  const [editing, edit] = useState(false)
  const [confirming, confirm] = useState(false)
  const { status, selected, revision } = data
  const bound = data.accounts.find(a => a.id === selected)
  const change = action => submit({ action, revision })
  const canEdit = bound && ['connected', 'paused', 'failed', 'retrying'].includes(status)
  const form = editing && canEdit || !selected && (status === 'setup' || status === 'off') && data.accounts.length > 0
  const problem = ['missing', 'login', 'changed', 'failed'].includes(status)
  const color = status === 'connected' ? 'vg-ok' : problem ? 'vg-error' : ''
  const scope = [data.o2o && t('dingDirect'), data.atMe && t('dingMention')].filter(Boolean)
  const summary = [...scope, dingGroupSummaryLabel(t, data), dingIgnoreSummaryLabel(t, data)].filter(Boolean)
  return h(React.Fragment, null,
    h('section', { className: 'vg-ding-status', 'aria-live': 'polite' },
      h('div', { className: 'vg-flex vg-apart' },
        bound && h('strong', { dir: 'auto' }, bound.label),
        pill(t('ding.' + status), 'vg-ding-dot ' + color)),
      Object.hasOwn(dict.zh, 'dingHelp.' + status) && h('p', { className: 'vg-meta' }, t('dingHelp.' + status)),
      selected && !form && summary.length > 0 && h('p', null, summary.join(' · ')),
      !form && data.channels.map(({ scope: key, state }, i) => h('div', { key: i, className: 'vg-flex vg-apart vg-meta' },
        h('span', null, key === 'base' && scope.length === 1 ? scope[0] : t('dingScope.' + key)),
        h('span', { className: state === 'ready' ? 'vg-ok' : state === 'failed' ? 'vg-error' : '' }, t('dingState.' + state))))),
    form ? h(DingScope, { t, data, busy, submit, cancel: () => edit(false) })
      : h('div', { className: 'vg-ding-actions' },
        problem && button(t('dingScan'), () => submit(), busy),
        selected && data.active && ['failed', 'retrying'].includes(status) &&
          button(t('dingRetry'), () => change('retry'), busy, 'vg-primary'),
        selected && data.active && status !== 'connecting' && button(t('dingPause'), () => change('pause'), busy),
        status === 'paused' && bound && button(t('dingResume'), () => change('resume'), busy, 'vg-primary'),
        canEdit && button(t('dingEdit'), () => { confirm(false); edit(true) }, busy)),
    selected && !form && status !== 'disabled' && status !== 'connecting' && h('section', { className: 'vg-ding-end' },
      confirming ? h('div', { className: 'vg-ding-field' }, h('p', null, t('dingDisconnectNote')),
        h('div', { className: 'vg-ding-actions' }, button(t('dingConfirm'), () => change('disconnect'), busy, 'vg-danger'),
          button(t('cancel'), () => confirm(false), busy)))
        : button(t('dingDisconnect'), () => confirm(true), busy, 'vg-quiet vg-error')))
}

// 代次切换时重建整个控制页，不沿用上一次连接里的账号、草稿或待执行操作。
function DingTalkConnection(props) {
  const connection = props.ctx.connection
  const subscribe = React.useCallback(notify => {
    const off = connection.generation.subscribe(notify)
    const offState = connection.state.subscribe(notify)
    return () => { off(); offState() }
  }, [connection])
  const generation = useSyncExternalStore(subscribe, () => connectionKey(connection))
  return h(DingPage, { ...props, generation, key: generation ?? 'offline' })
}

function DingPage({ ctx, t, generation, first, next, back, close }) {
  const [view, setView] = useState({ busy: true })
  const driver = useRef(null)
  const heading = useRef(null)
  const offline = generation === undefined
  const { data, notice, error } = view
  const busy = !offline && view.busy
  const welcome = first && data?.needsSetup
  React.useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true })
    if (offline) return
    const active = () => connectionKey(ctx.connection) === generation
    const current = dingDriver((input, signal) => {
      if (!active()) throw new Error('offline')
      return request(ctx, input, signal)
    }, update => {
      if (!active()) return
      if (first && update.skipped) next()
      else setView(update)
    })
    driver.current = current
    void current.load()
    return () => { current.dispose(); driver.current = null }
  }, [generation])
  const submit = command => { void driver.current?.load(command) }
  return h('div', { className: 'vg-page vg-ding' + (first ? ' vg-ding-start' : '') },
    h('style', null, dingCss),
    h('div', { className: 'vg-wrap' },
      h('header', { className: 'vg-head' },
        h('div', { className: 'vg-flex vg-apart' },
          first ? h('div', { className: 'vg-flex' }, h('span', { className: 'vg-logo' }, h(Icon)), h('strong', null, t('name')))
            : button(t('flowBack'), back, false, 'vg-quiet'),
          h('div', { className: 'vg-flex' },
            button(t('refresh'), () => submit(), busy || offline, 'vg-quiet'),
            button('×', () => close(), false, 'vg-quiet vg-close', { title: t('exit'), 'aria-label': t('exit') }))),
        h('h1', { tabIndex: -1, ref: heading }, t(welcome ? 'dingWelcome' : 'dingTitle')),
        welcome && h('p', { className: 'vg-meta' }, t('dingIntro'))),
      h('div', { className: 'vg-ding-body' },
        busy && h('div', { className: 'vg-meta', role: 'status' }, t(data ? 'dingUpdating' : 'dingChecking'),
          h('progress', { 'aria-label': t('dingChecking') })),
        notice && h('p', { role: 'status', className: 'vg-meta' }, t(notice)),
        (error || offline) && h('p', { role: 'alert', className: 'vg-error' }, t('dingOffline')),
        data && h(DingStatus, { key: data.revision + ':' + data.status, t, data, busy, submit }),
        data?.needsSetup && !data.selected && h('div', { className: 'vg-ding-actions' },
          button(t('dingSkip'), () => submit({ action: 'skip', revision: data.revision }), busy, 'vg-quiet')),
        first && data && !data.needsSetup && data.status !== 'connecting' && h('div', { className: 'vg-ding-actions' },
          button(t('dingNext'), next, busy, 'vg-primary')))))
}
