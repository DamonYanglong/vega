import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

function sample(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'vega-package-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  for (const path of ['scripts/package.mjs','scripts/install.mjs','scripts/register-reply.mjs',
    'package.json','plugin/.zcode-plugin/plugin.json','plugin/inbox.html','plugin/hooks/hooks.json',
    'plugin/bin/dws','LICENSE','INSTALL.md']) {
    mkdirSync(dirname(join(root,path)), {recursive:true})
    copyFileSync(resolve(path),join(root,path))
  }
  // 只对临时目录里的虚构编译产物打包，不调用工作区的构建或真实 ZCode。
  mkdirSync(join(root,'src'))
  mkdirSync(join(root,'dist/src'),{recursive:true})
  for (const name of ['entry','capture','channel','context-reader','lookup','take','wait','silent','silent-channel','origin-index','background-evidence']) {
    writeFileSync(join(root,'src',name+'.ts'),'')
    writeFileSync(join(root,'dist/src',name+'.js'),'export {}')
  }
  const stage = join(root,'build','dingrelay')
  const cache = join(root,'fake-cache')
  const calls = join(root,'calls')
  const version = JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version
  const run = (file:string,...args:string[]) => spawnSync(process.execPath,[join(root,file),...args],{
    cwd:root,encoding:'utf8',timeout:5000,env:{HOME:root,PATH:root,CALLS:calls,
      RESULT:JSON.stringify([{rootPath:cache,id:'dingrelay@dingrelay-local',version}])}
  })
  writeFileSync(join(root,'zcode'), '#!/bin/sh\necho "$*" >> "$CALLS"\nif [ "$2" = list ]; then echo "$RESULT"; fi\n',
    {mode:0o700})
  const build = run('scripts/package.mjs')
  assert.equal(build.status,0,build.stderr)
  return {stage,cache,calls,install:(...args:string[])=>run('build/install.mjs',...args)}
}

test('安装包包含发送钩子和 0755 入口，安装前检查可执行权限', t=>{
  const f=sample(t)
  const entry=join(f.stage,'bin/dws')
  assert.equal(lstatSync(entry).mode & 0o777,0o755)
  assert.equal(readFileSync(join(f.stage,'hooks/hooks.json'),'utf8'),readFileSync('plugin/hooks/hooks.json','utf8'))
  assert.equal(f.install('install','--dry-run').status,0)
  chmodSync(entry,0o644)
  assert.notEqual(f.install('validate').status,0)
  assert.equal(existsSync(f.calls),false)
})

test('安装后按实际缓存核对入口，丢失执行位时明确报错且不重试', t=>{
  const f=sample(t)
  cpSync(f.stage,f.cache,{recursive:true})
  assert.equal(f.install('install').status,0)
  chmodSync(join(f.cache,'bin/dws'),0o644)
  const r=f.install('update')
  assert.notEqual(r.status,0)
  assert.match(r.stderr,/已执行/)
  const calls=readFileSync(f.calls,'utf8').trim().split('\n')
  assert.equal(calls.filter(line=>line.startsWith('plugins update ')).length,1)
  assert.equal(calls.filter(line=>line==='plugins list --json').length,2)
})

test('安装前缺少单条原话读取工具必须停止，不能留下半套可用的钩子',t=>{
  const f=sample(t)
  rmSync(join(f.stage,'take.js'))
  const result=f.install('update')
  assert.notEqual(result.status,0)
  assert.match(result.stderr,/take\.js/)
  assert.equal(existsSync(f.calls),false)
})

test('静默回投缺少等待入口或验证模块时停止安装', t=>{
  for(const name of ['wait','silent','silent-channel','origin-index','background-evidence']) {
    const f=sample(t)
    rmSync(join(f.stage,name+'.js'))
    const r=f.install('update')
    assert.notEqual(r.status,0)
    assert(r.stderr.includes(name+'.js'),r.stderr)
    assert.equal(existsSync(f.calls),false)
  }
})

test('缺少上下文查询入口时不允许更新插件',t=>{
  const f=sample(t)
  for(const file of ['context-reader.js','lookup.js']) assert(existsSync(join(f.stage,file)))
  rmSync(join(f.stage,'context-reader.js'))
  assert.notEqual(f.install('update').status,0)
  assert.equal(existsSync(f.calls),false)
})
