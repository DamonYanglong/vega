#!/usr/bin/env node
import { takeReply } from './channel.js'

// Bash 从所在会话取得身份，命令行只能提供一次性令牌。
process.exitCode=1
process.stdout.on('error',()=>{process.exitCode=1})
try {
  const {ZCODE_SESSION_ID:sessionId,VEGA_TOOL_USE_ID:toolId}=process.env
  if (process.argv.length===3 && sessionId && toolId) {
    const raw=await takeReply({sessionId,toolId,token:process.argv[2]})
    if (raw!==undefined) {
      process.stdout.write(raw)
      process.exitCode=0
    }
  }
} catch { /* 取回失败不暴露令牌、路径或消息，也不重试。 */ }
