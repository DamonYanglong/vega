#!/usr/bin/env node
import {waitForReply} from './silent-channel.js'

process.exitCode=1
try {
  const {VEGA_TOOL_USE_ID:toolId,ZCODE_SESSION_ID:sessionId}=process.env
  if (process.argv.length===2 && sessionId && toolId && await waitForReply({sessionId,toolId})) process.exitCode=0
} catch { /* 失败时不输出路径、身份或原文。 */ }
// 输出管道可能仍有无法刷出的待写数据。失败后立即退出，不等待该管道恢复。
if (process.exitCode!==0) process.exit(1)
