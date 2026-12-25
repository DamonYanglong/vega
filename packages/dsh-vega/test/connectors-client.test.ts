/**
 * The connector health cards of the settings page, read from the built
 * client bundle over a fake element tree: a report shows every hint it
 * carries (install and login), each with its own copy button; the status is
 * a badge; the card offers a re-check while its connector is enabled, and a
 * card whose account is not bound elsewhere offers the switch of its
 * connector.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const bundle = await readFile(new URL(import.meta.url.endsWith('.ts') ? '../dist/client.js' : '../../dist/client.js', import.meta.url), 'utf8')

interface Node { type: unknown; props: Record<string, unknown>; children: unknown[] }

/** The element tree a component of the bundle returns, and the clipboard it wrote to. */
interface View {
  tree: unknown
  draw(): unknown
  copied: string[]
}

/** The part of the bundle from the dictionary to the first component that uses it. */
const code = bundle.slice(bundle.indexOf('const dict ='), bundle.indexOf('function Activity('))

/** The dictionary as the bundle registers it with the host. */
const dictionary = (): Record<string, Record<string, unknown>> => runInNewContext(`${code}\n;dict`, {})

/**
 * What the host does with a key: the flat entry of the language, then the
 * same key in English, then the key itself. A nested object is no entry.
 */
const hostT = (lang: 'zh' | 'en') => {
  const dict = dictionary()
  return (key: string, params?: Record<string, unknown>) => {
    const template = dict[lang]?.[key] ?? dict.en[key]
    return typeof template === 'string' ? template.replace(/\{(\w+)\}/gu, (match: string, name: string) => String(params?.[name] ?? match)) : key
  }
}

/** Draws the card with a fake `h` and `useState`; the state survives a redraw, as it does in the host. */
function view(props: Record<string, unknown>): View {
  const copied: string[] = []
  let state: unknown
  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node =>
    ({ type, props: props ?? {}, children: children.flat(Infinity).filter(child => child !== false && child !== null && child !== undefined) })
  const draw = () => runInNewContext(code + '\n;VegaConnectorCard', {
    h,
    useState: (initial: unknown) => [state === undefined ? initial : state, (next: unknown) => { state = next }],
    navigator: { clipboard: { writeText: async (text: string) => { copied.push(text) } } },
  })(props)
  return { tree: draw(), draw, copied }
}

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && 'type' in value
const all = (node: unknown): Node[] => isNode(node) ? [node, ...node.children.flatMap(all)] : []
/** Text content of a tree, whitespace collapsed. */
const text = (node: unknown): string => isNode(node) ? node.children.map(text).join('') : String(node ?? '')

const base = { id: 'gitlab', enabled: true, state: 'failed', displayName: { en: 'GitLab', zh: 'GitLab' }, toolName: 'glab' }
const propsOf = (card: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ t: (key: string) => key, card: { ...base, ...card }, busy: false, recheck: () => undefined, ...extra })

test('the dictionary is what the host can read: flat keys with a text each, the same keys in both languages', () => {
  const dict = dictionary()
  for (const lang of ['zh', 'en'] as const) {
    assert.deepEqual(Object.entries(dict[lang] ?? {}).filter(([, value]) => typeof value !== 'string').map(([key]) => key), [],
      `${lang}: the host looks a key up as one string, so a nested object never resolves and the key itself is shown`)
  }
  assert.deepEqual(Object.keys(dict.zh!).sort(), Object.keys(dict.en!).sort())
  for (const key of ['connState.idle', 'connState.running', 'connState.starting', 'connState.suspended', 'connState.stopped', 'connState.failed',
    'connStatus.ready', 'connStatus.missing-binary', 'connStatus.unauthenticated', 'connStatus.misconfigured', 'connStatus.error',
    'connHintKind.install', 'connHintKind.login', 'connDisabled', 'connRecheck', 'connChecked', 'connTurnOn', 'connTurnOff']) {
    assert.equal(typeof dict.zh![key], 'string', `zh has ${key}`)
    assert.equal(typeof dict.en![key], 'string', `en has ${key}`)
  }
})

test('through the lookup of the host the badge and the hint labels are words, not keys', () => {
  const badge = (tree: unknown) => text(all(tree).find(node => String(node.props.className ?? '').split(' ').includes('vg-pill')) ?? null)
  const hints = (tree: unknown) => all(tree).filter(node => node.props['data-hint'] !== undefined).map(node => text(all(node).find(item => item.props.className === 'vg-meta')))
  const suspended = { state: 'suspended', report: { status: 'misconfigured', message: 'glab is logged in', installHint: 'brew install glab', loginHint: 'glab auth login', checkedAt: Date.UTC(2026, 11, 24, 12, 2) } }
  const zh = view(propsOf(suspended, { t: hostT('zh') }))
  assert.equal(badge(zh.tree), '配置有误 · 已暂停')
  assert.deepEqual(hints(zh.tree), ['安装', '登录'])
  assert.match(text(zh.tree), /检测于 .*（北京时间）/)
  const en = view(propsOf(suspended, { t: hostT('en') }))
  assert.equal(badge(en.tree), 'Misconfigured · Suspended')
  assert.deepEqual(hints(en.tree), ['Install', 'Sign in'])
})

test('a report that carries an install hint and a login hint shows both, each labelled, each with its own copy button', () => {
  const page = view(propsOf({ report: { status: 'unauthenticated', message: 'glab is installed but no logged-in account was found', installHint: 'brew install glab', loginHint: 'glab auth login' } }))
  const rows = all(page.tree).filter(node => node.props['data-hint'] !== undefined)
  assert.deepEqual(rows.map(node => [node.props['data-hint'], text(all(node).find(item => item.type === 'code') ?? null)]),
    [['install', 'brew install glab'], ['login', 'glab auth login']])
  for (const row of rows) {
    assert.ok(text(row).includes(`connHintKind.${String(row.props['data-hint'])}`), 'the row names what its hint is for')
    assert.equal(all(row).filter(item => item.type === 'button').length, 1, 'one copy button per hint')
  }
})

test('copy writes exactly that hint and marks only its own button as copied', async () => {
  const page = view(propsOf({ report: { status: 'unauthenticated', installHint: 'brew install glab', loginHint: 'glab auth login' } }))
  const buttons = (tree: unknown) => all(tree).filter(node => node.type === 'button').map(node => [text(node), node.props.onClick as () => unknown] as [string, () => unknown])
  await buttons(page.tree).find(([label]) => label === 'connCopy')![1]()
  await new Promise(resolve => setTimeout(resolve, 0))   // the label changes once the clipboard has taken the text
  assert.deepEqual(page.copied, ['brew install glab'])
  assert.deepEqual(buttons(page.draw()).map(([label]) => label), ['connCopied', 'connCopy', 'connRecheck'])
})

test('the badge names the status of the report and the state of the connector', () => {
  const badge = (tree: unknown) => text(all(tree).find(node => String(node.props.className ?? '').split(' ').includes('vg-pill')) ?? null)
  assert.equal(badge(view(propsOf({ report: { status: 'missing-binary', installHint: 'brew install glab' } })).tree), 'connStatus.missing-binary · connState.failed')
  assert.equal(badge(view(propsOf({ state: 'idle', report: { status: 'ready' } })).tree), 'connStatus.ready · connState.idle')
  assert.equal(badge(view(propsOf({ enabled: false, state: 'idle', report: { status: 'ready' } })).tree), 'connDisabled')
})

test('a single hint is shown alone, a report without hints shows none, and the re-check follows the switch of the connector', () => {
  const rows = (tree: unknown) => all(tree).filter(node => node.props['data-hint'] !== undefined).length
  const labels = (tree: unknown) => all(tree).filter(node => node.type === 'button').map(node => text(node))
  assert.equal(rows(view(propsOf({ report: { status: 'unauthenticated', loginHint: 'glab auth login' } })).tree), 1)
  assert.equal(rows(view(propsOf({ report: { status: 'ready' } })).tree), 0)
  assert.deepEqual(labels(view(propsOf({ report: { status: 'ready' } })).tree), ['connRecheck'])
  assert.deepEqual(labels(view(propsOf({ enabled: false, report: { status: 'ready' } })).tree), [])
  assert.deepEqual(labels(view(propsOf({ report: { status: 'ready' } }, { busy: true })).tree), ['connRechecking'])
  const rechecked: string[] = []
  const page = view(propsOf({ report: { status: 'ready' } }, { recheck: (id: string) => { rechecked.push(id) } }))
  void (all(page.tree).find(node => node.type === 'button')!.props.onClick as () => void)()
  assert.deepEqual(rechecked, ['gitlab'])
})

test('a card that is not bound elsewhere offers the switch of its connector, off while it is on and on while it is off; a card bound elsewhere offers none', () => {
  const buttons = (tree: unknown) => all(tree).filter(node => node.type === 'button').map(node => [text(node), node.props.disabled] as [string, unknown])
  const clicked: Array<[string, boolean]> = []
  const card = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    view(propsOf({ switchable: true, report: { status: 'ready' }, ...fields }, { toggle: (id: string, enabled: boolean) => { clicked.push([id, enabled]) }, ...extra }))
  const on = card({}, { t: hostT('zh') })
  assert.deepEqual(buttons(on.tree), [['关闭', false], ['重新检测', false]], 'through the words of the host: the switch comes first')
  assert.deepEqual(buttons(card({}, { t: hostT('en') }).tree), [['Turn off', false], ['Recheck', false]])
  const off = card({ enabled: false }, { t: hostT('zh') })
  assert.deepEqual(buttons(off.tree), [['开启', false]])
  assert.deepEqual(buttons(card({}, { busy: true }).tree), [['connTurnOff', true], ['connRechecking', true]], 'the switch waits while a check runs')
  // Each switch asks for the other state of its own connector.
  for (const page of [on, off]) void (all(page.tree).find(node => node.type === 'button')!.props.onClick as () => void)()
  assert.deepEqual(clicked, [['gitlab', false], ['gitlab', true]])
  // The account of a card bound elsewhere is switched in the connection panel: the re-check is all its card offers.
  assert.deepEqual(buttons(card({ switchable: false }).tree), [['connRecheck', false]])
  assert.deepEqual(buttons(card({ switchable: false, enabled: false }).tree), [])
  assert.deepEqual(buttons(card({ switchable: undefined, enabled: false }).tree), [], 'a host that does not know the flag shows no switch')
})
