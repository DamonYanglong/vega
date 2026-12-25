/** 全局设置（后台辅助模型与繁忙会话投递策略）：无钉钉依赖、即时热生效与前后端交互校验。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { VegaSettings, settingsCommand } from '../src/settings.js'
import type { RouteStore } from '../src/contract.js'
import type { BusyDeliveryMode } from '../src/ports.js'

function memoryMeta(initial: Record<string, string> = {}) {
  const table = new Map<string, { value: string }>(
    Object.entries(initial).map(([k, v]) => [k, { value: v }])
  )
  const meta: RouteStore['meta'] = {
    async get(k) { return table.get(k) },
    async put(k, v) { table.set(k, v) },
    async delete(k) { table.delete(k) },
    async entries() { return [...table] },
    async size() { return table.size },
  }
  return { table, meta }
}

const catalog = [
  { value: 'zai-coding-cn:glm-5.3-flash', providerId: 'zai-coding-cn', provider: 'zai-coding-cn', name: 'GLM-5.3-Flash', flash: true },
  { value: 'zai-coding-cn:glm-5.4', providerId: 'zai-coding-cn', provider: 'zai-coding-cn', name: 'GLM-5.4' },
  { value: 'demo-provider:thudm/glm-5.3-flashx', providerId: 'demo-provider', provider: 'demo-provider', name: 'thudm/glm-5.3-flashx', flash: true },
]

test('全局设置独立于钉钉：支持后台模型与繁忙投递策略热更新、跨重启持久化、旧键迁移及非法模型拦截', async () => {
  const { meta, table } = memoryMeta({
    'fast-model:v1': JSON.stringify({ revision: 'legacy-rev', fastModel: 'demo-provider:thudm/glm-5.3-flashx' }),
  })
  const applied: Array<{ fastModel: string; busyDelivery: BusyDeliveryMode }> = []
  const make = () => new VegaSettings({
    meta,
    defaults: { fastModel: '', busyDelivery: 'follow-dsh', gitlabEnabled: false },
    async listModels() {
      return {
        availableModels: catalog,
        primaryProvider: 'zai-coding-cn',
        primaryModel: 'zai-coding-cn / GLM-5.4',
        autoResolvedModel: 'zai-coding-cn / GLM-5.3-Flash',
      }
    },
    onChange(next) { applied.push(next) },
  })

  // 1) 启动自动迁移旧版 fast-model:v1 并触发热注入
  const s1 = make()
  await s1.init()
  assert.equal(s1.fastModel, 'demo-provider:thudm/glm-5.3-flashx')
  assert.equal(s1.busyDelivery, 'follow-dsh')
  assert.equal(s1.gitlabEnabled, false)
  assert.deepEqual(applied.at(-1), { fastModel: 'demo-provider:thudm/glm-5.3-flashx', busyDelivery: 'follow-dsh' })

  const v1 = await s1.request()
  assert.equal(v1.fastModel, 'demo-provider:thudm/glm-5.3-flashx')
  assert.equal(v1.busyDelivery, 'follow-dsh')
  assert.equal(v1.autoResolvedModel, 'zai-coding-cn / GLM-5.3-Flash')
  assert.equal(v1.availableModels.length, 3)

  // 2) 保存新模型与繁忙投递策略：即时回调热生效，写入独立键 vega-settings:v1
  const v2 = await s1.request({
    action: 'save',
    revision: v1.revision,
    fastModel: '',
    busyDelivery: 'wait-idle',
  })
  assert.equal(v2.fastModel, '')
  assert.equal(v2.busyDelivery, 'wait-idle')
  assert.deepEqual(applied.at(-1), { fastModel: '', busyDelivery: 'wait-idle' })
  assert.ok(table.has('vega-settings:v1'))
  assert.equal(JSON.parse(table.get('vega-settings:v1')!.value).gitlabEnabled, undefined, 'nothing saved a GitLab flag, so none is written')

  // 3) 拒绝过期 revision 与未在宿主配置的任意模型名；保存参数不再携带连接器开关
  await assert.rejects(
    s1.request({ action: 'save', revision: v1.revision, fastModel: 'off', busyDelivery: 'steer' }),
    /STALE/
  )
  await assert.rejects(
    s1.request({ action: 'save', revision: v2.revision, fastModel: 'evil:unconfigured', busyDelivery: 'steer' }),
    /INVALID/
  )
  assert.equal(settingsCommand.safeParse({ action: 'save', revision: 'r1', fastModel: 'off', gitlabEnabled: true }).success, false)

  // 4) 重启后完整恢复
  const s2 = make()
  await s2.init()
  assert.equal(s2.fastModel, '')
  assert.equal(s2.busyDelivery, 'wait-idle')
  assert.equal(s2.gitlabEnabled, false)

  // 5) 异步 onChange（例如连接器卡片完成预检）在 save 返回前等待完成
  let finishedToggle = false
  const s3 = new VegaSettings({
    meta,
    defaults: { fastModel: '', busyDelivery: 'follow-dsh', gitlabEnabled: false },
    async listModels() { return { availableModels: catalog } },
    async onChange() {
      await new Promise(resolve => setTimeout(resolve, 15))
      finishedToggle = true
    },
  })
  await s3.init()
  const cur = await s3.request()
  finishedToggle = false
  await s3.request({ action: 'save', revision: cur.revision, fastModel: '' })
  assert.equal(finishedToggle, true, 'save should await async onChange so connector cards read fresh state immediately')
})

test('旧构建保存在存储里的 GitLab 标记原样保留：保存其他设置不改写它，重启后仍是连接器的初始状态', async () => {
  const { meta, table } = memoryMeta({
    'vega-settings:v1': JSON.stringify({ revision: 'r-9', fastModel: '', busyDelivery: 'follow-dsh', gitlabEnabled: true }),
  })
  const make = () => new VegaSettings({
    meta,
    defaults: { fastModel: '', busyDelivery: 'follow-dsh', gitlabEnabled: false },
    async listModels() { return { availableModels: catalog } },
    onChange() {},
  })
  const s1 = make()
  await s1.init()
  assert.equal(s1.gitlabEnabled, true, 'the flag an older settings page saved is still the seed')
  const current = await s1.request()
  const view = await s1.request({ action: 'save', revision: current.revision, fastModel: 'zai-coding-cn:glm-5.4', busyDelivery: 'steer' })
  assert.equal('gitlabEnabled' in view, false, 'the view no longer exposes the flag')
  assert.equal(s1.gitlabEnabled, true, 'saving other settings keeps the flag as it is')
  assert.deepEqual(JSON.parse(table.get('vega-settings:v1')!.value),
    { revision: view.revision, fastModel: 'zai-coding-cn:glm-5.4', busyDelivery: 'steer', gitlabEnabled: true })
  const s2 = make()
  await s2.init()
  assert.equal(s2.gitlabEnabled, true, 'the flag survives the restart')
})

test('活动抽屉顶栏提供独立「设置」入口，钉钉连接页不再混入模型设置，中英文全局设置面板可交互保存', async () => {
  const bundle = await readFile(new URL(import.meta.url.endsWith('.ts') ? '../dist/client.js' : '../../dist/client.js', import.meta.url), 'utf8')
  assert.ok(bundle.includes('function VegaSettingsPage('), '客户端应打包独立的全局设置页')
  assert.ok(bundle.includes("!demo && button(t('setTitle')"), '活动抽屉顶栏应提供独立设置按钮')
  assert.match(bundle, /VegaConnectorsCards,\s*\{\s*ctx,\s*t,\s*revision:\s*data\?\.revision/, '保存设置更新 revision 后应联动刷新连接器预检卡片')
  const dingSection = bundle.slice(bundle.indexOf('function DingScope('), bundle.indexOf('function DingTalkConnection('))
  assert.doesNotMatch(dingSection, /DingModelSelect|setModel/, '钉钉连接页不应再混入全局模型设置')

  const code = bundle.slice(bundle.indexOf('const dict ='), bundle.indexOf('function Activity('))
  for (const lang of ['zh', 'en'] as const) {
    const submitted: unknown[] = []
    const state: unknown[] = []
    let controls: Array<{ type: string; props: Record<string, any>; children: unknown[] }> = []
    let cursor = 0
    const { VegaSettingsForm, dict } = runInNewContext(code + '\n;({ VegaSettingsForm, dict })', {
      React: { Fragment: 'fragment' },
      useState(initial: unknown) {
        const i = cursor++
        if (i >= state.length) state[i] = typeof initial === 'function' ? initial() : initial
        return [state[i], (value: unknown) => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
      },
      h(type: string | ((props: object) => unknown), props: Record<string, unknown>, ...children: unknown[]) {
        if (typeof type === 'function') return type(props)
        const row = { type, props: props ?? {}, children }
        controls.push(row)
        return row
      },
    })
    const viewData = {
      revision: 'rev-1',
      fastModel: '',
      busyDelivery: 'follow-dsh',
      primaryProvider: 'zai-coding-cn',
      primaryModel: 'zai-coding-cn / GLM-5.4',
      autoResolvedModel: 'zai-coding-cn / GLM-5.3-Flash',
      availableModels: catalog,
    }
    const draw = () => {
      controls = []
      cursor = 0
      const tree = VegaSettingsForm({
        data: viewData,
        busy: false,
        submit: (cmd: unknown) => submitted.push(cmd),
        t: (key: string, params?: Record<string, unknown>) => {
          assert.ok(dict[lang][key], '缺少翻译 ' + key)
          return String(dict[lang][key]).replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? `{${k}}`))
        },
      })
      return JSON.stringify(tree)
    }

    const html1 = draw()
    assert.match(html1, /GLM-5\.3-Flash/)
    const selects = () => controls.filter(c => c.type === 'select').map(c => c.props)
    // 连接器的开关在它自己的卡片上：表单不再单独放一个 GitLab 通知下拉。
    assert.equal(selects().length, 2, '应包含后台模型与繁忙时投递两个选择器')
    assert.equal(html1.includes('setGitlab'), false, '表单不再出现 GitLab 通知的文案键')

    // 切换模型 + 切换繁忙投递策略为 wait-idle 并保存
    selects()[0]!.onChange({ target: { value: 'demo-provider:thudm/glm-5.3-flashx' } })
    draw()
    selects()[1]!.onChange({ target: { value: 'wait-idle' } })
    draw()
    const saveBtn = controls.find(c => c.type === 'button' && String(c.props.className).includes('vg-primary'))!
    assert.equal(saveBtn.props.disabled, false)
    saveBtn.props.onClick()
    // 保存不再携带 GitLab 的开关：一个连接器只由它的卡片开关。
    assert.deepEqual(structuredClone(submitted), [{
      action: 'save',
      revision: 'rev-1',
      fastModel: 'demo-provider:thudm/glm-5.3-flashx',
      busyDelivery: 'wait-idle',
    }])
  }
})
