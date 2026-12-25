/**
 * 把 @vega/core 与 @vega/connectors 的编译产物复制进本包的 dist/，让 dsh-vega 成为一个自包含的 bundle。
 *
 * 原因：DSH 的 `plugin_manager install_bundle` 会在 profile 工作区里用 pnpm 安装依赖，
 * 工作区私有包 `@vega/core` / `@vega/connectors`（不在 registry 上）会被当成普通依赖去解析而失败；
 * 而 `dsh-app-boot` 的 ResolutionRouter 只会把 `peerDependencies` 里声明的 `@deepseek-ai/*`
 * 路由到宿主副本，不会替我们解析普通依赖。两个工作区包都没有运行时依赖（只用 node 内置模块），
 * 所以直接复制 ESM 产物，并把本包产物里对它们的导入说明符改写成相对路径。
 *
 * 用法：在 `tsc` 之后执行 `node scripts/bundle-core.mjs`（已接入 `npm run build`）。
 * 注意：core 与 connectors 必须先完成各自构建（工作区根目录 `npm run build` 按依赖顺序保证这一点）。
 */
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageDir = join(here, '..')
const coreDist = join(packageDir, '..', 'core', 'dist', 'src')
const connectorsDist = join(packageDir, '..', 'connectors', 'dist', 'src')
const target = join(packageDir, 'dist')
const coreTarget = join(target, 'core')
const connectorsTarget = join(target, 'connectors', 'src')

/** 复制一个工作区包的 ESM 产物（不含测试），只保留运行时需要的 .js。 */
async function copyWorkspacePackage(source, destination, name) {
  await stat(join(source, 'index.js')).catch(() => {
    throw new Error(`找不到 ${name} 的编译产物：${source}/index.js。请先构建对应工作区包。`)
  })
  await rm(destination, { recursive: true, force: true })
  await mkdir(dirname(destination), { recursive: true })
  await cp(source, destination, {
    recursive: true,
    filter: (path) => {
      const rel = relative(source, path)
      return rel === '' || (!rel.startsWith('test') && !rel.endsWith('.d.ts') && !rel.endsWith('.map'))
    },
  })
}

/** 列出目录下全部 .js 文件（相对路径）。 */
async function listJs(dir, prefix = '') {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...await listJs(join(dir, entry.name), rel))
    else if (entry.name.endsWith('.js')) out.push(rel)
  }
  return out
}

/**
 * 把 dsh-vega 自身产物里的 `@vega/core` / `@vega/connectors/<sub>` 改写为指向内嵌产物的相对路径。
 * 只处理 dist/src（运行时代码）；dist/test 在工作区内运行，继续解析符号链接。
 */
async function rewriteSpecifiers() {
  const files = [
    ...await listJs(join(target, 'src')).then(paths => paths.map(rel => ({ base: 'src', rel }))),
    ...await listJs(join(target, 'connectors', 'src')).then(paths => paths.map(rel => ({ base: 'connectors/src', rel }))),
  ]
  // `tail` is the part after `@vega/`: `core` or `connectors/<subpath>`.
  const resolveEmbedded = (tail) => {
    if (tail === 'core') return 'core/index.js'
    const match = /^connectors\/([a-z]+)$/.exec(tail)
    return match ? `connectors/src/${match[1]}/index.js` : undefined
  }
  let rewritten = 0
  for (const { base, rel } of files) {
    const file = join(target, base, rel)
    const before = await readFile(file, 'utf8')
    const after = before.replace(/(['"])@vega\/(core|connectors(?:\/[a-z]+)?)\1/g, (whole, quote, specifier) => {
      const embedded = resolveEmbedded(specifier)
      if (!embedded) return whole
      let path = relative(dirname(join(base, rel)), embedded).split('\\').join('/')
      if (!path.startsWith('.')) path = `./${path}`
      return `${quote}${path}${quote}`
    })
    if (after !== before) {
      await writeFile(file, after)
      rewritten++
    }
  }
  return rewritten
}

async function writeNotes() {
  const corePackage = JSON.parse(await readFile(join(packageDir, '..', 'core', 'package.json'), 'utf8'))
  const connectorsPackage = JSON.parse(await readFile(join(packageDir, '..', 'connectors', 'package.json'), 'utf8'))
  await writeFile(join(coreTarget, 'BUNDLED.md'), [
    '# 内嵌的 @vega/core',
    '',
    `本目录由 \`scripts/bundle-core.mjs\` 在构建时从 \`packages/core/dist/src\` 复制而来，版本 ${corePackage.version}。`,
    '请勿直接修改；改 `packages/core` 后重新执行 `npm run build`。',
    '',
  ].join('\n'))
  await writeFile(join(target, 'connectors', 'BUNDLED.md'), [
    '# 内嵌的 @vega/connectors',
    '',
    `本目录由 \`scripts/bundle-core.mjs\` 在构建时从 \`packages/connectors/dist/src\` 复制而来，版本 ${connectorsPackage.version}。`,
    '请勿直接修改；改 `packages/connectors` 后重新执行 `npm run build`。',
    '',
  ].join('\n'))
}

/** 复制后做真实导入，确认内嵌产物可用，且 dsh-vega 的运行时代码只通过相对路径引用它们。 */
async function verify() {
  const core = await import(pathToFileURL(join(coreTarget, 'index.js')).href)
  if (typeof core.PreflightDoctor !== 'function') throw new Error('内嵌的 @vega/core 没有导出 PreflightDoctor')
  const connectors = await import(pathToFileURL(join(connectorsTarget, 'index.js')).href)
  if (typeof connectors.DingTalkConnector !== 'function' || typeof connectors.JsonlConnector !== 'function') throw new Error('内嵌的 @vega/connectors 没有导出连接器类')
  for (const dir of [coreTarget, join(target, 'connectors', 'src'), join(target, 'src')]) {
    for (const rel of await listJs(dir)) {
      const text = await readFile(join(dir, rel), 'utf8')
      if (/['"]@vega\//.test(text)) throw new Error(`产物仍然引用 @vega/* 工作区说明符：${join(relative(target, dir), rel)}`)
    }
  }
  console.log('verified dist/core/index.js and dist/connectors/src/index.js are importable and self-contained')
}

await copyWorkspacePackage(coreDist, coreTarget, '@vega/core')
await copyWorkspacePackage(connectorsDist, connectorsTarget, '@vega/connectors')
const rewritten = await rewriteSpecifiers()
await writeNotes()
await verify()
console.log(`bundled @vega/core → dist/core/, @vega/connectors → dist/connectors/src/ (rewrote ${rewritten} file(s))`)
