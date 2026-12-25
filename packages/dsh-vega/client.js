// DSH 客户端源文件。构建将本文件和 client/ 下的模块合并到 dist/client.js。
window.__ModuleLoader__.load({
  id: 'dsh-vega',
  factory(require) {
    const React = require('react')
    const { createElement: h, useState, useRef, useEffect, useSyncExternalStore } = React
    const panelId = 'vega-chat'
    const dict = {
      zh: {
        name: 'Vega', title: '活动', avatar: 'Vega 活动', opening: '正在打开 Vega 对话…',
        inboxName: 'Multica 个人通知', inboxLive: '监听中', inboxRetry: '正在重连', inboxSync: '正在同步',
        inboxProblem: '同步异常，正在重试', inboxData: '累计投递 {delivered} 条 · 待核对 {pending} 条 · 跟进 {issues} 单 · {time} 同步',
        inboxCheck: '{count} 项回执待核实，请检查会话',
        gitlabName: 'GitLab 通知', gitlabUnauth: '未登录 glab',
        gitlabData: '累计投递 {delivered} 条 · 跟进 MR {mrs} 个 · {time} 同步',
        refresh: '刷新', updated: '更新于 {time}（北京时间）', exit: '回到对话',
        existing: '你有未发送的草稿或附件。请先处理原草稿，再回复这个任务。',
        blocked: '当前无法写入草稿，请回到对话查看输入框。', draft: '关于任务 [{id}]，我的回复：',
        demo: '体验示例', leave: '退出示例', reset: '重置示例', sandbox: '示例数据 · 不会发送消息或修改真实会话',
        more: '再显示 {count} 条', less: '收起', expand: '展开全文',
        open: '打开会话', unnamed: '未命名会话', origin: '发起会话', lastReply: '最近回复',
        expired: '已超时', dingSource: '钉钉', watched: '登记于 {time}',
        sent: '发出于 {time}', elapsed: '已等 {duration}', since: '已跟进 {duration}', expires: '{time} 到期', replies: '收到 {count} 条回复',
        recently: '不到 1 分钟', min: '{n} 分钟', hour: '{n} 小时', day: '{n} 天',
        paused: '已暂停', pause: '暂停', resume: '恢复', close: '解除', cancel: '取消', confirmClose: '确认解除',
        pauseHint: '仅暂停这条等待的自动匹配，不延长有效期。新消息仍可能进入待处理。',
        closeHint: '解除后，这条等待不再自动匹配新消息，且不能恢复。原会话会保留。',
        ambiguous: '多个候选会话', unmatched: '未关联', choose: '选择会话', ignore: '忽略',
        confirmIgnore: '确认忽略', ignoreHint: '忽略后，Vega 将停止分流这条消息，且无法撤销。不会删除来源中的原消息。',
        candidates: '仅可选择仍可用的候选会话', allSessions: '选择接收这条消息的会话', search: '搜索会话标题或 ID',
        noMatch: '没有匹配的会话', noTarget: '暂无可投递的会话，可刷新后重试或忽略消息。',
        deliverHint: '将消息交给以下会话。通常会唤醒它；等待你决定时只补充上下文。', deliver: '确认投递',
        simulateHint: '将模拟向以下会话投递这条消息：', simulate: '确认模拟投递',
        loading: '正在读取活动…', working: '正在处理…', unavailable: '无法连接 Vega，请稍后刷新。',
        uncertain: '未能确认操作结果，请先刷新核对状态。', retry: '重新加载', dismiss: '关闭提示',
        'done.pause': '已暂停自动匹配，有效期不变。', 'done.resume': '已恢复自动匹配。', 'done.close': '已解除等待。',
        'done.ignore': '已忽略消息。', 'done.deliver': '已提交到目标会话，不代表任务已完成。', simulated: '已模拟投递，未唤醒真实会话。',
      },
      en: {
        name: 'Vega', title: 'Activity', avatar: 'Vega activity', opening: 'Opening Vega chat…',
        inboxName: 'Multica inbox', inboxLive: 'Listening', inboxRetry: 'Reconnecting', inboxSync: 'Syncing',
        inboxProblem: 'Sync failed, retrying', inboxData: '{delivered} delivered · {pending} pending · {issues} tracked · Synced {time}',
        inboxCheck: 'Check chat for {count} unconfirmed items',
        gitlabName: 'GitLab', gitlabUnauth: 'glab not signed in',
        gitlabData: '{delivered} delivered · {mrs} MRs tracked · Synced {time}',
        refresh: 'Refresh', updated: 'Updated {time} (UTC+8)', exit: 'Back to chat',
        existing: 'You have an unsent draft or attachments. Finish your draft before replying to this task.',
        blocked: 'Unable to prepare a draft. Check the composer in chat.', draft: 'Regarding task [{id}], my reply: ',
        demo: 'Try example', leave: 'Exit example', reset: 'Reset example', sandbox: 'Example data · No messages sent or real sessions changed',
        more: 'Show {count} more', less: 'Collapse', expand: 'Show full text',
        open: 'Open session', unnamed: 'Untitled session', origin: 'From', lastReply: 'Latest reply',
        expired: 'Expired', dingSource: 'DingTalk', watched: 'Registered {time}',
        sent: 'Sent {time}', elapsed: 'Waiting {duration}', since: 'Tracking for {duration}', expires: 'Expires {time}', replies: 'Replies: {count}',
        recently: 'under 1 min', min: '{n} min', hour: '{n} hr', day: '{n} d',
        paused: 'Paused', pause: 'Pause', resume: 'Resume', close: 'End follow-up', cancel: 'Cancel', confirmClose: 'Confirm end',
        pauseHint: 'Pauses automatic matching for this item until it expires. Replies may still appear under Needs review.',
        closeHint: 'This follow-up will stop matching replies and cannot be restored. The original session stays available.',
        ambiguous: 'Multiple matches', unmatched: 'Unassigned', choose: 'Choose session', ignore: 'Ignore',
        confirmIgnore: 'Confirm ignore', ignoreHint: 'Vega will stop routing this message. This cannot be undone. The original message will stay at its source.',
        candidates: 'Only available matching sessions are listed', allSessions: 'Choose a session for this message', search: 'Search by session title or ID',
        noMatch: 'No matching sessions', noTarget: 'No sessions available. Refresh to try again or ignore this message.',
        deliverHint: 'Deliver to this session. It will wake unless it needs your decision.', deliver: 'Confirm delivery',
        simulateHint: 'Simulate delivery to the following session:', simulate: 'Confirm simulation',
        loading: 'Loading activity…', working: 'Working…', unavailable: 'Vega is unavailable. Refresh to try again.',
        uncertain: 'Could not verify the outcome. Refresh to check the current state first.', retry: 'Reload', dismiss: 'Dismiss',
        'done.pause': 'Matching paused. Expiration unchanged.', 'done.resume': 'Matching resumed.', 'done.close': 'Follow-up ended.',
        'done.ignore': 'Message ignored.', 'done.deliver': 'Submitted to the session. The task may still be running.', simulated: 'Delivery simulated. No real session was woken.',
      },
    }

    const css = `
      .vg-page{--vg-muted:var(--dsw-alias-label-secondary);--vg-line:var(--dsw-alias-border-l1);--vg-ink:var(--dsw-alias-label-primary);--vg-tint:var(--dsw-alias-interactive-bg-hover);--vg-accent:var(--dsw-alias-brand-primary);--vg-error:var(--dsw-alias-state-error-primary);color:var(--vg-ink);background:var(--dsw-alias-bg-base);width:100%;height:100%;min-width:0;overflow:auto;container-type:inline-size;font-size:14px;line-height:1.55;overflow-wrap:anywhere}
      .vg-page *{box-sizing:border-box;min-width:0}
      .vg-wrap{padding:0 16px 28px}
      .vg-drawer{box-sizing:border-box;position:fixed;inset:0 0 0 auto;width:min(440px,100vw);height:100dvh;max-width:100%;max-height:100dvh;margin:0;border:0;border-inline-start:1px solid var(--dsw-alias-border-l1);padding:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);overflow:hidden;overscroll-behavior:contain;font:inherit}
      .vg-drawer::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 12%,transparent)}
      .vg-drawer .vg-head{position:sticky;top:0;z-index:2;background:var(--dsw-alias-bg-base);border-bottom:1px solid var(--vg-line);padding:calc(var(--dsh-frame-top-clearance,0px) + 14px) 0 10px}
      .vg-drawer .vg-page{overscroll-behavior:contain;scroll-padding-top:110px}
      .vg-drawer .vg-head .vg-button{min-height:30px;padding:3px 7px;font-size:12px}
      .vg-drawer .vg-head .vg-close{width:30px;font-size:20px}
      .vg-drawer .vg-head .vg-meta{margin:6px 0 0 4px;font-size:11px}
      .vg-page.vg-entry{display:grid;place-items:center;padding:18px;text-align:center;box-sizing:border-box}
      .vg-entry .vg-flex{justify-content:center;margin-top:12px}
      .vg-avatar{display:inline-flex;align-items:center;gap:5px;min-height:28px;white-space:nowrap;font:inherit;font-size:12px;font-weight:550;border-radius:18px;border:1px solid var(--dsw-alias-border-l1);padding:2px 9px 2px 3px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);cursor:pointer}
      .vg-avatar:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .vg-avatar:focus-visible{outline:2px solid var(--dsw-alias-brand-primary)}
      .vg-star{width:22px;height:22px;display:inline-grid;place-items:center;border-radius:50%;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base)}
      .vg-avatar-count{color:var(--dsw-alias-state-warn-primary);font-variant-numeric:tabular-nums}
      @media(prefers-reduced-motion:no-preference){.vg-drawer[open]{animation:vg-appear .16s ease-out}@keyframes vg-appear{from{transform:translateX(18px);opacity:.3}}}
      .vg-page :is(h1,h2,h3,p){margin:0;color:inherit;text-align:start}
      .vg-page h1{font-size:18px;line-height:1.35;font-weight:650;letter-spacing:-.02em}
      .vg-page h2{font-size:16px;font-weight:600}
      .vg-page h3{font-size:14px;font-weight:600;white-space:pre-wrap}
      .vg-page .vg-flex{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px}
      .vg-page .vg-apart{justify-content:space-between;gap:10px 16px}
      .vg-page .vg-meta{color:var(--vg-muted);font-size:12px;font-variant-numeric:tabular-nums}
      .vg-page .vg-pill{display:inline-flex;align-items:center;gap:5px;font-size:12px;padding:2px 8px;border-radius:12px;background:var(--vg-tint);color:var(--vg-muted);font-variant-numeric:tabular-nums}
      .vg-page .vg-accent{color:var(--dsw-alias-link);background:color-mix(in srgb,var(--vg-accent) 9%,transparent)}
      .vg-page .vg-ok{color:var(--dsw-alias-state-success-primary)}
      .vg-page .vg-error{color:var(--vg-error)}
      .vg-page .vg-button,.vg-page .vg-search{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;max-width:100%;border:1px solid var(--vg-line);border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1.45;padding:5px 11px;cursor:pointer;white-space:normal}
      .vg-page .vg-button:hover:not(:disabled){background:var(--vg-tint)}
      .vg-page .vg-button:disabled{opacity:.52;cursor:default}
      .vg-page :is(button,input):focus-visible{outline:2px solid var(--vg-accent);outline-offset:2px}
      .vg-page .vg-quiet{border-color:transparent;color:var(--vg-muted);padding-inline:7px}
      .vg-page .vg-danger{color:var(--vg-error);border-color:currentColor}
      .vg-page .vg-primary{background:var(--vg-ink);color:var(--dsw-alias-bg-base);border-color:transparent;font-weight:500}
      .vg-page .vg-primary:hover:not(:disabled){background:var(--vg-ink);opacity:.87}
      .vg-page .vg-list{margin-top:10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--vg-line);border-radius:14px}
      .vg-page .vg-row{padding:16px 18px;display:grid;gap:8px;grid-template-columns:minmax(0,1fr)}
      .vg-page .vg-row+.vg-row{border-top:1px solid var(--vg-line)}
      .vg-page .vg-empty{color:var(--vg-muted);font-size:13px;padding:18px}
      .vg-page .vg-copy{white-space:pre-wrap;user-select:text;font-size:13px;line-height:1.65}
      .vg-page .vg-quote{border-inline-start:2px solid var(--dsw-alias-border-l2);padding-inline-start:10px}
      .vg-page .vg-box{display:grid;gap:10px;border-radius:10px;padding:12px;background:var(--dsw-alias-bg-layer-2);font-size:13px}
      .vg-page .vg-search{width:100%;background:var(--dsw-alias-bg-base);cursor:text;justify-content:start}
      .vg-page .vg-options{max-height:184px;overflow:auto;overscroll-behavior:contain}
      .vg-page .vg-option{display:flex;align-items:center;gap:9px;padding:6px;border-radius:7px;cursor:pointer}
      .vg-page .vg-option:hover,.vg-page .vg-option:has(:checked){background:var(--vg-tint)}
      .vg-page .vg-option input{flex:none;accent-color:var(--vg-accent)}
      .vg-page .vg-option small{display:block;color:var(--vg-muted);font-size:11px}
      .vg-page .vg-notices{font-size:13px}
      .vg-page .vg-notice{padding:9px 12px;margin-top:10px;border:1px solid var(--vg-line);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
      .vg-page .vg-demo{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,var(--dsw-alias-bg-base))}
      .vg-page progress{display:block;height:3px;width:100%;accent-color:var(--vg-accent)}
      @container (max-width:550px){.vg-page .vg-row{padding:13px}.vg-page .vg-flex{gap:6px}.vg-page .vg-button{min-height:36px}.vg-page .vg-demo{padding:6px 10px}}
    `

    function Icon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 3.5 }), h('path', { d: 'M12 2v6M4 5l5 5M20 5l-5 5M3 20l6-6M21 20l-6-6' }))
    }

    function button(label, onClick, disabled = false, style = '', props = {}) {
      return h('button', { type: 'button', className: `vg-button ${style}`, disabled, onClick, ...props }, label)
    }

    function pill(label, style = '') {
      return h('span', { className: `vg-pill ${style}` }, label)
    }

    function duration(t, ms) {
      const minutes = Math.floor(ms / 60000)
      if (minutes < 1) return t('recently')
      const hours = Math.floor(minutes / 60)
      return [hours >= 24 && t('day', { n: Math.floor(hours / 24) }),
        hours % 24 && t('hour', { n: hours % 24 }), hours < 24 && minutes % 60 && t('min', { n: minutes % 60 })].filter(Boolean).join(' ')
    }

    function Preview({ t, text }) {
      const [expanded, setExpanded] = useState(false)
      const preview = text.split('\n', 4).join('\n').slice(0, 180)
      return h('div', { className: 'vg-quote' }, h('p', { className: 'vg-copy', dir: 'auto' }, expanded || preview === text ? text : `${preview}…`),
        preview !== text && button(t(expanded ? 'less' : 'expand'), () => setExpanded(!expanded), false, 'vg-quiet', { 'aria-expanded': expanded }))
    }

    function Confirm({ ui: { t, locked, act }, action, id, cancel }) {
      return h('div', { className: 'vg-box', onKeyDown: e => { if (e.key === 'Escape') cancel() } },
        h('p', { role: 'status' }, t(action === 'ignore' ? 'ignoreHint' : 'closeHint')),
        h('div', { className: 'vg-flex' }, button(t('cancel'), cancel, false, '', { autoFocus: true }),
          button(t(action === 'ignore' ? 'confirmIgnore' : 'confirmClose'), () => act({ action, id }), locked, 'vg-danger')))
    }

    const customSource = item => !!item.source && item.source !== 'dingtalk'
    const sourceName = (item, t) => item.source === 'multica' ? 'Multica' : customSource(item) ? item.source : t('dingSource')

    function InboxStatus({ info, t, clock }) {
      const state = info.state !== 'connected' ? 'inboxRetry' : info.degraded ? 'inboxProblem' : info.lastSync ? 'inboxLive' : 'inboxSync'
      return h('div', { className: 'vg-notice', role: 'status' },
        h('div', { className: 'vg-flex vg-apart' }, h('strong', null, t('inboxName')),
          h('span', { className: 'vg-pill' + (info.degraded ? ' vg-error' : '') }, t(state))),
        info.lastSync > 0 && h('div', { className: 'vg-meta' }, t('inboxData', {
          delivered: info.delivered ?? 0, pending: info.pending ?? 0, issues: info.issues, time: clock(info.lastSync),
        })),
        info.uncertain > 0 && h('div', { className: 'vg-error' }, t('inboxCheck', { count: info.uncertain })))
    }

    function GitLabStatus({ info, t, clock }) {
      const state = info.state === 'unconfigured' ? 'gitlabUnauth' : info.state !== 'connected' ? 'inboxRetry' : info.degraded ? 'inboxProblem' : info.lastSync ? 'inboxLive' : 'inboxSync'
      const title = info.host ? `${t('gitlabName')} (${info.host})` : t('gitlabName')
      return h('div', { className: 'vg-notice', role: 'status' },
        h('div', { className: 'vg-flex vg-apart' }, h('strong', null, title),
          h('span', { className: 'vg-pill' + (info.degraded ? ' vg-error' : '') }, t(state))),
        info.lastSync > 0 && h('div', { className: 'vg-meta' }, t('gitlabData', {
          delivered: info.delivered ?? 0, mrs: info.trackedMrs ?? 0, time: clock(info.lastSync),
        })),
        info.uncertain > 0 && h('div', { className: 'vg-error' }, t('inboxCheck', { count: info.uncertain })))
    }

    function Waiting({ item, ui }) {
      const { t, clock, snapshot, act, locked, jump, names } = ui
      const [confirm, setConfirm] = useState(false)
      const expired = customSource(item) && item.expiresAt <= snapshot.now
      const action = item.paused ? 'resume' : 'pause'
      return h('article', { className: 'vg-row' },
        h('div', { className: 'vg-flex vg-apart' }, pill(sourceName(item, t)), h('h3', { dir: 'auto' }, item.peer),
          pill(expired ? t('expired') : item.paused ? t('paused') : t(item.replyCount ? 'since' : 'elapsed', { duration: duration(t, snapshot.now - item.sentAt) }), item.paused ? '' : 'vg-accent')),
        item.topic && h('p', { className: 'vg-copy', dir: 'auto' }, item.topic),
        h('div', { className: 'vg-flex vg-meta' }, h('span', null, t(customSource(item) ? 'watched' : 'sent', { time: clock(item.sentAt) })),
          h('span', null, t('expires', { time: clock(item.expiresAt) })),
          !customSource(item) && h('span', null, t('replies', { count: item.replyCount }))),
        (item.lastReplyAt || item.lastReply) && h('div', { className: 'vg-meta' }, t('lastReply'), ' ', item.lastReplyAt && clock(item.lastReplyAt)),
        item.lastReply && h(Preview, { t, text: item.lastReply }),
        h('div', { className: 'vg-meta' }, t('origin'), ' · ', h('bdi', { title: item.sessionId }, names.get(item.sessionId) || item.sessionId)),
        !expired && item.paused && h('p', { className: 'vg-meta' }, t('pauseHint')),
        confirm ? h(Confirm, { ui, action: 'close', id: item.id, cancel: () => setConfirm(false) })
          : h('div', { className: 'vg-flex' }, jump(item.sessionId),
            !expired && button(t(action), () => act({ action, id: item.id }), locked, '', { title: item.paused ? undefined : t('pauseHint') }),
            button(t('close'), () => setConfirm(true), locked, 'vg-quiet')))
    }

    /* VEGA_CLIENT_MODULES */
    function Picker({ item, ui: { t, snapshot, act, locked, demo }, cancel }) {
      const [query, setQuery] = useState('')
      const [selected, select] = useState('')
      const group = React.useId()
      const allowed = item.kind === 'ambiguous' ? new Set(item.sessionIds) : null
      const available = snapshot.sessions.filter(s => !allowed || allowed.has(s.id))
      const term = query.trim().toLowerCase()
      const choices = available.filter(s => `${s.title} ${s.id}`.toLowerCase().includes(term))
      // 快照刷新后重新从可见交集取目标；绝不默认选择第一个会话。
      const target = choices.find(s => s.id === selected)
      return h('div', { className: 'vg-box', onKeyDown: e => { if (e.key === 'Escape') cancel() } },
        h('label', { htmlFor: group }, t(allowed ? 'candidates' : 'allSessions')),
        !!available.length && h('input', { id: group, autoFocus: true, type: 'search', className: 'vg-search', placeholder: t('search'), value: query,
          onChange: e => { setQuery(e.target.value); select('') } }),
        choices.length ? h('div', { className: 'vg-options' }, choices.map(s => h('label', { key: s.id, className: 'vg-option' },
          h('input', { type: 'radio', name: group, checked: s.id === selected, disabled: locked, onChange: () => select(s.id) }),
          h('span', null, h('bdi', null, s.title || t('unnamed')), h('small', { dir: 'ltr' }, s.id)))))
          : h('p', { className: 'vg-meta' }, t(available.length ? 'noMatch' : 'noTarget')),
        target && h('div', { role: 'status' }, t(demo ? 'simulateHint' : 'deliverHint'), ' ', h('strong', null, h('bdi', null, target.title || t('unnamed'))),
          h('div', { className: 'vg-meta', dir: 'ltr' }, target.id)),
        h('div', { className: 'vg-flex' }, button(t('cancel'), cancel),
          target && button(t(demo ? 'simulate' : 'deliver'), () => act({ action: 'deliver', id: item.id, sessionId: target.id }), locked, 'vg-primary')))
    }

    function Inbox({ item, ui }) {
      const { t, clock, locked } = ui
      const [step, setStep] = useState(null)
      const cancel = () => setStep(null)
      return h('article', { className: 'vg-row' },
        h('div', { className: 'vg-flex' }, pill(sourceName(item, t)), h('h3', { dir: 'auto' }, item.sender), pill(t(item.kind)), h('span', { className: 'vg-meta' }, clock(item.sentAt))),
        h(Preview, { t, text: item.text }),
        step === 'choose' && h(Picker, { ui, item, cancel }),
        step === 'ignore' && h(Confirm, { ui, action: 'ignore', id: item.id, cancel }),
        !step && h('div', { className: 'vg-flex' }, button(t('choose'), () => setStep('choose'), locked),
          button(t('ignore'), () => setStep('ignore'), locked, 'vg-quiet')))
    }

    // mode 只由页面实例确定，不从事件或数据推断；reset 不携带操作。
    async function request(ctx, input, signal) {
      const connection = ctx.get('connection')
      if (!connection) throw new Error('unavailable')
      const reply = await connection.rpc.call('/api', 'vega/activity', { args: { input } }, signal)
      if (!reply.ok) throw new Error('unavailable')
      return reply.value
    }

    function Activity({ ctx, t, demo, switchMode, language, sessionId, close, extras }) {
      const [snapshot, setSnapshot] = useState(null)
      const [configuring, setConfiguring] = useState(false)
      const [connecting, setConnecting] = useState(false)
      const settingsEntry = useRef(null)
      const connectionEntry = useRef(null)
      const restoreFocus = useRef(false)
      React.useLayoutEffect(() => {
        if (configuring || connecting) {
          restoreFocus.current = configuring ? settingsEntry : connectionEntry
        }
        else if (restoreFocus.current) {
          restoreFocus.current.current?.focus({ preventScroll: true })
          restoreFocus.current = false
        }
      }, [configuring, connecting])
      const [busy, setBusy] = useState(true)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const pending = useRef(null)
      async function load(command, reset = false) {
        // 操作失败可能已在宿主生效。只允许重新读取快照，不自动重试操作。
        if (pending.current || (command && error)) return
        const controller = new AbortController()
        pending.current = controller
        setBusy(true)
        setError('')
        setNotice('')
        if (reset) setSnapshot(null)
        try {
          const mode = demo ? (reset ? 'reset' : 'demo') : 'live'
          const result = await request(ctx, command ? { mode, command } : { mode }, controller.signal)
          if (controller.signal.aborted) return
          if (!result.ok) {
            setError(typeof result.error === 'string' && result.error ? result.error : t(command ? 'uncertain' : 'unavailable'))
            return
          }
          if (!result.snapshot || !Number.isFinite(result.snapshot.now) ||
            !['waiting', 'tasks', 'inbox', 'sessions'].every(key => Array.isArray(result.snapshot[key]))) throw new Error('invalid snapshot')
          setSnapshot(result.snapshot)
          if (command) setNotice(demo && command.action === 'deliver' ? 'simulated' : `done.${command.action}`)
        } catch {
          if (!controller.signal.aborted) setError(t(command ? 'uncertain' : 'unavailable'))
        } finally {
          if (pending.current === controller) {
            pending.current = null
            setBusy(false)
          }
        }
      }
      useEffect(() => {
        void load(undefined, demo)
        return () => { pending.current?.abort(); pending.current = null }
      }, [])

      const formatter = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai' })
      const clock = time => formatter.format(time)
      const names = new Map(snapshot?.sessions.map(s => [s.id, s.title]))
      const jump = id => !demo && names.has(id) && button(t('open'), () => {
        try { ctx.uiWorkspace.openSession(id); close() } catch { setError(t('noTarget')) }
      }, busy, '', { title: id })
      function reply(task) {
        if (demo || !sessionId || snapshot?.dotSessionId !== sessionId) return
        try {
          const result = prepareReply(ctx, sessionId, task, t('draft', { id: task.id }))
          if (result !== 'applied') { setNotice(result === 'preserved' ? 'existing' : 'blocked'); return }
          close(true)
        } catch { setNotice('blocked') }
      }
      const ui = { t, clock, demo, snapshot, jump, extras, sessionId, reply: !demo && sessionId ? reply : null,
        locked: busy || !!error, act: command => load(command), names }
      const refresh = () => load(undefined, demo && !snapshot)
      return h(React.Fragment, null, h('style', null, css),
        !demo && configuring && h(VegaSettingsPage, { ctx, t, close, back: () => { setConfiguring(false); refresh() } }),
        !demo && connecting && h(DingTalkConnection, { ctx, t, close, back: () => { setConnecting(false); refresh() } }),
        h('div', { className: 'vg-page', hidden: !!(configuring || connecting) }, h('div', { className: 'vg-wrap' },
        h('header', { className: 'vg-head' },
          h('div', { className: 'vg-flex vg-apart' },
            h('div', { className: 'vg-flex' }, h('span', { className: 'vg-star' }, h(Icon)), h('h1', null, t('title'))),
            h('div', { className: 'vg-flex' }, button(t('refresh'), refresh, busy, 'vg-quiet'),
              demo ? button(t('reset'), () => load(undefined, true), busy) : button(t('demo'), switchMode, busy && !!snapshot),
              button('×', () => close(), false, 'vg-quiet vg-close', { 'aria-label': t('exit'), title: t('exit') }))),
          h('div', { className: 'vg-flex vg-apart' },
            h('span', { className: 'vg-meta' }, snapshot && t('updated', { time: clock(snapshot.now) })),
            h('div', { className: 'vg-flex' },
              !demo && button(t('setTitle'), () => setConfiguring(true), busy && !!snapshot, 'vg-quiet', { ref: settingsEntry }),
              !demo && button(t('dingTitle'), () => setConnecting(true), busy && !!snapshot, 'vg-quiet', { ref: connectionEntry }))),
        h('div', { className: 'vg-notices' },
          demo && h('div', { className: 'vg-notice vg-demo vg-flex vg-apart' }, h('strong', null, t('sandbox')), button(t('leave'), switchMode)),
          busy && h('div', { role: 'status', className: 'vg-meta' }, t(snapshot ? 'working' : 'loading'), h('progress', { 'aria-label': t('loading') })),
          error && h('div', { role: 'alert', className: 'vg-notice vg-flex vg-apart' }, h('span', { className: 'vg-error' }, error), button(t('retry'), refresh)),
          notice && h('div', { role: 'status', className: 'vg-notice vg-flex vg-apart' }, t(notice), button(t('dismiss'), () => setNotice(''), false, 'vg-quiet')))),
        !demo && snapshot?.multica && h(InboxStatus, { info: snapshot.multica, t, clock }),
        !demo && snapshot?.gitlab && h(GitLabStatus, { info: snapshot.gitlab, t, clock }),
        snapshot && h(Flow, { ui }))))
    }

    function Drawer({ ctx, t, language, sessionId, dismiss, extras }) {
      const ref = useRef(null)
      const [demo, setDemo] = useState(false)
      React.useLayoutEffect(() => {
        const dialog = ref.current
        dialog.showModal()
        return () => dialog.close()
      }, [])
      function close(focusEditor = false) {
        ref.current?.close()
        dismiss()
        if (focusEditor && sessionId) {
          const binding = ctx.sessions.binding(sessionId)
          if (binding) ctx.conversation.input.for(binding.ctx).focus()
        }
      }
      return h('dialog', { className: 'vg-drawer', ref, 'aria-label': t('avatar'),
        onCancel: event => { event.preventDefault(); close() },
        onClick: event => { if (event.target === event.currentTarget) close() } },
      h(Activity, { key: demo ? 'demo' : 'live', ctx, t, language, demo, sessionId, close, extras, switchMode: () => setDemo(!demo) }))
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'connection', 'layout', 'sessions', 'conversation'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(panelId, dict))
        const t = ctx.locale.bind(panelId)
        const subscribe = callback => ctx.locale.subscribe(callback)
        const read = () => ctx.locale.getSnapshot()
        const listeners = new Set()
        const follow = fn => { listeners.add(fn); return () => listeners.delete(fn) }
        let home = null
        let generation = 0
        const current = () => home
        // 入口握手只读导航标识和待决策数，不取业务内容。
        async function getHome(signal) {
          const version = ++generation
          const result = await request(ctx, { mode: 'home' }, signal)
          if (version === generation && !signal.aborted) {
            home = result.ok ? result.snapshot : null
            for (const fn of listeners) fn()
          }
          return result
        }
        ctx.effect(() => {
          const controller = new AbortController()
          // 处理重组时 Client 先于 Host 启动的情况。仅重试只读入口，不重放导航或操作。
          let timer, epoch = 0
          async function connect(attempt, turn) {
            const result = await getHome(controller.signal).catch(() => null)
            if (turn !== epoch || controller.signal.aborted) return
            if (!result?.ok && attempt < 3) {
              timer = setTimeout(() => connect(attempt + 1, turn), [2500, 4000, 8000][attempt])
            }
          }
          function reconnect() {
            clearTimeout(timer)
            epoch++
            generation++
            home = null
            for (const fn of listeners) fn()
            if (connectionKey(ctx.connection) !== undefined) void connect(0, epoch)
          }
          const off = ctx.connection.generation.subscribe(reconnect)
          const offState = ctx.connection.state.subscribe(reconnect)
          reconnect()
          // HMR 时旧 Host 可能先接到第一个请求。单独做一次延迟握手，不依赖旧请求返回。
          const verify = setTimeout(() => {
            if (connectionKey(ctx.connection) !== undefined) void getHome(controller.signal).catch(() => {})
          }, 6500)
          return () => { offState(); off(); clearTimeout(timer); clearTimeout(verify); controller.abort(); listeners.clear() }
        })
        // 全局按钮由宿主选中同键 main。这里仅导航，不另造聊天记录、输入框或用户消息。
        function Entry() {
          useSyncExternalStore(subscribe, read)
          const [error, setError] = useState('')
          const [retry, setRetry] = useState(0)
          const [setup, showSetup] = useState(false)
          React.useLayoutEffect(() => {
            const controller = new AbortController()
            setError('')
            void openVegaChat(ctx, panelId, getHome, controller.signal).then(reason => {
              if (controller.signal.aborted || !reason) return
              if (!retry || reason === 'setup') showSetup(true)
              else setError(reason === 'unavailable' ? t('unavailable') : reason)
            }, () => {
              if (!controller.signal.aborted) {
                if (!retry) showSetup(true)
                else setError(t('unavailable'))
              }
            })
            return () => controller.abort()
          }, [retry])
          if (setup) return h(React.Fragment, null, h('style', null, css),
            h(DingTalkConnection, { ctx, t, first: true, close: () => ctx.layout.selectPanel(null),
              next: () => { showSetup(false); setRetry(i => i + 1) } }))
          return h('div', { className: 'vg-page vg-entry' }, h('style', null, css),
            error ? h('div', { role: 'alert' }, h('p', null, error), h('div', { className: 'vg-flex' },
              button(t('retry'), () => setRetry(i => i + 1)), button(t('exit'), () => ctx.layout.selectPanel(null))))
              : h('div', { role: 'status' }, t('opening'), h('progress', { 'aria-label': t('opening') })))
        }
        function Header(props) {
          const snapshot = useSyncExternalStore(follow, current)
          if (!snapshot?.dotSessionId || snapshot.dotSessionId !== props.sessionId) return null
          return h(Assistant, { key: props.sessionId, props, count: snapshot.decisionCount ?? 0 })
        }
        const sidebarExtras = installSidebar(ctx, follow, current, getHome)
        installConversationHandoffs(ctx)
        function Assistant({ props, count }) {
          const [page, open] = useState(null)
          const { active } = useSyncExternalStore(subscribe, read)
          const Portal = props.useDocumentPortal()
          const running = props.useSession(state => state.running)
          useEffect(() => {
            if (running) return
            const controller = new AbortController()
            void getHome(controller.signal).catch(() => {})
            return () => controller.abort()
          }, [running])
          const label = count ? t('flowDecisions', { count }) : t('avatar')
          return h(React.Fragment, null, h('style', null, css),
            h('button', { className: 'vg-avatar', type: 'button', onClick: () => open('activity'), title: label,
              'aria-label': label, 'aria-haspopup': 'dialog', 'aria-expanded': !!page },
              h('span', { className: 'vg-star' }, h(Icon)), t('title'), count > 0 && h('span', { className: 'vg-avatar-count' }, count)),
            page && h(Portal, null, h(Drawer, { ctx, t, language: active, sessionId: props.sessionId, extras: sidebarExtras(),
              dismiss: () => open(null) })))
        }
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panelId }, Entry))
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'vega-activity', order: 2,
        }, Header))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: panelId, order: 31, label: () => t('name'),
        }, Icon))
      },
    }
  },
})
