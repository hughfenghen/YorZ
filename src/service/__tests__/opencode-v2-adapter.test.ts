import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * opencode v2 协议适配器的单元测试。
 *
 * 用假的 `spawn` 顶掉本地服务端，用假的 `fetch` 顶掉 HTTP 层，这样协议形状
 * （尤其是 prompt body 的平铺结构、事件名、消息结构）可以被精确断言——这三处
 * 正是官方 SDK 的 `/v2` 与 opencode 2.x 不一致的地方。
 */

const fakeProc = new EventEmitter() as EventEmitter & {
  stdout: EventEmitter
  stderr: EventEmitter
  exitCode?: number | null
  signalCode?: NodeJS.Signals | null
  kill: (signal?: NodeJS.Signals | number) => void
}
fakeProc.stdout = new EventEmitter()
fakeProc.stderr = new EventEmitter()
fakeProc.kill = vi.fn((signal?: NodeJS.Signals | number) => {
  // 被杀掉的子进程真的会退出：close() 等的就是这个事件。
  fakeProc.exitCode = typeof signal === 'number' ? signal : 143
  fakeProc.emit('exit', fakeProc.exitCode, null)
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(() => fakeProc) }
})

const {
  OpenCodeV2Adapter,
  opencodeV2CliNotFoundMessage,
  parseQualifiedModel,
  platformPackageNames,
  resolveOpenCodeV2Cli,
  resolveOpenCodeV2CliWithSource,
} = await import('../agent-sdk/opencode-v2-adapter.js')

const BASE = 'http://127.0.0.1:9999'

type FetchCall = { url: string; method: string; body?: unknown }

/** 可手动推事件的 SSE 流。 */
function makeEventStream() {
  const encoder = new TextEncoder()
  const pushed: Record<string, unknown>[] = []
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
      c.enqueue(encoder.encode(': heartbeat\n\n'))
    },
  })
  return {
    stream,
    pushed,
    push(event: Record<string, unknown>) {
      pushed.push(event)
      controller?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
    },
  }
}

/** 记录所有请求，并按 pathname 返回预设响应。 */
function installFetch(
  routes: Record<string, unknown>,
  events: ReturnType<typeof makeEventStream>,
): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method, body })
    if (url.endsWith('/api/event')) {
      return new Response(events.stream, {
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const key = Object.keys(routes).find((route) => url.includes(route))
    if (!key) {
      return new Response(JSON.stringify({ _tag: 'NotFound' }), { status: 404 })
    }
    return new Response(JSON.stringify(routes[key]), {
      headers: { 'content-type': 'application/json' },
    })
  })
  return calls
}

/** 等适配器真正订阅上事件流（顺序在 prompt POST 之前完成）。 */
async function waitForPromptLanding(calls: FetchCall[]): Promise<void> {
  await vi.waitFor(() => {
    expect(calls.some((c) => c.url.includes('/prompt'))).toBe(true)
  })
}

/** 在临时目录里放一个（假的）可执行文件，返回目录与文件路径。 */
function makeCliDir(fileName: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'yorz-opencode-cli-'))
  const file = join(dir, fileName)
  writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 })
  return { dir, file }
}

describe('OpenCodeV2Adapter', () => {
  beforeEach(() => {
    fakeProc.stdout.removeAllListeners()
    fakeProc.stderr.removeAllListeners()
    fakeProc.removeAllListeners()
    fakeProc.exitCode = null
    fakeProc.signalCode = null
    // 启动器等 stdout 上的 `server listening on <url>`。
    setTimeout(() => {
      fakeProc.stdout.emit('data', Buffer.from(`server listening on ${BASE}\n`))
    }, 0)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('splits provider/model ids without truncating model slashes', () => {
    expect(parseQualifiedModel('openrouter/anthropic/claude')).toEqual({
      providerID: 'openrouter',
      modelID: 'anthropic/claude',
    })
    expect(parseQualifiedModel('invalid')).toBeUndefined()
    expect(parseQualifiedModel(undefined)).toBeUndefined()
  })

  it('creates a session with title, model and location', async () => {
    const calls = installFetch({ '/api/session': { data: { id: 'ses_1' } } }, makeEventStream())
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    await adapter.createSession({
      title: '标题',
      model: 'openai/gpt-test',
      reasoningEffort: 'high',
    })

    const call = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/session'))
    expect(call?.body).toEqual({
      title: '标题',
      model: { id: 'gpt-test', providerID: 'openai', variant: 'high' },
      location: { directory: '/repo' },
    })
    await adapter.dispose()
  })

  it('boots only one server when concurrent requests race on the same adapter', async () => {
    // 回归：`ensure()` 曾在探测 CLI 的 await 之前没有给 `this.booting` 赋值，
    // 并发请求各自开一个服务端，而 dispose 只关得掉最后一个 —— 其余的变成
    // 没人管的孤儿进程（停服后仍残留 opencode）。
    const cliDir = makeCliDir('opencode')
    process.env.OPENCODE_V2_CLI = cliDir.file
    try {
      installFetch(
        {
          '/api/session': { data: { id: 'ses_1' } },
          '/api/model': { data: [{ id: 'm1', providerID: 'p', name: 'M1' }] },
        },
        makeEventStream(),
      )
      const adapter = new OpenCodeV2Adapter('/repo')
      await Promise.all([adapter.createSession(), adapter.createSession(), adapter.listModels()])
      expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1)
      await adapter.dispose()
      expect(fakeProc.kill).toHaveBeenCalled()
    } finally {
      delete process.env.OPENCODE_V2_CLI
      rmSync(cliDir.dir, { recursive: true, force: true })
    }
  })

  it('posts a FLAT prompt body, streams text deltas, and ends only on execution', async () => {
    const events = makeEventStream()
    const calls = installFetch({ '/api/session/ses_1/prompt': { data: { id: 'msg_1' } } }, events)
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const session = await adapter.resumeSession('ses_1')

    const collected: string[] = []
    let completed = false
    const turn = (async () => {
      for await (const event of session.send('hello')) {
        collected.push(event.type === 'text' ? `text:${event.delta}` : event.type)
        if (event.type === 'turn-completed') {
          completed = true
          collected.push(`usage:${JSON.stringify(event.metrics?.usage)}`)
        }
      }
    })()

    // 等 prompt 落到服务端。
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url.includes('/prompt'))).toBe(true)
    })
    // v2 的 body 是 `{ text }`；写成 `{ prompt: { text } }` 服务端会 400。
    expect(calls.find((c) => c.url.includes('/prompt'))?.body).toEqual({ text: 'hello' })

    events.push({
      id: 'evt_1',
      type: 'session.text.delta',
      data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, delta: 'PONG' },
    })
    // 一个 step 结束不等于一轮结束：带工具的 turn 会接着跑下一个 step。
    events.push({
      id: 'evt_2',
      type: 'session.step.ended',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_2',
        finish: 'stop',
        tokens: { input: 10, output: 2, cache: { read: 5, write: 0 } },
      },
    })
    await vi.waitFor(() => expect(collected).toContain('text:PONG'))
    expect(completed).toBe(false)

    events.push({ id: 'evt_3', type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })

    await turn
    expect(collected[0]).toBe('text:PONG')
    expect(collected).toContain('turn-completed')
    expect(collected.join(' ')).toContain('"inputTokens":10')
    await adapter.dispose()
  })

  it('keeps the turn open across steps and sums per-step usage', async () => {
    const events = makeEventStream()
    const calls = installFetch({ '/api/session/ses_1/prompt': { data: { id: 'msg_1' } } }, events)
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const session = await adapter.resumeSession('ses_1')

    const seen: string[] = []
    let metrics: { usage?: Record<string, unknown> } | undefined
    const turn = (async () => {
      for await (const event of session.send('run two tools')) {
        seen.push(event.type)
        if (event.type === 'turn-completed') metrics = event.metrics as typeof metrics
      }
    })()

    await waitForPromptLanding(calls)
    events.push({
      id: 'e1',
      type: 'session.step.ended',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_2',
        finish: 'tool-calls',
        tokens: { input: 100, output: 10, cache: { read: 40, write: 0 } },
      },
    })
    events.push({
      id: 'e2',
      type: 'session.step.ended',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_3',
        finish: 'stop',
        tokens: { input: 50, output: 5, reasoning: 3, cache: { read: 20, write: 1 } },
      },
    })
    // 会话累计用量不应被当成本轮用量。
    events.push({
      id: 'e3',
      type: 'session.usage.updated',
      data: { sessionID: 'ses_1', tokens: { input: 9999, output: 9999 } },
    })
    await waitForPromptLanding(calls)
    expect(seen).not.toContain('turn-completed')

    events.push({ id: 'e4', type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })

    await turn
    expect(metrics?.usage).toMatchObject({ inputTokens: 150, outputTokens: 15 })
  })

  it('backfills text from text.ended without duplicating streamed deltas', async () => {
    const events = makeEventStream()
    const calls = installFetch({ '/api/session/ses_1/prompt': { data: { id: 'msg_1' } } }, events)
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const session = await adapter.resumeSession('ses_1')

    const deltas: string[] = []
    const turn = (async () => {
      for await (const event of session.send('hi')) {
        if (event.type === 'text') deltas.push(event.delta)
      }
    })()

    await waitForPromptLanding(calls)
    // 前半段被流式推过：text.ended 只该补后半段。
    events.push({
      id: 'e1',
      type: 'session.text.delta',
      data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, delta: 'HEL' },
    })
    events.push({
      id: 'e2',
      type: 'session.text.ended',
      data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, text: 'HELLO' },
    })
    // 完全没有 delta 的回复（provider 不流式）：整段正文由 text.ended 补出。
    events.push({
      id: 'e3',
      type: 'session.text.ended',
      data: { sessionID: 'ses_1', assistantMessageID: 'msg_3', ordinal: 0, text: 'SECOND' },
    })
    events.push({ id: 'e4', type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })

    await turn
    expect(deltas.join('')).toBe('HELLOSECOND')
  })

  it('reports tool name, input and result from the v2 tool event chain', async () => {
    const events = makeEventStream()
    const calls = installFetch({ '/api/session/ses_1/prompt': { data: { id: 'msg_1' } } }, events)
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const session = await adapter.resumeSession('ses_1')

    const seen: Array<Record<string, unknown>> = []
    const turn = (async () => {
      for await (const event of session.send('ls')) {
        if (event.type === 'tool-use' || event.type === 'tool-result') seen.push(event)
      }
    })()

    await waitForPromptLanding(calls)
    // 真实顺序：input.started（有 name）→ input.ended（无 name）→ called（有 input）→ success（content 里才有正文）
    events.push({
      id: 'e1',
      type: 'session.tool.input.started',
      data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', id: 'call_1', name: 'bash' },
    })
    events.push({
      id: 'e2',
      type: 'session.tool.input.ended',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_2',
        id: 'call_1',
        text: '{"command":"ls"}',
      },
    })
    events.push({
      id: 'e3',
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_2',
        id: 'call_1',
        input: { command: 'ls' },
      },
    })
    events.push({
      id: 'e4',
      type: 'session.tool.success',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_2',
        id: 'call_1',
        content: [{ type: 'text', text: 'a.txt\nb.txt' }],
      },
    })
    events.push({ id: 'e5', type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })

    await turn
    expect(seen).toEqual([
      { type: 'tool-use', name: 'bash', input: { command: 'ls' } },
      { type: 'tool-result', text: 'a.txt\nb.txt' },
    ])
  })

  it('surfaces execution.failed error.message as a string', async () => {
    const events = makeEventStream()
    const calls = installFetch({ '/api/session/ses_1/prompt': { data: { id: 'msg_1' } } }, events)
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const session = await adapter.resumeSession('ses_1')

    const errors: string[] = []
    const turn = (async () => {
      for await (const event of session.send('boom')) {
        if (event.type === 'error') errors.push(event.message)
      }
    })()

    await waitForPromptLanding(calls)
    events.push({
      id: 'e1',
      type: 'session.step.failed',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_2',
        error: { type: 'ProviderError', message: 'rate limited' },
      },
    })
    events.push({
      id: 'e2',
      type: 'session.execution.failed',
      data: { sessionID: 'ses_1', error: { type: 'ProviderError', message: 'rate limited' } },
    })

    await turn
    expect(errors).toEqual(['rate limited'])
  })

  it('maps /api/model into the model catalog', async () => {
    installFetch(
      {
        '/api/model': {
          data: [
            {
              id: 'gpt-test',
              providerID: 'openai',
              name: 'GPT Test',
              variants: [{ id: 'low' }, { id: 'high' }],
              enabled: true,
              status: 'active',
            },
            { id: 'old', providerID: 'openai', name: 'Old', enabled: false },
            { id: 'gone', providerID: 'openai', name: 'Gone', status: 'deprecated' },
          ],
        },
      },
      makeEventStream(),
    )
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const catalog = await adapter.listModels()
    expect(catalog.models).toEqual([
      {
        id: 'openai/gpt-test',
        displayName: 'openai · GPT Test',
        reasoningEfforts: [
          { id: 'low', displayName: 'low' },
          { id: 'high', displayName: 'high' },
        ],
      },
    ])
    await adapter.dispose()
  })

  it('normalizes v2 messages into role/parts, oldest first', async () => {
    installFetch(
      {
        '/api/session/ses_1/message': {
          // 真实 2.x 服务端返回 newest-first：idle 在最前，用户提问在最后。
          data: [
            { id: 'm3', type: 'idle', outcome: 'succeeded' },
            {
              id: 'm2',
              type: 'assistant',
              time: { created: 20 },
              content: [
                { type: 'text', text: '答案' },
                {
                  type: 'tool',
                  id: 't1',
                  name: 'write',
                  state: { status: 'completed', input: { path: 'a' } },
                },
              ],
            },
            { id: 'm1', type: 'user', text: '问题', time: { created: 10 } },
          ],
        },
      },
      makeEventStream(),
    )
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const messages = await adapter.getMessages('ses_1')
    expect(messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: '问题' }], ts: 10 },
      {
        role: 'assistant',
        parts: [
          { type: 'text', text: '答案' },
          { type: 'tool-use', name: 'write', input: { path: 'a' } },
        ],
        ts: 20,
      },
    ])
    await adapter.dispose()
  })

  it('trusts an explicitly configured CLI without probing it', async () => {
    const probe = vi.fn(async () => 'v2' as const)
    // 用一个确实存在的路径（node 自身），验证「显式指定」这条分支不依赖存在性之外的逻辑。
    const resolved = await resolveOpenCodeV2Cli(
      { OPENCODE_V2_CLI: process.execPath },
      'linux',
      probe,
    )
    expect(resolved).toBe(process.execPath)
    // 显式指定时不做版本探测。
    expect(probe).not.toHaveBeenCalled()
  })

  it('skips an unusable packaged launcher and picks `opencode2` from PATH', async () => {
    const { dir, file } = makeCliDir('opencode2')
    try {
      // 可选依赖的 launcher 在 postinstall 被跳过时只剩占位脚本，探测结果是 broken。
      const probe = vi.fn(async (candidate: string) =>
        candidate === file ? ('v2' as const) : ('broken' as const),
      )
      await expect(resolveOpenCodeV2Cli({ PATH: dir }, 'linux', probe)).resolves.toBe(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('also accepts a plain `opencode` on PATH when it probes as v2', async () => {
    const { dir, file } = makeCliDir('opencode')
    try {
      const probe = vi.fn(async (candidate: string) =>
        candidate === file ? ('v2' as const) : ('broken' as const),
      )
      await expect(resolveOpenCodeV2Cli({ PATH: dir }, 'linux', probe)).resolves.toBe(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns undefined instead of a spawn-ENOEXEC candidate when all are unusable', async () => {
    const { dir } = makeCliDir('opencode2')
    try {
      const probe = vi.fn(async () => 'broken' as const)
      await expect(resolveOpenCodeV2Cli({ PATH: dir }, 'linux', probe)).resolves.toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports which candidate level the resolved CLI came from', async () => {
    const { dir, file } = makeCliDir('opencode2')
    try {
      const probe = vi.fn(async (candidate: string) =>
        candidate === file ? ('v2' as const) : ('broken' as const),
      )
      const resolved = await resolveOpenCodeV2CliWithSource({ PATH: dir }, 'linux', probe)
      expect(resolved?.file).toBe(file)
      // 来源分级要能告诉用户「你这份 opencode v2 是从哪来的」。
      expect(resolved?.source).toBe('path')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('marks an explicitly configured CLI as coming from the environment', async () => {
    const probe = vi.fn(async () => 'v2' as const)
    const resolved = await resolveOpenCodeV2CliWithSource(
      { OPENCODE_V2_CLI: process.execPath },
      'linux',
      probe,
    )
    expect(resolved?.source).toBe('env')
  })

  it('tells the user how to install the runtime that is no longer bundled', () => {
    const message = opencodeV2CliNotFoundMessage(false)
    // 运行时不再随包安装，报错必须给出可执行的补救命令。
    expect(message).toContain('@opencode/cli@~2.4.2')
    expect(message).toContain('OPENCODE_V2_CLI')
    // 检测到打包的 CLI 但不可执行时，额外给出 postinstall 的排查提示。
    expect(opencodeV2CliNotFoundMessage(true)).toContain('approve-builds')
  })

  it('lists the platform packages that carry the real binary', () => {
    const deps = {
      '@opencode/cli-linux-x64': '2.4.2',
      '@opencode/cli-linux-x64-baseline': '2.4.2',
      '@opencode/cli-linux-x64-musl': '2.4.2',
      '@opencode/cli-darwin-x64': '2.4.2',
      '@opencode/cli-windows-arm64': '2.4.2',
      '@opencode/cli-windows-x64': '2.4.2',
    }
    // 本平台优先，变体（baseline / musl）跟着，探测再挑能跑的那个。
    expect(platformPackageNames(deps, 'linux', 'x64')).toEqual([
      '@opencode/cli-linux-x64',
      '@opencode/cli-linux-x64-baseline',
      '@opencode/cli-linux-x64-musl',
    ])
    expect(platformPackageNames(deps, 'darwin', 'x64')).toEqual(['@opencode/cli-darwin-x64'])
    // Windows on ARM64：x64 变体可以模拟运行。
    expect(platformPackageNames(deps, 'win32', 'arm64')).toEqual([
      '@opencode/cli-windows-x64',
      '@opencode/cli-windows-arm64',
    ])
    // 没有对应平台的包时不返回任何候选。
    expect(platformPackageNames(deps, 'linux', 'arm64')).toEqual([])
  })

  it('polls /api/model until a cold server finishes loading providers', async () => {
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      const data = calls === 1 ? [] : [{ id: 'm1', providerID: 'p', name: 'M1' }]
      return new Response(JSON.stringify({ data }), {
        headers: { 'content-type': 'application/json' },
      })
    })
    const adapter = new OpenCodeV2Adapter('/repo', {
      cli: '/fake/opencode',
      modelCatalogWarmupMs: 2_000,
      modelCatalogRetryMs: 5,
      modelCatalogSettleMs: 10,
    })
    const catalog = await adapter.listModels()
    // 目录要先稳定（连续一段时间不变）才返回，所以至少轮询过两次。
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(catalog.models.map((m) => m.id)).toEqual(['p/m1'])
    await adapter.dispose()
  })

  it('waits for providers that finish loading after the first non-empty catalog', async () => {
    // 实测：先只有 `opencode` provider，约 1.6 秒后才出现 `opencode-go`。
    // 这里缩小时间：0~50ms 空、50~120ms 只有 free、120ms 起补齐；稳定窗口 300ms 大于分批间隔。
    const started = Date.now()
    vi.stubGlobal('fetch', async () => {
      const elapsed = Date.now() - started
      const data =
        elapsed < 50
          ? []
          : elapsed < 120
            ? [{ id: 'free-1', providerID: 'opencode', name: 'Free' }]
            : [
                { id: 'free-1', providerID: 'opencode', name: 'Free' },
                { id: 'claude', providerID: 'opencode-go', name: 'Claude' },
              ]
      return new Response(JSON.stringify({ data }), {
        headers: { 'content-type': 'application/json' },
      })
    })
    const adapter = new OpenCodeV2Adapter('/repo', {
      cli: '/fake/opencode',
      modelCatalogWarmupMs: 5_000,
      modelCatalogRetryMs: 5,
      modelCatalogSettleMs: 300,
    })
    const catalog = await adapter.listModels()
    expect(catalog.models.map((m) => m.id)).toEqual(['opencode/free-1', 'opencode-go/claude'])
    await adapter.dispose()
  })

  it('lists sessions with v2 field names', async () => {
    installFetch(
      {
        '/api/session?': {
          data: [
            {
              id: 'ses_1',
              title: '标题',
              time: { created: 1, updated: 2 },
              location: { directory: '/repo' },
            },
          ],
        },
      },
      makeEventStream(),
    )
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const sessions = await adapter.listSessions()
    expect(sessions).toEqual([
      { id: 'ses_1', title: '标题', kind: 'opencode-v2', createdAt: 1, updatedAt: 2 },
    ])
    await adapter.dispose()
  })

  // -------------------------------------------------------------------------
  // 历史消息翻页（`GET /api/session/{id}/message` 缺省只回一页 50 条）
  // -------------------------------------------------------------------------

  it('walks the whole message timeline through the cursor', async () => {
    const events = makeEventStream()
    const calls: FetchCall[] = []
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      if (url.endsWith('/api/event')) {
        return new Response(events.stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      const cursor = new URL(url).searchParams.get('cursor')
      if (!cursor) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'm1', type: 'user', text: '问题', time: { created: 10 } },
              {
                id: 'm2',
                type: 'assistant',
                time: { created: 20 },
                content: [{ type: 'text', text: '答案' }],
              },
            ],
            cursor: { next: 'CURSOR2' },
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'm3',
              type: 'assistant',
              time: { created: 30 },
              content: [{ type: 'text', text: '更晚的答案' }],
            },
          ],
          cursor: {},
        }),
        { headers: { 'content-type': 'application/json' } },
      )
    })
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const messages = await adapter.getMessages('ses_1')
    expect(messages.map((m) => (m.parts[0] as { text: string }).text)).toEqual([
      '问题',
      '答案',
      '更晚的答案',
    ])

    const messageCalls = calls.filter((c) => c.url.includes('/api/session/ses_1/message'))
    expect(messageCalls).toHaveLength(2)
    // 首屏要最旧在前，且单页取满（服务端硬上限 200）。
    expect(messageCalls[0]!.url).toContain('order=asc')
    expect(messageCalls[0]!.url).toContain('limit=200')
    // 续页只带 cursor：协议明确 cursor 不能与 order 组合。
    expect(messageCalls[1]!.url).toContain('cursor=CURSOR2')
    expect(messageCalls[1]!.url).not.toContain('order=')
    await adapter.dispose()
  })

  it('keeps the pages already fetched when a later page fails', async () => {
    const events = makeEventStream()
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/event')) {
        return new Response(events.stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (new URL(url).searchParams.get('cursor')) {
        return new Response('{"_tag":"InvalidCursorError"}', { status: 400 })
      }
      return new Response(
        JSON.stringify({
          data: [{ id: 'm1', type: 'user', text: '问题', time: { created: 10 } }],
          cursor: { next: 'BROKEN' },
        }),
        { headers: { 'content-type': 'application/json' } },
      )
    })
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    // 半截历史远好过整个读取失败。
    const messages = await adapter.getMessages('ses_1')
    expect(messages).toEqual([{ role: 'user', parts: [{ type: 'text', text: '问题' }], ts: 10 }])
    await adapter.dispose()
  })

  // -------------------------------------------------------------------------
  // 交互式提问 / 权限请求：结算掉它们，本轮才不会永不终止
  // -------------------------------------------------------------------------

  it('cancels a pending question form so the turn can finish', async () => {
    const events = makeEventStream()
    const calls = installFetch(
      {
        // 具体的 form 路由必须排在列表路由前面：假 fetch 按插入顺序命中。
        '/api/session/ses_1/form/frm_1': {},
        '/api/session/ses_1/form': { data: [] },
        '/api/session/ses_1/permission': { data: [] },
        '/api/session/ses_1/prompt': { data: { id: 'msg_1' } },
      },
      events,
    )
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const session = await adapter.resumeSession('ses_1')

    const seen: string[] = []
    const turn = (async () => {
      for await (const event of session.send('ask me')) seen.push(event.type)
    })()

    await waitForPromptLanding(calls)
    // `form.created` 的会话号嵌在 data.form 里 —— 事件必须能送达订阅者。
    events.push({
      id: 'e1',
      type: 'form.created',
      data: {
        form: {
          id: 'frm_1',
          sessionID: 'ses_1',
          title: 'Questions',
          metadata: { kind: 'question' },
          fields: [{ key: 'q0', type: 'string' }],
        },
      },
    })

    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('/form/frm_1'))).toBe(true)
    })
    const cancel = calls.find((c) => c.method === 'DELETE' && c.url.includes('/form/frm_1'))!
    // 取消要带上给模型的反馈，否则它会原地打转。
    const feedback = new URL(cancel.url).searchParams.get('message')
    expect(feedback).toContain('Continue without an answer')

    events.push({ id: 'e2', type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await turn
    expect(seen).toContain('turn-completed')
    await adapter.dispose()
  })

  it('replies to a pending permission request instead of leaving it hanging', async () => {
    const events = makeEventStream()
    const calls = installFetch(
      {
        '/api/session/ses_1/permission/per_1/reply': {},
        '/api/session/ses_1/permission': { data: [] },
        '/api/session/ses_1/form': { data: [] },
        '/api/session/ses_1/prompt': { data: { id: 'msg_1' } },
      },
      events,
    )
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const session = await adapter.resumeSession('ses_1')

    const turn = (async () => {
      for await (const _event of session.send('ask me')) {
        // 等终态
      }
    })()

    await waitForPromptLanding(calls)
    events.push({
      id: 'e1',
      type: 'permission.asked',
      data: { id: 'per_1', sessionID: 'ses_1', action: 'question', resources: ['*'] },
    })

    await vi.waitFor(() => {
      expect(
        calls.some((c) => c.method === 'POST' && c.url.includes('/permission/per_1/reply')),
      ).toBe(true)
    })
    const reply = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/permission/per_1/reply'),
    )!
    expect(reply.body).toEqual({ decision: 'once' })

    events.push({ id: 'e2', type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await turn
    await adapter.dispose()
  })

  it('settles pending requests the post-prompt sweep discovers', async () => {
    const events = makeEventStream()
    const calls: FetchCall[] = []
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      if (url.endsWith('/api/event')) {
        return new Response(events.stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/api/session/ses_1/form/frm_2')) {
        return new Response('', { status: 204 })
      }
      if (url.includes('/api/session/ses_1/form')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'frm_2',
                sessionID: 'ses_1',
                title: 'Questions',
                metadata: { kind: 'question' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/session/ses_1/permission')) {
        return new Response(JSON.stringify({ data: [] }), {
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/session/ses_1/prompt')) {
        return new Response(JSON.stringify({ data: { id: 'msg_1' } }), {
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ _tag: 'NotFound' }), { status: 404 })
    })
    const adapter = new OpenCodeV2Adapter('/repo', { cli: '/fake/opencode' })
    const session = await adapter.resumeSession('ses_1')

    const turn = (async () => {
      for await (const _event of session.send('ask me')) {
        // 等终态
      }
    })()

    await waitForPromptLanding(calls)
    // 事件流没送来，但服务端已经有待答的 form：补偿扫描必须把它结算掉。
    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('/form/frm_2'))).toBe(true)
    })

    events.push({ id: 'e1', type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await turn
    await adapter.dispose()
  })

  it('keeps sweeping pending requests while the turn is in flight', async () => {
    const events = makeEventStream()
    const calls: FetchCall[] = []
    let formLists = 0
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      if (url.endsWith('/api/event')) {
        return new Response(events.stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/api/session/ses_1/form/frm_9')) {
        return new Response('', { status: 204 })
      }
      if (url.includes('/api/session/ses_1/form')) {
        formLists += 1
        // 首扫（prompt 提交后的补偿扫描）没有待答项；周期扫描才看得到它。
        const data =
          formLists === 1
            ? []
            : [
                {
                  id: 'frm_9',
                  sessionID: 'ses_1',
                  title: 'Questions',
                  metadata: { kind: 'question' },
                },
              ]
        return new Response(JSON.stringify({ data }), {
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/session/ses_1/permission')) {
        return new Response(JSON.stringify({ data: [] }), {
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/session/ses_1/prompt')) {
        return new Response(JSON.stringify({ data: { id: 'msg_1' } }), {
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ _tag: 'NotFound' }), { status: 404 })
    })
    const adapter = new OpenCodeV2Adapter('/repo', {
      cli: '/fake/opencode',
      pendingSweepIntervalMs: 10,
    })
    const session = await adapter.resumeSession('ses_1')

    const turn = (async () => {
      for await (const _event of session.send('ask me')) {
        // 等终态
      }
    })()

    await waitForPromptLanding(calls)
    // 事件流是易失的：周期扫描是「永不终止」的最终保险。
    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('/form/frm_9'))).toBe(true)
    })

    events.push({ id: 'e1', type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await turn
    await adapter.dispose()
  })

  it('interrupts the session when settling a pending request keeps failing', async () => {
    const events = makeEventStream()
    const calls: FetchCall[] = []
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      if (url.endsWith('/api/event')) {
        return new Response(events.stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/api/session/ses_1/interrupt')) {
        return new Response('', { status: 204 })
      }
      if (url.includes('/api/session/ses_1/form/frm_x')) {
        return new Response('{"error":"boom"}', { status: 500 })
      }
      if (url.includes('/api/session/ses_1/form')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'frm_x',
                sessionID: 'ses_1',
                title: 'Questions',
                metadata: { kind: 'question' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/session/ses_1/permission')) {
        return new Response(JSON.stringify({ data: [] }), {
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/session/ses_1/prompt')) {
        return new Response(JSON.stringify({ data: { id: 'msg_1' } }), {
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ _tag: 'NotFound' }), { status: 404 })
    })
    const adapter = new OpenCodeV2Adapter('/repo', {
      cli: '/fake/opencode',
      pendingSweepIntervalMs: 10,
      pendingSettleMaxFailures: 2,
    })
    const session = await adapter.resumeSession('ses_1')

    const turn = (async () => {
      for await (const _event of session.send('ask me')) {
        // 等终态
      }
    })()

    await waitForPromptLanding(calls)
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url.includes('/api/session/ses_1/interrupt'))).toBe(true)
    })

    // 服务端收到中断后回一个终态事件。
    events.push({ id: 'e1', type: 'session.execution.interrupted', data: { sessionID: 'ses_1' } })
    await turn
    await adapter.dispose()
  })

  it('ends the turn locally when neither settling nor interrupting reaches the server', async () => {
    const events = makeEventStream()
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/event')) {
        return new Response(events.stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/api/session/ses_1/prompt')) {
        return new Response(JSON.stringify({ data: { id: 'msg_1' } }), {
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/session/ses_1/form/frm_x')) {
        // 结算失败。
        return new Response('{"error":"down"}', { status: 500 })
      }
      if (url.includes('/api/session/ses_1/form')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'frm_x',
                sessionID: 'ses_1',
                title: 'Questions',
                metadata: { kind: 'question' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      }
      // 结算与中断都失败 = 服务端不可达。
      return new Response('{"error":"down"}', { status: 500 })
    })
    const adapter = new OpenCodeV2Adapter('/repo', {
      cli: '/fake/opencode',
      pendingSweepIntervalMs: 10,
      pendingSettleMaxFailures: 1,
    })
    const session = await adapter.resumeSession('ses_1')

    const errors: string[] = []
    const turn = (async () => {
      for await (const event of session.send('ask me')) {
        if (event.type === 'error') errors.push(event.message)
      }
    })()

    // 服务端一个终态事件都不会来：本轮也必须自己收尾，不能永远挂着。
    await turn
    expect(errors).toHaveLength(1)
    await adapter.dispose()
  })
})
