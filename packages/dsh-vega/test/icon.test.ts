/** 固定使用虚构的会话、工作区、账号和目录。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'

const here = (rel: string) => new URL(import.meta.url.endsWith('.ts') ? `../${rel}` : `../../${rel}`, import.meta.url)
const client = await readFile(here('dist/client.js'), 'utf8')
const icon = await readFile(here('icon.svg'), 'utf8')

test('入口图标是包内 icon.svg 本身：构建时注入原文，以图片显示，不读主题色', () => {
  const literal = client.match(/const PLUGIN_ICON = ("(?:[^"\\]|\\.)*")/)?.[1]
  assert.ok(literal, '客户端应携带构建时注入的图标原文')
  assert.equal(JSON.parse(literal), icon)
  assert.match(client, /const ICON_SOURCE = `data:image\/svg\+xml;utf8,\$\{encodeURIComponent\(PLUGIN_ICON\)\}`/)
  assert.match(client, /function Icon\(\{ size = 16 \}\) \{\s*return h\('img', \{ src: ICON_SOURCE, width: size, height: size, alt: '' \}\)\s*\}/)
})

test('对话头部的按钮写作 Vega，可访问名称包含可见文字，待决定时附数量说明', () => {
  assert.match(client, /className: 'vg-avatar'[\s\S]{0,400}?h\('span', \{ className: 'vg-logo' \}, h\(Icon\)\), t\('name'\)/)
  assert.doesNotMatch(client, /h\(Icon\)\), t\('title'\)/)
  assert.match(client, /const label = count \? `\$\{t\('avatar'\)\} · \$\{t\('flowDecisions', \{ count \}\)\}` : t\('avatar'\)/)
  // 侧栏入口沿用同一个图标组件，宿主传入的 size 直接生效。
  assert.match(client, /name: 'sidebar\.panellist', id: panelId, order: 31, label: \(\) => t\('name'\),\s*\}, Icon\)\)/)
})

test('图标不再画跟随文字色的圆盘，四处入口一致，皮肤改写底色令牌也不出现色块', () => {
  const rule = client.match(/^[ \t]*\.vg-logo\{([^}]*)\}/m)?.[1]
  assert.ok(rule, '应有一个只定尺寸的盒子承载图标')
  assert.doesNotMatch(rule, /background|border-radius|color/)
  assert.match(client, /\.vg-logo img\{[^}]*width:100%[^}]*height:100%/)
  assert.doesNotMatch(client, /vg-star/)
  // 其他模块里仍有跟随文字色的小箭头；只约束入口图标本身不画 svg、不读 currentColor。
  assert.doesNotMatch(client.match(/function Icon\([^)]*\) \{[^}]*\}/)?.[0] ?? '', /svg|currentColor/)
  assert.equal(client.split("h('span', { className: 'vg-logo' }, h(Icon))").length - 1, 3)
  assert.match(client, /\.vg-ding-start \.vg-logo\{height:28px;width:28px\}/)
})
