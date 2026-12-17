// 仅供已获确认的本机发起端使用。标准输入承载标识，界面与消息事件不能注册目标。
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { Dws } from './dingrelay/dws.js'
import { verifyOrigin } from './dingrelay/origin-index.js'
import { persistentStore } from './dingrelay/vault.js'
import { errorCode } from './dingrelay/relay.js'

async function register() {
  if (process.argv.length!==2 || process.stdin.isTTY) throw new Error('INVALID')
  const input=readFileSync(0,'utf8')
  if (Buffer.byteLength(input)>16384) throw new Error('LIMIT')
  let request
  try { request=JSON.parse(input) } catch { throw new Error('INVALID') }
  if (!request || typeof request!=='object') throw new Error('INVALID')
  const {profile,peerId,outboundId,topics,origin,minutes,confirmed}=request
  if (confirmed!==true || !Number.isSafeInteger(minutes) || minutes<1 || minutes>2880 ||
      !Array.isArray(topics) || !topics.length || topics.length>8) throw new Error('INVALID')
  if (!verifyOrigin(origin)) throw new Error('STALE')
  const bin=['/opt/homebrew/bin/dws','/usr/local/bin/dws',join(homedir(),'.local/bin/dws')].find(existsSync)
  if (!bin) throw new Error('NO_DWS')
  const source=await new Dws(bin).confirmOutbound(profile,peerId,outboundId,topics)
  const path=join(homedir(),'.zcode','cli','plugins','data','dingrelay@dingrelay-local')
  if (!existsSync(path) || !verifyOrigin(origin)) throw new Error('STALE')
  const store=persistentStore(path)
  try {
    store.armReply({...source,origin,expires:source.sentAt+minutes*60000})
    console.log('已登记一次验收。请在 Vega 中核对目标并开启监听。')
  } finally { store.close() }
}
try { await register() }
catch(e) {
  console.error('未能确认登记结果，请先核对 Vega 中的等待记录。错误码 '+errorCode(e))
  process.exitCode=1
}
