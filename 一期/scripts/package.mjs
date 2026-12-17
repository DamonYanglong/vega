import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = join(root, 'build')
const manifestPath = '.zcode-plugin/plugin.json'
const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
const manifest = readJson(join(root, 'plugin', manifestPath))
const {name, description, version} = manifest
if (name !== 'dingrelay' || manifest.extension?.main !== './entry.mjs' ||
    !version || version !== readJson(join(root, 'package.json')).version) {
  throw new Error('Plugin identity, entry point or version mismatch.')
}

// Stage the complete package before replacing a previous generated build.
const temp = mkdtempSync(join(root, '.dingrelay-build-'))
const staged = join(temp, 'build')
const previous = join(temp, 'previous')
function write(path, text) {
  const file = join(staged, path)
  mkdirSync(dirname(file), {recursive: true})
  writeFileSync(file, text, {flag: 'wx'})
}
function copy(source, path) {
  const file = join(root, source)
  if (!lstatSync(file).isFile()) throw new Error('Expected a regular file: ' + source)
  const text = readFileSync(file, 'utf8')
  if (text.includes(resolve(root)) || /\/(?:Users|home|private\/var\/folders)\//.test(text)) {
    throw new Error('Remove local paths before packaging: ' + source)
  }
  write(path, text)
}

// Match compiled JS to current runtime sources. Ignore obsolete compiler output,
// source maps, hidden files, test fixtures and the standalone CLI.
function copyModules(dir = '') {
  for (const file of readdirSync(join(root, 'src', dir), {withFileTypes: true})) {
    if (file.name.startsWith('.') || /^(?:__tests__|tests?|fixtures?)$/.test(file.name)) continue
    const rel = join(dir, file.name)
    if (file.isDirectory()) copyModules(rel)
    if (!file.isFile() || !rel.endsWith('.ts') ||
        /(?:^|\.)(?:d|tests?|spec|fixtures?)\.ts$/.test(file.name) || rel === 'cli.ts') continue
    const compiled = rel.slice(0, -3) + '.js'
    copy(join('dist/src', compiled), join(name, compiled))
  }
}

try {
  copyModules()
  if (!['entry.js','capture.js','channel.js','context-reader.js','lookup.js','take.js','wait.js','silent.js','silent-channel.js','origin-index.js','background-evidence.js'].every(file => existsSync(join(staged, name, file)))) {
    throw new Error('缺少编译后的插件入口或发送回执模块。')
  }
  copy(join('plugin', manifestPath), join(name, manifestPath))
  copy('plugin/inbox.html', join(name, 'inbox.html'))
  copy('plugin/hooks/hooks.json', join(name, 'hooks/hooks.json'))
  copy('plugin/bin/dws', join(name, 'bin/dws'))
  chmodSync(join(staged, name, 'bin/dws'), 0o755)
  copy('scripts/install.mjs', 'install.mjs')
  copy('scripts/register-reply.mjs', 'register-reply.mjs')
  copy('LICENSE', 'LICENSE')
  copy('INSTALL.md', 'INSTALL.md')
  write(join(name, 'entry.mjs'), "export { activate, deactivate } from './entry.js'\n")
  write(join(name, 'package.json'), JSON.stringify({name, version, type: 'module', private: true}, null, 2) + '\n')
  write('marketplace.json', JSON.stringify({
    name: 'dingrelay-local',
    plugins: [{ name, version, description, source: './dingrelay' }]
  }, null, 2) + '\n')
  if (existsSync(output)) {
    const files = lstatSync(output).isDirectory() ? readdirSync(output) : null
    if (!files || files.some(file => !['marketplace.json', 'dingrelay', 'install.mjs', 'register-reply.mjs', 'LICENSE', 'INSTALL.md', '.DS_Store'].includes(file))
        || (files.length > 0 && (!files.includes('marketplace.json') ||
          readJson(join(output, 'marketplace.json')).name !== 'dingrelay-local'))) {
      throw new Error('Refusing to replace an unrelated build directory.')
    }
    renameSync(output, previous)
  }
  try {
    renameSync(staged, output)
  } catch (error) {
    if (existsSync(previous)) renameSync(previous, output)
    throw error
  }
  rmSync(previous, {recursive: true, force: true})
  console.log('Built dingrelay@dingrelay-local ' + version + ' in build/')
} finally {
  // Leave the previous build recoverable if restoration itself fails.
  if (!existsSync(previous)) rmSync(temp, {recursive: true, force: true})
}
