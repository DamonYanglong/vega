/**
 * Builds the bundle config layer (`dist/cordis.patch.yml`) from the safe
 * defaults in `cordis.patch.yml`, keeping the choices the owner made in the
 * local build. Nothing here reads or writes the profile of the user.
 */
import { readFile, writeFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const target = new URL('dist/cordis.patch.yml', root)
const base = await readFile(new URL('cordis.patch.yml', root), 'utf8')
const mode = process.argv[2]
const anchor = '          taskRelay: wake'
if (base.split(anchor).length !== 2 || base.includes('activitySessionIds')) {
  throw new Error('默认配置模板不符，拒绝构建')
}

// Only a one-line local list right before the task relay line is recognised. Anything else
// leaves the file as it is, and nothing of it is printed. The personal inbox of Multica has
// no key in the defaults any more: it follows the connector unless a config says `false`.
function localTemplate(current) {
  let template = base
  for (const key of ['multicaEnabled', 'gitlabEnabled']) {
    // The local build keeps the value it has, on or off, whatever the template default is.
    const local = current.match(new RegExp('^        ' + key + ': (true|false)$', 'm'))
    if (local) template = template.replace(new RegExp('^        ' + key + ': (?:true|false)$', 'm'), '        ' + key + ': ' + local[1])
  }
  const busyMatch = current.match(/^        busyDelivery: (follow-dsh|steer|wait-idle|queue)$/m)
  if (busyMatch) {
    template = template.replace('        busyDelivery: follow-dsh', `        busyDelivery: ${busyMatch[1]}`)
  }
  const fastMatch = current.match(/^        fastModel: ('[A-Za-z0-9_./:-]{0,128}'|[A-Za-z0-9_./:-]{1,128})$/m)
  if (fastMatch && fastMatch[1] !== "''") {
    template = template.replace("        fastModel: ''", `        fastModel: ${fastMatch[1]}`)
  }
  if (!current.includes('activitySessionIds')) return template
  const row = current.match(/^        dot:\n(?:          .*\n)*?(          activitySessionIds: (\[.*\])\n)          taskRelay: (?:wake|inject|off)$/m)
  let ids
  try { if (row) ids = JSON.parse(row[2]) } catch { /* One error for all cases, so that nothing of the file is echoed. */ }
  if (!row || current.replace(row[1], '').includes('activitySessionIds') ||
      !Array.isArray(ids) || ids.length > 128 || ids.some(id => typeof id !== 'string' || !/^session-[A-Za-z0-9_-]{1,128}$/.test(id))) {
    throw new Error('无法安全保留本机会话配置，请检查 dot.activitySessionIds')
  }
  return template.replace(anchor, row[1] + anchor)
}

if (mode === '--verify-defaults') {
  // Packing is only allowed from the defaults: a local build never ships.
  if (await readFile(target, 'utf8') !== base) throw new Error('本地配置禁止打包，请先恢复默认构建再打包')
} else if (mode === '--defaults') {
  await writeFile(target, base, { mode: 0o600 })
} else if (mode === undefined) {
  const current = await readFile(target, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  // A rebuild keeps the local choices; keys of an older build that no longer exist are not carried over.
  await writeFile(target, localTemplate(current), { mode: 0o600 })
} else {
  throw new Error('未知选项')
}
