import { delimiter } from 'node:path'

// macOS GUI apps may inherit just the system paths. The npm launcher uses
// /usr/bin/env node, even when DWS itself is addressed by absolute path.
export function dwsEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const paths = new Set((env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(delimiter))
  paths.add('/opt/homebrew/bin')
  paths.add('/usr/local/bin')
  return { ...env, PATH: [...paths].join(delimiter) }
}
