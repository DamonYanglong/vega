/**
 * DSH 只加载一个 Client factory：把无依赖的局部模块放入工厂作用域，不引入 React 副本；
 * 并把包内 icon.svg 的原文注入入口图标，使界面上的图标与插件管理器显示的始终是同一份文件。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { Script } from 'node:vm'
const root = new URL('../', import.meta.url)
const source = name => readFile(new URL(name, root), 'utf8')
const icon = await source('icon.svg')
if (!/^\s*<svg[\s>]/.test(icon)) throw new Error('icon.svg 必须是 SVG 文档')
const [shell, ...modules] = await Promise.all([
  'client.js', 'client/navigation.js', 'client/sidebar.js', 'client/flow.js', 'client/handoff.js', 'client/connection.js', 'client/connectors.js', 'client/settings.js',
].map(source))
const marker = '/* VEGA_CLIENT_MODULES */'
// 源文件里的占位是「注释 + 空串」，整体换成图标原文，注入后不留悬空的空串。
const iconMarker = "/* VEGA_PLUGIN_ICON */ ''"
if (shell.split(marker).length !== 2) throw new Error('客户端模块插入点必须唯一')
if (shell.split(iconMarker).length !== 2) throw new Error('插件图标插入点必须唯一')
const bundle = shell
  .replace(marker, () => modules.join('\n').replace(/^export (?=(async )?function )/gm, ''))
  .replace(iconMarker, () => JSON.stringify(icon))
new Script(bundle, { filename: 'dist/client.js' }) // 仅检查语法，不执行浏览器入口
await mkdir(new URL('dist/', root), { recursive: true })
await writeFile(new URL('dist/client.js', root), bundle)
