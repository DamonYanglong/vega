import assert from 'node:assert/strict'
import test from 'node:test'
import type { RunResult } from '@vega/core'
import {
  createGitLabClient,
  extractGitLabMrRefs,
  isTerminalPipelineStatus,
} from '@vega/connectors/gitlab'

const USER_JSON = {
  id: 7,
  username: 'demo-owner',
  name: '林晓峰',
  web_url: 'https://git.example.com/demo-owner',
}

test('createGitLabClient 探测 glab 身份并绑定 host+userId 分区，解析 Todos、MR 与 merge_commit_sha 流水线', async () => {
  const calls: Array<{ cmd: string; args: string[] }> = []
  const run = async (cmd: string, args: string[]): Promise<RunResult> => {
    calls.push({ cmd, args })
    const ep = args[1] ?? ''
    if (ep === 'user') {
      return { code: 0, stdout: JSON.stringify(USER_JSON), stderr: '' }
    }
    if (ep.startsWith('todos?')) {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          {
            id: 882861,
            action_name: 'unmergeable',
            target_type: 'MergeRequest',
            target_url: 'https://git.example.com/acme/ads/billing/union/-/merge_requests/566',
            body: 'feat(management): 新增诊断agent批量启停联盟订单接口（需求系统1000002）',
            created_at: '2026-12-23T16:24:38.012+08:00',
            updated_at: '2026-12-23T16:24:38.012+08:00',
            author: { id: 4097, username: 'weijie9', name: '房炜杰' },
            project: { id: 4001, name: 'union', path_with_namespace: 'acme/ads/billing/union' },
            target: {
              id: 920566,
              iid: 566,
              project_id: 4001,
              title: 'feat(management): 新增诊断agent批量启停联盟订单接口（需求系统1000002）',
              state: 'opened',
              source_branch: 'feature/20261221-1000002-agent-order-status-batch',
              target_branch: 'master',
              merge_status: 'cannot_be_merged',
              web_url: 'https://git.example.com/acme/ads/billing/union/-/merge_requests/566',
            },
          },
        ]),
      }
    }
    if (ep === 'projects/acme%2Fads%2Fbilling%2Funion/merge_requests/567') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          id: 920567,
          iid: 567,
          project_id: 4001,
          title: 'feat(dingtalk): 诊断 agent 调整预算后向运营群发送订单变更卡片（需求系统 1000001_1）',
          state: 'merged',
          source_branch: 'feature/20261222-ops-budget-notify',
          target_branch: 'master',
          merge_status: 'can_be_merged',
          merged_at: '2026-12-22T19:04:54.134+08:00',
          merge_commit_sha: 'f00dcafef00dcafef00dcafef00dcafef00dcafe',
          merged_by: { username: 'demo-owner', name: '林晓峰' },
          references: { full: 'acme/ads/billing/union!567' },
          web_url: 'https://git.example.com/acme/ads/billing/union/-/merge_requests/567',
        }),
      }
    }
    if (ep.startsWith('projects/4001/pipelines?sha=f00dcafe')) {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          {
            id: 2630769,
            status: 'success',
            ref: 'master',
            sha: 'f00dcafef00dcafef00dcafef00dcafef00dcafe',
            updated_at: '2026-12-22T19:18:45.000+08:00',
            web_url: 'https://git.example.com/acme/ads/billing/union/-/pipelines/2630769',
          },
        ]),
      }
    }
    if (ep === 'projects/4001/pipelines/2630769/jobs?per_page=50') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          { id: 101, name: 'coverage', stage: 'coverage', status: 'success', duration: 12.3 },
          { id: 102, name: 'build-sonar', stage: 'build-sonar', status: 'success', duration: 830.6 },
        ]),
      }
    }
    return { code: 1, stdout: '', stderr: 'not found' }
  }

  const client = await createGitLabClient(run, { glabCommand: 'glab' })
  assert.ok(client)
  assert.equal(client.identity.host, 'git.example.com')
  assert.equal(client.identity.username, 'demo-owner')
  assert.equal(client.partition.length, 24)
  assert.equal(await client.current(), true)

  const todos = await client.pendingTodos()
  assert.equal(todos.length, 1)
  assert.equal(todos[0]!.actionName, 'unmergeable')
  assert.equal(todos[0]!.mergeRequest?.reference, 'acme/ads/billing/union!566')
  assert.equal(todos[0]!.mergeRequest?.unmergeable, true)

  const mr = await client.mergeRequest('acme/ads/billing/union', 567)
  assert.ok(mr)
  assert.equal(mr.state, 'merged')
  assert.equal(mr.mergeCommitSha, 'f00dcafef00dcafef00dcafef00dcafef00dcafe')

  const pipes = await client.pipelinesBySha(mr.projectId, mr.mergeCommitSha!)
  assert.equal(pipes.length, 1)
  assert.equal(pipes[0]!.status, 'success')
  assert.equal(isTerminalPipelineStatus(pipes[0]!.status), true)
  assert.equal(isTerminalPipelineStatus('running'), false)

  const jobs = await client.pipelineJobs(mr.projectId, pipes[0]!.id)
  assert.deepEqual(
    jobs.map((j) => `${j.name}:${j.status}`),
    ['coverage:success', 'build-sonar:success'],
  )
  assert.ok(calls.every((c) => c.args[0] === 'api' && c.args.length === 2), '客户端应仅发送双参数只读 glab api 请求')
})

test('glab 未登录或输出非法时优雅返回 undefined；extractGitLabMrRefs 只提取同主机合法 MR 链接', async () => {
  const unauth = await createGitLabClient(async () => ({ code: 1, stdout: '', stderr: 'not logged in' }), {
    glabCommand: 'glab',
  })
  assert.equal(unauth, undefined)

  const refs = extractGitLabMrRefs(
    'glab mr create --title "feat: notify" --description "desc" --target-branch master',
    [
      'Creating merge request for feature/20261223-notify into master in acme/ads/billing/union',
      'https://git.example.com/acme/ads/billing/union/-/merge_requests/568',
      'https://github.com/other/repo/-/merge_requests/99',
    ].join('\n'),
    'git.example.com',
  )
  assert.deepEqual(refs, [
    {
      host: 'git.example.com',
      projectPath: 'acme/ads/billing/union',
      iid: 568,
      reference: 'acme/ads/billing/union!568',
      webUrl: 'https://git.example.com/acme/ads/billing/union/-/merge_requests/568',
    },
  ])
  assert.deepEqual(extractGitLabMrRefs('echo https://git.example.com/a/b/-/merge_requests/1', 'https://git.example.com/a/b/-/merge_requests/1'), [])
})
