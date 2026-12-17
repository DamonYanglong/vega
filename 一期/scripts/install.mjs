import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const help = `node install.mjs <validate|install|update|uninstall> [--dry-run] [--force]

  validate    用 ZCode 校验本地市场和插件
  install     校验后注册本地市场，安装用户级插件
  update      从当前目录重新注册市场并更新插件
  uninstall   仅卸载插件，保留插件数据和本地市场

  --dry-run   仅显示即将执行的命令，不调用 ZCode
  --force     仅限卸载，跳过 ZCode 的交互确认，仍保留插件数据`
const args = process.argv.slice(2)
const dry = args.includes('--dry-run')
const force = args.includes('--force')
const actions = args.filter(arg => !['--dry-run', '--force'].includes(arg))
const action = actions[0]
const dir = dirname(fileURLToPath(import.meta.url))
const market = existsSync(join(dir, 'marketplace.json')) ? dir : join(dir, '..', 'build')
const plugin = join(market, 'dingrelay')
const name = 'dingrelay-local'
const id = 'dingrelay@' + name

function run(...params) {
  const argv = ['plugins', ...params]
  if (dry) {
    const quote = arg => /^[\w.@/-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'"
    console.log('zcode ' + argv.map(quote).join(' '))
    return
  }
  const inspect = params[0] === 'list'
  const options = inspect ? {stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 8 * 1024 * 1024}
    : {stdio: 'inherit'}
  let result = spawnSync('zcode', argv, options)
  if (result.error?.code === 'ENOENT' && process.platform === 'darwin') {
    const cli = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'
    if (existsSync(cli)) result = spawnSync(process.execPath, [cli, ...argv], options)
  }
  if (inspect && result.status !== 0) throw new Error('读取插件列表失败。')
  if (result.error) throw new Error('无法运行 ZCode，请检查安装位置及 PATH。')
  if (result.status !== 0) process.exit(result.status ?? 1)
  if (inspect) return JSON.parse(result.stdout)
}

function checkFiles(root) {
  for (const file of ['entry.mjs', 'entry.js', 'inbox.html', 'capture.js', 'channel.js', 'context-reader.js', 'lookup.js', 'take.js','wait.js','silent.js','silent-channel.js','origin-index.js','background-evidence.js', 'hooks/hooks.json', 'bin/dws']) {
    if (!lstatSync(join(root, file), {throwIfNoEntry: false})?.isFile()) {
      throw new Error('插件缺少 ' + file + '，请检查安装包。')
    }
  }
  try { accessSync(join(root, 'bin/dws'), constants.X_OK) }
  catch { throw new Error('插件 bin/dws 缺少执行权限，请检查解压方式或安装包权限。') }
}

function checkCatalog() {
  const json = path => JSON.parse(readFileSync(path, 'utf8'))
  const index = json(join(market, 'marketplace.json'))
  const meta = json(join(plugin, '.zcode-plugin', 'plugin.json'))
  if (index.name !== name || index.plugins?.length !== 1 || index.plugins[0].name !== 'dingrelay' ||
      index.plugins[0].source !== './dingrelay' || index.plugins[0].version !== meta.version ||
      meta.name !== 'dingrelay' || meta.extension?.main !== './entry.mjs' || !meta.version) {
    throw new Error('本地市场或插件内容不完整，请重新解压安装包或运行 npm run package。')
  }
  checkFiles(plugin)
  return meta.version
}

function checkInstalled(version) {
  try {
    const inventory = run('list', '--json')
    if (dry) return
    const matches = inventory.filter(item => item.id === id)
    if (matches.length !== 1 || matches[0].version !== version || !isAbsolute(matches[0].rootPath)) {
      throw new Error('无法确认插件版本或安装路径。')
    }
    checkFiles(matches[0].rootPath)
  } catch {
    throw new Error('安装或更新命令已执行，未能核实缓存版本、插件文件或 bin/dws 执行权限。请先检查已安装插件，避免重复安装。')
  }
}

function main() {
  if (!args.length || args.includes('--help') || args.includes('-h')) return console.log(help)
  if (actions.length !== 1 || !['validate', 'install', 'update', 'uninstall'].includes(action) ||
      (force && action !== 'uninstall')) {
    console.error(help)
    process.exitCode = 2
    return
  }
  if (action === 'uninstall') {
    run('uninstall', id, '--scope', 'user', '--keep-data', ...(force ? ['--force'] : []))
    return
  }
  const version = checkCatalog()
  run('validate', market)
  run('validate', plugin)
  if (action === 'validate') return
  // A downloaded release can have a different absolute path from its predecessor.
  run('marketplace', 'add', market, '--scope', 'user')
  if (action === 'update') run('marketplace', 'update', name)
  run(action, id, '--scope', 'user')
  checkInstalled(version)
  if (!dry) console.log('请重启 ZCode，并从左侧导航打开 Vega。')
}
try {
  main()
} catch (error) {
  console.error(error.code === 'ENOENT' ? '未找到安装包，请先运行 npm run package 或解压完整安装包。' : error.message)
  process.exitCode = 1
}
