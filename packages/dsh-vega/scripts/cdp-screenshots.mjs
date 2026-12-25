/**
 * 极简 CDP 驾驭脚本（仅依赖 Node 22+ 内置 WebSocket/fetch），驱动无头 Edge 打开隔离 DSH 实例并截图。
 *
 * 用法：
 *   node cdp.mjs open <url>        新建/复用页面并导航
 *   node cdp.mjs text [n]          打印页面可见文本（前 n 字符，默认 3000）
 *   node cdp.mjs click <text>      点击第一个包含该文本的可点击元素（button/a/[role=button]/li/div 自身或最近可点击祖先）
 *   node cdp.mjs eval <js>         在页面里执行 JS 并打印结果
 *   node cdp.mjs shot <file.png>   截图（视口 1600×1100 @2x）
 *   node cdp.mjs close             关闭页面
 */
const PORT = 9333
const base = `http://127.0.0.1:${PORT}`

async function waitForBrowser() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/json/version`); if (r.ok) return await r.json() } catch {}
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error('headless browser not reachable on ' + base)
}

async function pageTarget() {
  const list = await (await fetch(`${base}/json/list`)).json()
  let page = list.find(t => t.type === 'page' && !/devtools/.test(t.url))
  if (!page) {
    page = await (await fetch(`${base}/json/new?about:blank`, { method: 'PUT' })).json()
  }
  return page
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const pending = new Map()
    const listeners = []
    let id = 0
    ws.onopen = () => resolve({
      ws,
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const myId = ++id
          pending.set(myId, { res, rej, method })
          ws.send(JSON.stringify({ id: myId, method, params }))
        })
      },
      waitEvent(method, timeoutMs = 15000) {
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('timeout waiting ' + method)), timeoutMs)
          listeners.push({ method, res: v => { clearTimeout(timer); res(v) } })
        })
      },
    })
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id)
        if (msg.error) p.rej(new Error(p.method + ': ' + JSON.stringify(msg.error))); else p.res(msg.result)
      } else if (msg.method) {
        for (let i = listeners.length - 1; i >= 0; i--) if (listeners[i].method === msg.method) { const l = listeners.splice(i, 1)[0]; l.res(msg.params) }
      }
    }
    ws.onerror = e => reject(new Error('ws error ' + String(e.message)))
  })
}

async function withPage(fn) {
  await waitForBrowser()
  const target = await pageTarget()
  const c = await connect(target.webSocketDebuggerUrl)
  try {
    await c.send('Page.enable'); await c.send('Runtime.enable')
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1100, deviceScaleFactor: 2, mobile: false })
    return await fn(c, target)
  } finally { c.ws.close() }
}

async function evaluate(c, expression, awaitPromise = true) {
  const r = await c.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails)))
  return r.result.value
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const [cmd, ...args] = process.argv.slice(2)

if (cmd === 'open') {
  await withPage(async c => {
    const loaded = c.waitEvent('Page.loadEventFired', 20000)
    await c.send('Page.navigate', { url: args[0] })
    await loaded
    await sleep(2500)
    console.log('opened:', await evaluate(c, 'location.href'), '| title:', await evaluate(c, 'document.title'))
  })
} else if (cmd === 'text') {
  await withPage(async c => {
    const n = Number(args[0] ?? 3000)
    console.log(await evaluate(c, `document.body ? document.body.innerText.slice(0, ${n}) : '(no body)'`))
  })
} else if (cmd === 'click') {
  await withPage(async c => {
    const needle = args.join(' ')
    // 取“包含该文本且可见”的最深元素（文本最短），再用真实鼠标事件点击其中心
    const pos = await evaluate(c, `(() => {
      const needle = ${JSON.stringify(needle)}
      const visible = el => { if (/^(SCRIPT|STYLE)$/.test(el.tagName)) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' }
      const exact = [...document.querySelectorAll('button,a,[role=button],[role=link],[role=treeitem],[role=tab],[role=menuitem],li,span,div')].filter(el => visible(el) && (el.innerText || '').trim() === needle)
      const includes = [...document.querySelectorAll('*')].filter(el => visible(el) && (el.innerText || '').trim().includes(needle))
      const all = exact.length ? exact : includes
      if (!all.length) return null
      const rank = el => (/^(BUTTON|A)$/.test(el.tagName) || el.getAttribute('role') ? 0 : 1) * 1e6 + (el.innerText || '').length
      all.sort((a, b) => rank(a) - rank(b))
      const el = all[0]
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, tag: el.tagName, text: (el.innerText || '').slice(0, 60), w: r.width, h: r.height }
    })()`)
    if (!pos) { console.log(JSON.stringify({ clicked: false, reason: 'not found' })); return }
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await c.send('Input.dispatchMouseEvent', { type, x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
    }
    console.log(JSON.stringify({ clicked: true, ...pos }))
    await sleep(1500)
  })
} else if (cmd === 'xy') {
  await withPage(async c => {
    const x = Number(args[0]), y = Number(args[1])
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    console.log('clicked', x, y); await sleep(1500)
  })
} else if (cmd === 'scroll') {
  await withPage(async c => {
    const dy = Number(args[0] ?? 800)
    await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 900, y: 600, deltaX: 0, deltaY: dy })
    await sleep(800); console.log('scrolled', dy)
  })
} else if (cmd === 'type') {
  await withPage(async c => {
    const x = Number(args[0]), y = Number(args[1]), text = args.slice(2).join(' ')
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    await sleep(300)
    await c.send('Input.insertText', { text })
    await sleep(300)
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    console.log('typed + Enter'); await sleep(1500)
  })
} else if (cmd === 'eval') {
  await withPage(async c => { console.log(JSON.stringify(await evaluate(c, args.join(' ')), null, 1)) })
} else if (cmd === 'shot') {
  await withPage(async c => {
    await sleep(600)
    const r = await c.send('Page.captureScreenshot', { format: 'png' })
    const fs = await import('node:fs')
    fs.writeFileSync(args[0], Buffer.from(r.data, 'base64'))
    console.log('saved', args[0], Buffer.from(r.data, 'base64').length, 'bytes')
  })
} else if (cmd === 'close') {
  await withPage(async c => { await c.send('Page.close').catch(() => {}) })
  console.log('closed')
} else {
  console.log('usage: open <url> | text [n] | click <text> | eval <js> | shot <file> | close')
}
