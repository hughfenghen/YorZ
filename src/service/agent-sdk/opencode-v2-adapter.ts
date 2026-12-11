import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { spawnWithoutWindow } from '../process.js'
import { getLogger } from '../logger.js'
import { normalizeUsage } from '../telemetry/index.js'
import { probeOpencodeGeneration, type OpencodeGeneration } from './opencode-binary.js'
import { opencodeV2InstallCommand } from './opencode-v2-install.js'
import type {
  AgentDescriptor,
  AgentEvent,
  AgentModelCatalog,
  AgentModelOption,
  AgentRuntimeConfig,
  AgentSdkAdapter,
  AgentSession,
  Capabilities,
  MessagePart,
  NormalizedMessage,
  SendOptions,
  SessionInfo,
} from './types.js'

/**
 * 「找不到 CLI」的报错文案。
 *
 * opencode v2 的运行时不再随 YorZ 一起安装（平台二进制 263 MB 起），
 * 所以这条报错必须说清「去哪儿装」——只说「未找到」等于把用户丢在半路。
 *
 * @param hasPackagedCli 是否检测到 `@opencode/cli`（但 launcher 不可执行）。
 */
export function opencodeV2CliNotFoundMessage(hasPackagedCli: boolean): string {
  const parts = [
    '未找到可用的 opencode v2 可执行文件。opencode v2 运行时不再随 YorZ 一起安装，' +
      '请安装 OpenCode 桌面版，或设置环境变量 OPENCODE_V2_CLI 指向 v2 的 opencode 可执行文件，' +
      `或在终端执行：${opencodeV2InstallCommand()}`,
  ]
  if (hasPackagedCli) {
    parts.push(
      '（已检测到 `@opencode/cli`，但它的 `bin/opencode.exe` 无法执行——通常是包管理器' +
        '跳过了该包的 postinstall 脚本；可执行 `pnpm approve-builds` 后重装，' +
        '或让 OPENCODE_V2_CLI 指向系统里的 opencode v2。）',
    )
  }
  return parts.join('')
}

/**
 * opencode v2 适配器。
 *
 * ## 为什么没有用 `@opencode-ai/sdk/v2`
 *
 * 官方 SDK 确实提供了 `/v2` 子路径，但它描述的是 opencode **1.19.x** 线的实验性
 * `/api/*` 接口，而不是 opencode 2.x 服务端的接口。实测（opencode 2.3.0）四处
 * 全部对不上：
 *
 * | 场景 | SDK `@opencode-ai/sdk/v2` | opencode 2.x 实测 |
 * | --- | --- | --- |
 * | 提交 prompt 的 body | `{ prompt: { text } }` | `{ text }`（嵌套写法直接 400） |
 * | 事件流端点 | `GET /api/session/{id}/event` | 404；真实端点是全局 `GET /api/event` |
 * | 事件名 | `session.next.text.ended` 等 | `session.text.delta` / `session.step.ended` 等 |
 * | 消息结构 | `{ info, parts[] }` | `{ type:'user', text }` / `{ type:'assistant', content[] }` |
 *
 * SDK 的启动器同样不兼容：它只认 `opencode server listening` 这一行输出，而 2.x
 * CLI 打印的是 `server listening on <url>`，并且默认开启鉴权（Basic
 * `opencode:<password>`），SDK 客户端没有任何传入密码的入口。因此这里按 2.x 的
 * 真实协议手写一层薄客户端，不引入 `@opencode-ai/sdk`。
 *
 * 协议参考见 opencode 官方发布的 `@opencode/protocol`（2.3.0），那是一份基于
 * Effect Schema 的服务端协议定义；本文件只取其中 HTTP 层的形状，不引入 Effect
 * 运行时。
 */

/**
 * 适配器侧日志。只记元信息（会话号 / 请求 id / 状态），不记 Agent 的输出正文 ——
 * 用户会把日志整段贴进 issue。
 */
const log = () => getLogger().child('agent-sdk')

// ---------------------------------------------------------------------------
// 线上数据结构（只声明用到的字段，其余一律忽略）
// ---------------------------------------------------------------------------

interface V2Tokens {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

interface V2ModelInfo {
  id: string
  providerID: string
  name?: string
  variants?: Array<{ id: string }>
  enabled?: boolean
  status?: string
}

interface V2SessionInfo {
  id: string
  title?: string
  cost?: number
  tokens?: V2Tokens
  time?: { created?: number; updated?: number }
  location?: { directory?: string }
}

interface V2ContentPart {
  type: string
  text?: string
  id?: string
  name?: string
  state?: {
    status?: string
    input?: unknown
    content?: Array<{ type: string; text?: string }>
    error?: { type?: string; message?: string }
  }
}

interface V2Message {
  id: string
  type: string
  time?: { created?: number }
  /** user 消息把正文平铺在 `text` 上。 */
  text?: string
  agent?: string
  model?: { id?: string; providerID?: string }
  content?: V2ContentPart[]
  finish?: string
  cost?: number
  tokens?: V2Tokens
}

interface V2Event {
  id?: string
  type: string
  data?: Record<string, unknown>
}

/**
 * 一张待答的 form。
 *
 * opencode 2.x 里 Agent 的 `question` 工具不再直接弹窗，而是建一张 form 等人回答；
 * `metadata.kind === "question"` 表示它来自 `question` 工具（另有两类与 Agent
 * 无关的 form：websearch provider 选择器、MCP elicitation）。
 */
interface V2FormInfo {
  id: string
  sessionID?: string
  title?: string
  metadata?: Record<string, unknown>
  fields?: unknown[]
}

/** 一条待批的权限请求。 */
interface V2PermissionRequest {
  id: string
  sessionID?: string
  action?: string
  resources?: string[]
  metadata?: Record<string, unknown>
}

/** 一条事件的负载，按 opencode 2.x 的实际字段名索引。 */
type EventData = Record<string, unknown>

// ---------------------------------------------------------------------------
// CLI 定位
// ---------------------------------------------------------------------------

/** 桌面包内置 CLI 的安装目录（每个版本一个子目录）。 */
function desktopCliDir(): string {
  return join(homedir(), 'Library', 'Application Support', 'ai.opencode.desktop', 'cli')
}

/**
 * 桌面版（v2）自带的 CLI。它按版本号分目录存放，取版本号最大的一个。
 */
function findDesktopCli(): string | undefined {
  const root = desktopCliDir()
  if (!existsSync(root)) return undefined
  let best: { version: string; file: string } | undefined
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    for (const name of ['opencode-cli', 'opencode.exe', 'opencode']) {
      const file = join(dir, name)
      if (!existsSync(file)) continue
      // 版本号形如 `2.3.0-arm64`，按字符串倒序比较即可近似取最新。
      if (!best || entry.name > best.version) best = { version: entry.name, file }
      break
    }
  }
  return best?.file
}

/**
 * `@opencode/cli` 的 launcher。
 *
 * 它**不再随 YorZ 发布**（2026-12 起从 `optionalDependencies` 移到了 `devDependencies`）：
 * 只有仓库自身的开发环境里才有它。用户机器上要么是全局装的 `@opencode/cli`、
 * 要么是桌面版、要么是 PATH 上任意一个 v2 —— 所以这里只是候选链里的一级，
 * 解析不到不构成错误。
 */
function findPackagedCli(): string | undefined {
  try {
    const require = createRequire(import.meta.url)
    const pkg = require.resolve('@opencode/cli/package.json')
    const file = join(dirname(pkg), 'bin', 'opencode.exe')
    return existsSync(file) ? file : undefined
  } catch {
    return undefined
  }
}

/**
 * 平台包（`@opencode/cli-linux-x64` 等）里放的就是**真二进制**，而且它们
 * **没有任何安装脚本**。
 *
 * `@opencode/cli` 的 postinstall 只是把平台包里的二进制拷到 `bin/opencode.exe`
 * 这个便利做法——而 pnpm 10+ 与 npm 12+ **默认都不跑依赖的安装脚本**
 * （pnpm 要在消费者的 `pnpm-workspace.yaml` 里写 `allowBuilds`，npm 要
 * `npm install-scripts approve`），launcher 于是退化成一个 229 字节、没有
 * shebang 的占位脚本，`execve` 直接 ENOEXEC。
 *
 * 所以这里把平台包也当作候选：谁自己装了 `@opencode/cli` 都不需要手动 build。
 */
function findPackagedPlatformBinaries(): string[] {
  const out: string[] = []
  let pkgPath: string
  try {
    pkgPath = createRequire(import.meta.url).resolve('@opencode/cli/package.json')
  } catch {
    return out
  }
  let optionalDependencies: Record<string, unknown>
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      optionalDependencies?: Record<string, unknown>
    }
    optionalDependencies = pkg.optionalDependencies ?? {}
  } catch {
    return out
  }
  // 从 launcher 的**真实路径**出发解析平台包：pnpm 的虚拟 store 里平台包是
  // launcher 的兄弟节点（`.pnpm/@opencode+cli@x/node_modules/@opencode/cli-*`），
  // 只有走真实路径才能被 Node 的向上查找命中。
  const requireFrom = createRequire(realpathSync(pkgPath))
  for (const name of platformPackageNames(optionalDependencies)) {
    try {
      const pkg = requireFrom.resolve(`${name}/package.json`)
      const bin = join(
        dirname(pkg),
        'bin',
        process.platform === 'win32' ? 'opencode.exe' : 'opencode',
      )
      if (existsSync(bin)) out.push(bin)
    } catch {
      // 该平台变体没装（os/cpu 不匹配）——跳过。
    }
  }
  return out
}

/**
 * 平台包名（按「能用性」排序，交给 `--version` 探测最终筛选）。
 *
 * `@opencode/cli` 的 postinstall 会按 musl / baseline（没有 AVX2 的老 CPU）
 * 挑一个变体；这里把候选全列出来：在没有 AVX2 的机器上，新二进制会在启动时
 * SIGILL，探测不出来就被跳过，baseline 变体自然接管。
 */
export function platformPackageNames(
  optionalDependencies: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const tag = platform === 'win32' ? 'windows' : platform
  if (tag !== 'darwin' && tag !== 'linux' && tag !== 'windows') return []
  const base = `@opencode/cli-${tag}-${arch}`
  const names = [base, `${base}-baseline`, `${base}-musl`, `${base}-baseline-musl`]
  // Windows on ARM64：x64 变体可以通过模拟运行。
  if (platform === 'win32' && arch === 'arm64') names.unshift(base.replace(/-arm64$/, '-x64'))
  return names.filter((name) => name in optionalDependencies)
}

/**
 * opencode v2 可执行文件的来源分级（候选链的顺序）。
 *
 * - `env`：`OPENCODE_V2_CLI` 显式指定；
 * - `packaged`：随包安装的 `@opencode/cli` launcher；
 * - `packaged-platform`：平台包里的真二进制；
 * - `desktop`：OpenCode 桌面版内置的 CLI；
 * - `path`：PATH 上的 `opencode2` / `opencode`。
 */
export type OpencodeV2CliSource = 'env' | 'packaged' | 'packaged-platform' | 'desktop' | 'path'

/** 命中的候选及其来源。 */
export interface ResolvedOpencodeV2Cli {
  file: string
  source: OpencodeV2CliSource
}

/**
 * 依次尝试：显式环境变量 → 仓库/全局装上的 `@opencode/cli`（launcher / 平台包）→ 桌面版内置 →
 * PATH 上的 `opencode2` / `opencode`。
 *
 * `opencode2` 是 npm 包为 v2 准备的 bin 别名，与 v1 的 `opencode` 区分开，
 * 避免误起一个只提供 v1 接口的旧服务端；但很多发行版/用户直接把 v2 装成
 * `opencode`（系统包管理器、`@opencode/cli` 的全局 bin），所以 PATH 上同名的
 * `opencode` 也要作为候选，靠 `--version` 探测来分辨代际。
 *
 * 自动发现的候选都会用 `--version` 验一次身：
 * - 探测为 `v2` → 直接用；
 * - 探测为 `broken`（存在但 exec 失败，典型是 postinstall 被跳过留下的占位脚本）
 *   → 丢弃，绝不再 spawn 一次去换一句 `spawn ENOEXEC`；
 * - 其余（`v1` / `unknown`）留作兜底，让调用方拿到真实报错。
 *
 * 显式指定（环境变量）的不探测，用户既然点了名就照用。
 */
export async function resolveOpenCodeV2CliWithSource(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probe: (file: string) => Promise<OpencodeGeneration> = probeOpencodeGeneration,
): Promise<ResolvedOpencodeV2Cli | undefined> {
  const explicit = env.OPENCODE_V2_CLI?.trim()
  if (explicit && existsSync(explicit)) return { file: explicit, source: 'env' }
  const candidates: ResolvedOpencodeV2Cli[] = []
  const add = (file: string | undefined, source: OpencodeV2CliSource) => {
    if (file && !candidates.some((candidate) => candidate.file === file)) {
      candidates.push({ file, source })
    }
  }
  add(findPackagedCli(), 'packaged')
  // 平台包里的真二进制（launcher 的 postinstall 没跑时的唯一可靠来源）。
  for (const bin of findPackagedPlatformBinaries()) add(bin, 'packaged-platform')
  add(findDesktopCli(), 'desktop')
  // PATH 兜底：先找 v2 专属别名，再退回同名 `opencode`（两代共用这个名字）。
  const names = platform === 'win32' ? ['opencode2.exe', 'opencode.exe'] : ['opencode2', 'opencode']
  const dirs = (env.PATH ?? '').split(platform === 'win32' ? ';' : ':')
  for (const name of names) {
    for (const dir of dirs) {
      if (!dir) continue
      const file = join(dir, name)
      if (existsSync(file)) add(file, 'path')
    }
  }
  if (candidates.length === 0) return undefined
  let fallback: ResolvedOpencodeV2Cli | undefined
  for (const candidate of candidates) {
    const generation = await probe(candidate.file)
    if (generation === 'v2') return candidate
    // 跑不起来的候选（占位脚本、无执行权限）直接跳过，别让它污染兜底。
    if (generation === 'broken') continue
    fallback ??= candidate
  }
  // 一个都验不过：仍然返回第一个能跑起来的候选，让调用方的报错信息包含真实原因；
  // 全部不可执行时返回 undefined，由上层给出「未找到 v2 CLI」的可操作提示。
  return fallback
}

/** 只关心「用哪个可执行文件」时用这个薄封装。 */
export async function resolveOpenCodeV2Cli(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probe: (file: string) => Promise<OpencodeGeneration> = probeOpencodeGeneration,
): Promise<string | undefined> {
  const resolved = await resolveOpenCodeV2CliWithSource(env, platform, probe)
  return resolved?.file
}

// ---------------------------------------------------------------------------
// 服务端进程
// ---------------------------------------------------------------------------

const SERVER_BOOT_TIMEOUT_MS = 30_000
/**
 * 关闭服务端时等待其退出的宽限期（毫秒）。
 *
 * opencode 收到 SIGTERM 后约 0.1~0.5s 内退出（它自己会走优雅关闭路径），
 * 2s 足够宽裕；超时就升级为 SIGKILL，保证不留下孤儿进程。
 */
const SERVER_CLOSE_TIMEOUT_MS = 2_000

/**
 * opencode 2.x 的本地服务端。
 *
 * 与 1.x 的两处差异决定了这里不能复用官方 SDK 的启动器：输出格式不同（见上），
 * 且默认开启 Basic 鉴权。这里直接给自己生成一个密码写进
 * `OPENCODE_SERVER_PASSWORD`，这样密码不依赖 stdout 解析（解析只作为兜底）。
 */
export class OpenCodeV2Server {
  /** 是否已经关闭过（close 幂等）。 */
  private closed = false

  private constructor(
    readonly url: string,
    readonly password: string,
    private readonly proc: ChildProcess,
  ) {}

  static async start(cli: string, opts?: { timeoutMs?: number }): Promise<OpenCodeV2Server> {
    const password = randomBytes(24).toString('base64url')
    const proc = spawnWithoutWindow(cli, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
      env: {
        ...process.env,
        OPENCODE_SERVER_PASSWORD: password,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let settled = false
    let output = ''
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        proc.kill()
        reject(
          new Error(
            `opencode v2 服务端启动超时（${opts?.timeoutMs ?? SERVER_BOOT_TIMEOUT_MS}ms）\n${output}`,
          ),
        )
      }, opts?.timeoutMs ?? SERVER_BOOT_TIMEOUT_MS)

      const onData = (chunk: Buffer) => {
        if (settled) return
        output += chunk.toString()
        // 2.x 打印 `server listening on <url>`；`server password <pw>` 只在
        // 没有预设密码时出现，这里只作兜底。
        const match = output.match(/server listening on\s+(https?:\/\/\S+)/)
        if (!match) return
        settled = true
        clearTimeout(timer)
        cleanup()
        resolve(match[1])
      }
      const onExit = (code: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanup()
        reject(new Error(`opencode v2 服务端退出（code=${code ?? 'null'}）\n${output}`))
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanup()
        reject(err)
      }
      const cleanup = () => {
        proc.stdout?.off('data', onData)
        proc.stderr?.off('data', onData)
        proc.off('exit', onExit)
        proc.off('error', onError)
      }

      proc.stdout?.on('data', onData)
      proc.stderr?.on('data', onData)
      proc.on('exit', onExit)
      proc.on('error', onError)
    })

    return new OpenCodeV2Server(url, password, proc)
  }

  /**
   * 关闭服务端。
   *
   * 先发 SIGTERM —— opencode 自己有优雅退出路径（日志里的 `shutdown started`），
   * 让它把监听器与 watcher 收干净；等它真的退出；宽限期内没退出再补 SIGKILL。
   *
   * 「只发信号不等待」是不够的：YorZ Service 紧接着就 `process.exit(0)`，
   * 父进程一走，子进程会被 init 收养继续跑（占着端口与内存），表现就是
   * 「停服后仍然残留 opencode 进程」。
   */
  async close(timeoutMs: number = SERVER_CLOSE_TIMEOUT_MS): Promise<void> {
    if (this.closed) return
    this.closed = true
    const proc = this.proc
    if (hasChildExited(proc)) return
    const exited = waitForChildExit(proc)
    try {
      proc.kill('SIGTERM')
    } catch {
      // 进程可能已经没了。
      return
    }
    const stopped = await Promise.race([
      exited.then(() => true),
      sleep(timeoutMs).then(() => false),
    ])
    if (!stopped) {
      // 没在宽限期内退出：升级为 SIGKILL，绝不把孤儿留给 init。
      try {
        proc.kill('SIGKILL')
      } catch {
        // 已经退出。
      }
    }
  }
}

/**
 * 子进程是否已经退出。
 *
 * 真实 ChildProcess：正常退出后 `exitCode` 是数字，被信号杀死后 `signalCode`
 * 是信号名，未退出时两者都是 null。测试替身没有这两个字段（undefined），按
 * 「还在跑」处理，否则关闭逻辑会被整个跳过。
 */
function hasChildExited(proc: ChildProcess): boolean {
  return proc.exitCode != null || proc.signalCode != null
}

/** 等子进程退出（已退出则立即 resolve）。 */
function waitForChildExit(proc: ChildProcess): Promise<void> {
  if (hasChildExited(proc)) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      proc.off('exit', done)
      proc.off('error', done)
      resolve()
    }
    proc.once('exit', done)
    proc.once('error', done)
  })
}

/** 等待指定毫秒。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// HTTP 客户端
// ---------------------------------------------------------------------------

/** 2.x 全部业务端点都要求 Basic 鉴权，账号名固定为 `opencode`。 */
function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
}

class V2Http {
  constructor(
    readonly baseUrl: string,
    private readonly password: string,
    private readonly directory: string,
  ) {}

  headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: basicAuth(this.password),
      // 2.x 用请求头指定工作目录；服务端会把它并入 session 的 location。
      'x-opencode-directory': encodeURIComponent(this.directory),
      ...extra,
    }
  }

  async json<T>(
    path: string,
    init?: RequestInit & { json?: unknown; allow?: number[] },
  ): Promise<T> {
    const { json, allow, ...rest } = init ?? {}
    const res = await fetch(this.baseUrl + path, {
      ...rest,
      headers: this.headers({
        ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(rest.headers as Record<string, string> | undefined),
      }),
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    })
    const text = await res.text()
    if (!res.ok && !(allow ?? []).includes(res.status)) {
      throw new Error(`opencode v2 ${path} 失败（${res.status}）${text ? `: ${text}` : ''}`)
    }
    if (!text) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new Error(`opencode v2 ${path} 返回了非 JSON 内容：${text.slice(0, 120)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// 事件总线
// ---------------------------------------------------------------------------

type EventHandler = (event: V2Event) => void

/**
 * 全局 SSE 事件流。
 *
 * 2.x 只有一条全局事件流（`GET /api/event`），没有 1.x 那种按 session 订阅的
 * 端点；所有 session 的事件都混在这条流里，由订阅方按 `sessionID` 过滤。
 */
class V2EventBus {
  private readonly handlers = new Map<string, Set<EventHandler>>()
  private controller: AbortController | null = null
  private running: Promise<void> | null = null
  private disposed = false

  constructor(
    private readonly http: V2Http,
    private readonly onError?: (err: unknown) => void,
  ) {}

  /** 订阅某个 session 的事件；返回取消订阅函数。 */
  subscribe(sessionID: string, handler: EventHandler): () => void {
    let set = this.handlers.get(sessionID)
    if (!set) {
      set = new Set()
      this.handlers.set(sessionID, set)
    }
    set.add(handler)
    this.ensure()
    return () => {
      set.delete(handler)
      if (set.size === 0) this.handlers.delete(sessionID)
    }
  }

  private ensure(): void {
    if (this.running || this.disposed) return
    this.running = this.loop().finally(() => {
      this.running = null
      // 连接断开后如果还有订阅者，继续重连。
      if (!this.disposed && this.handlers.size > 0) {
        setTimeout(() => this.ensure(), 1000)
      }
    })
  }

  private async loop(): Promise<void> {
    while (!this.disposed) {
      const controller = new AbortController()
      this.controller = controller
      try {
        const res = await fetch(this.http.baseUrl + '/api/event', {
          headers: this.http.headers(),
          signal: controller.signal,
        })
        if (!res.ok || !res.body) throw new Error(`事件流建立失败（${res.status}）`)
        await this.consume(res.body, controller.signal)
      } catch (err) {
        if (this.disposed) return
        this.onError?.(err)
        await new Promise((r) => setTimeout(r, 1000))
        continue
      }
      if (this.disposed) return
      // 服务端正常收流后断开：退避后重连。
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  private async consume(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> {
    const reader = body.getReader()
    // 手动解码而不是 `TextDecoderStream`：后者在 Node 类型里是 web-streams 版本，
    // 与 `ReadableStream<Uint8Array>` 的类型对不上，而本项目的 lib 只开了 ES2022。
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      const chunks = buffer.split('\n\n')
      buffer = chunks.pop() ?? ''
      for (const chunk of chunks) {
        for (const line of chunk.split('\n')) {
          // `: heartbeat` 之类的注释行直接跳过。
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (!payload) continue
          let event: V2Event
          try {
            event = JSON.parse(payload) as V2Event
          } catch {
            continue
          }
          this.dispatch(event)
        }
      }
      if (signal.aborted) return
    }
  }

  private dispatch(event: V2Event): void {
    const sessionID = eventSessionID(event)
    if (!sessionID) return
    const set = this.handlers.get(sessionID)
    if (!set) return
    for (const handler of set) {
      try {
        handler(event)
      } catch {
        // 单个订阅者出错不应影响其它订阅者。
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.controller?.abort()
    this.handlers.clear()
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

/** 把 `providerID/modelID` 拆成二元组；模型 id 自身可以含斜杠。 */
export function parseQualifiedModel(
  value: string | undefined,
): { providerID: string; modelID: string } | undefined {
  if (!value) return undefined
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) }
}

/**
 * 工具结果正文：2.x 把它放在 `data.content` 的 text 分片里（`tool.success` /
 * `tool.failed`），没有扁平的 `output` / `text` 字段。
 */
function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const item = part as { type?: unknown; text?: unknown }
    if (item.type === 'text' && typeof item.text === 'string' && item.text) texts.push(item.text)
  }
  return texts.join('\n')
}

/** 事件负载里的错误信息：2.x 用 `error.message`（对象），不是字符串。 */
function eventErrorMessage(data: EventData): string | undefined {
  const error = data.error
  if (error && typeof error === 'object') {
    const message = str((error as { message?: unknown }).message)
    if (message) return message
  }
  return str(error) ?? str(data.message)
}

/**
 * 事件所属的会话号。
 *
 * 绝大多数事件把会话号平铺在 `data.sessionID`，但 `form.created` 把它**嵌在**
 * `data.form.sessionID` 里 —— 只认顶层会话号的话，Agent 的交互式提问事件会在
 * 派发前被丢掉，下面的 turn 就永远等不到回答。
 */
function eventSessionID(event: V2Event): string | undefined {
  const direct = str(event.data?.sessionID)
  if (direct) return direct
  const form = event.data?.form
  if (form && typeof form === 'object') {
    return str((form as { sessionID?: unknown }).sessionID)
  }
  return undefined
}

/** 从事件负载里读出待答的 form。 */
function readFormInfo(data: EventData): V2FormInfo | undefined {
  const raw = data.form
  if (!raw || typeof raw !== 'object') return undefined
  const form = raw as V2FormInfo
  return typeof form.id === 'string' && form.id ? form : undefined
}

/** 从事件负载里读出待批的权限请求。 */
function readPermissionRequest(data: EventData): V2PermissionRequest | undefined {
  const id = str(data.id)
  if (!id) return undefined
  const resources = Array.isArray(data.resources) ? data.resources.map((r) => String(r)) : []
  return {
    id,
    sessionID: str(data.sessionID),
    action: str(data.action),
    resources,
    metadata:
      data.metadata && typeof data.metadata === 'object'
        ? (data.metadata as Record<string, unknown>)
        : undefined,
  }
}

/**
 * 保证消息序列是最旧在前。
 *
 * 正常路径上服务端按 `order=asc` 返回，页面已经是最旧在前；但万一某个服务端
 * 忽略了 order 参数（仍按 newest-first 返回），整段时间戳会严格递减 —— 据此
 * 把它翻回来，免得历史在界面上倒着显示。
 */
function ensureOldestFirst(messages: V2Message[]): V2Message[] {
  const stamped = messages.filter((m) => typeof m.time?.created === 'number')
  if (stamped.length < 2) return messages
  for (let i = 1; i < stamped.length; i++) {
    const prev = stamped[i - 1]!.time!.created as number
    const cur = stamped[i]!.time!.created as number
    if (cur >= prev) return messages
  }
  return [...messages].reverse()
}

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

/**
 * 取消 `question` 类 form 时给模型的反馈。
 *
 * 沿用上游非交互客户端的语义：告诉模型「没人能回答，你自行拿主意继续并说明
 * 假设」，这样它不会卡在等待上，也不会因为没等到答案而原地打转。
 */
const FORM_CANCELLED_FEEDBACK_QUESTION =
  'YorZ cannot render interactive questions, so the question was cancelled. ' +
  'Continue without an answer; make reasonable assumptions and state them.'

/** 取消其它类型 form 时的反馈：这类请求本轮不可用。 */
const FORM_CANCELLED_FEEDBACK_OTHER =
  'YorZ cancelled this input request because it cannot present it. ' +
  'Continue without it; state what you assumed.'

/** 一次 turn 期间的事件缓冲：把推送式事件转成异步迭代。 */
class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private closed = false
  private notify: (() => void) | null = null

  push(item: T): void {
    if (this.closed) return
    this.items.push(item)
    this.notify?.()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.notify?.()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      while (this.items.length > 0) {
        yield this.items.shift() as T
      }
      if (this.closed) return
      await new Promise<void>((resolve) => {
        this.notify = resolve
      })
      this.notify = null
    }
  }
}

class OpenCodeV2Session implements AgentSession {
  private aborted = false
  /** 结算待答请求的连续失败次数；累积到上限就强制中断本轮。 */
  private settleFailures = 0
  /** 本轮已结算成功的待答请求，避免重复发请求。 */
  private readonly settled = new Set<string>()
  /**
   * 本轮强制收尾的回调（由 `send()` 注入）：服务端都联系不上了时，就不可能再
   * 有终态事件 —— 必须就地结束队列，否则这个 turn 会永远挂着。
   */
  private forceFinish: ((message: string) => void) | null = null

  constructor(
    public readonly id: string,
    private readonly adapter: OpenCodeV2Adapter,
    private readonly runtime: AgentRuntimeConfig = {},
  ) {}

  /**
   * 结算一张待答的 form：直接取消它。
   *
   * opencode 2.x 的 `question` 工具会先申请权限、再建一张 form 等人回答。YorZ
   * 没有承载这类交互的界面，于是只能取消它 —— 工具随即返回「用户已忽略」，
   * Agent 才能继续，本轮也才能拿到终态事件、真正结束。
   */
  private async settleForm(form: V2FormInfo): Promise<void> {
    const id = form.id
    if (!id) return
    const key = `form:${id}`
    if (this.settled.has(key)) return
    const message =
      form.metadata?.kind === 'question'
        ? FORM_CANCELLED_FEEDBACK_QUESTION
        : FORM_CANCELLED_FEEDBACK_OTHER
    await this.settle(key, 'form', form.title ?? str(form.metadata?.kind), () =>
      this.adapter.cancelForm(this.id, id, message),
    )
  }

  /**
   * 结算一条待批的权限：放行。
   *
   * 放行而不是拒绝，与 YorZ 其它适配器的立场一致（claude 走
   * `bypassPermissions`，opencode v1 把各权限项设成 `allow`）：拒绝会让 Agent
   * 的写文件 / 跑命令全部失败，那一轮虽然能收尾，却等于白跑。
   */
  private async settlePermission(request: V2PermissionRequest): Promise<void> {
    const id = request.id
    if (!id) return
    const key = `permission:${id}`
    if (this.settled.has(key)) return
    await this.settle(key, 'permission', request.action, () =>
      this.adapter.replyPermission(this.id, id, 'once'),
    )
  }

  /** 执行一次结算；失败会被下一轮扫描重试，连续失败到上限则强制中断本轮。 */
  private async settle(
    key: string,
    kind: 'form' | 'permission',
    label: string | undefined,
    action: () => Promise<void>,
  ): Promise<void> {
    try {
      await action()
      this.settled.add(key)
      this.settleFailures = 0
      log().info('opencode v2 已结算待答请求', { sessionID: this.id, kind, label })
    } catch (err) {
      this.settleFailures += 1
      log().warn('opencode v2 结算待答请求失败', {
        sessionID: this.id,
        kind,
        label,
        failures: this.settleFailures,
        message: err instanceof Error ? err.message : String(err),
      })
      if (this.settleFailures >= this.adapter.pendingSettleMaxFailures) {
        this.settleFailures = 0
        // 结算一直失败 → 强制中断本轮：YorZ 侧不允许无限等待。
        log().error('opencode v2 结算待答请求反复失败，中断本轮', { sessionID: this.id })
        try {
          await this.adapter.interrupt(this.id)
        } catch (err) {
          log().error('opencode v2 中断本轮失败，服务端不可达', {
            sessionID: this.id,
            message: err instanceof Error ? err.message : String(err),
          })
          // 服务端都联系不上了，不可能再有终态事件：本轮就地收尾。
          this.forceFinish?.('opencode v2 服务端不可达，本轮已结束')
        }
      }
    }
  }

  /**
   * 扫描并结算本会话仍待答的 form / 权限。
   *
   * 事件流是易失的（断线即丢），而 form / 权限也可能正好落在订阅建立之前。
   * 所以除了事件驱动的主路径，还要在 prompt 提交后立刻扫一次、并在 turn 期间
   * 周期性扫一次 —— 这是「会话永不终止」的最终保险。
   */
  private async sweepPending(): Promise<void> {
    if (this.aborted) return
    // 两个列表接口各自独立结算：其中一个失败不能连累另一个（`Promise.all`
    // 会在第一个拒绝时就整体放弃，表单就永远结算不掉）。
    const [forms, permissions] = await Promise.allSettled([
      this.adapter.listPendingForms(this.id),
      this.adapter.listPendingPermissions(this.id),
    ])
    if (forms.status === 'fulfilled') {
      for (const form of forms.value) await this.settleForm(form)
    } else {
      log().warn('opencode v2 扫描待答 form 失败', {
        sessionID: this.id,
        message: forms.reason instanceof Error ? forms.reason.message : String(forms.reason),
      })
    }
    if (permissions.status === 'fulfilled') {
      for (const request of permissions.value) await this.settlePermission(request)
    } else {
      log().warn('opencode v2 扫描待批权限失败', {
        sessionID: this.id,
        message:
          permissions.reason instanceof Error
            ? permissions.reason.message
            : String(permissions.reason),
      })
    }
  }

  async *send(prompt: string, opts?: SendOptions): AsyncIterable<AgentEvent> {
    this.aborted = false
    // 失败计数按轮次计：上一轮的失败不该拖累这一轮。
    this.settleFailures = 0
    if (opts?.signal?.aborted) return
    opts?.signal?.addEventListener('abort', () => void this.abortInternal(), { once: true })

    const bus = await this.adapter.ensureEvents()
    const queue = new AsyncQueue<AgentEvent>()

    let turnFinished = false
    let usage: V2Tokens | undefined
    let modelID: string | undefined
    let lastStepError: string | undefined
    /** tool call id → 工具名（`tool.input.started` 才有 name，`tool.called` 没有）。 */
    const toolNames = new Map<string, string>()
    /** `assistantMessageID#ordinal` → 已经流出去的字符数，用于 `text.ended` 补齐。 */
    const streamedText = new Map<string, number>()

    // 2.x 的用量分两层：`step.ended.tokens` 是**本步**的，`usage.updated.tokens` 是
    // **会话累计**的。一次 turn 由多个 step 组成，所以本轮用量要把各步相加。
    const addUsage = (tokens: V2Tokens | undefined) => {
      if (!tokens) return
      usage = {
        input: (usage?.input ?? 0) + (tokens.input ?? 0),
        output: (usage?.output ?? 0) + (tokens.output ?? 0),
        reasoning: (usage?.reasoning ?? 0) + (tokens.reasoning ?? 0),
        cache: {
          read: (usage?.cache?.read ?? 0) + (tokens.cache?.read ?? 0),
          write: (usage?.cache?.write ?? 0) + (tokens.cache?.write ?? 0),
        },
      }
    }

    const textKey = (data: EventData): string => {
      const id = str(data.assistantMessageID) ?? ''
      const ordinal = typeof data.ordinal === 'number' ? data.ordinal : 0
      return `${id}#${ordinal}`
    }

    const finish = () => {
      if (turnFinished) return
      turnFinished = true
      queue.close()
    }

    // 服务端不可达时用来就地收尾的出口。
    this.forceFinish = (message: string) => {
      queue.push({ type: 'error', message })
      finish()
    }

    const unsubscribe = bus.subscribe(this.id, (event) => {
      const data = event.data ?? {}
      switch (event.type) {
        case 'session.text.delta': {
          const delta = str(data.delta)
          if (!delta) break
          const key = textKey(data)
          streamedText.set(key, (streamedText.get(key) ?? 0) + delta.length)
          queue.push({ type: 'text', delta })
          break
        }
        case 'session.text.ended': {
          // `text.delta` 是 ephemeral 事件（断线即丢），`text.ended` 是 durable 且带
          // 整段正文。它排在 delta 之后：补发「还没流过」的尾巴，既不重复也能救回
          // 不流式（没有 delta）或中途断流的回复。
          const text = str(data.text)
          if (!text) break
          const key = textKey(data)
          const shown = streamedText.get(key) ?? 0
          if (text.length > shown) queue.push({ type: 'text', delta: text.slice(shown) })
          streamedText.set(key, text.length)
          break
        }
        case 'session.tool.input.started': {
          const id = str(data.id)
          const name = str(data.name)
          if (id && name) toolNames.set(id, name)
          break
        }
        case 'session.tool.called': {
          const id = str(data.id)
          queue.push({
            type: 'tool-use',
            name: (id && toolNames.get(id)) || 'tool',
            input: data.input,
          })
          break
        }
        case 'session.tool.success': {
          const text = toolContentText(data.content)
          if (text) queue.push({ type: 'tool-result', text })
          const id = str(data.id)
          if (id) toolNames.delete(id)
          break
        }
        case 'session.tool.failed': {
          const text = toolContentText(data.content)
          const message = eventErrorMessage(data)
          const body = text || (message ? `工具执行失败：${message}` : '')
          if (body) queue.push({ type: 'tool-result', text: body })
          const id = str(data.id)
          if (id) toolNames.delete(id)
          break
        }
        case 'session.step.started': {
          modelID = str(data.model && (data.model as { id?: string }).id) ?? modelID
          break
        }
        case 'session.step.ended': {
          // 一步 LLM 调用结束，**不是**一轮结束：带工具的 turn 会依次跑多个 step，
          // 后面还会有新的 `step.started`，直到 `execution.*` 收尾。
          addUsage(data.tokens as V2Tokens | undefined)
          break
        }
        case 'session.step.failed': {
          // 单步失败可能只是触发重试（后面还有 `session.retry.scheduled`）；真正的
          // 终止由 `session.execution.failed` 宣告，这里只留一份错误文案兜底。
          lastStepError = eventErrorMessage(data) ?? lastStepError
          break
        }
        case 'session.execution.succeeded': {
          queue.push({
            type: 'turn-completed',
            usage,
            metrics: {
              usage: normalizeUsage('opencode-v2', usage),
              model: modelID,
            },
          })
          finish()
          break
        }
        case 'session.execution.failed': {
          queue.push({
            type: 'error',
            message: eventErrorMessage(data) ?? lastStepError ?? 'opencode v2 本轮执行失败',
          })
          finish()
          break
        }
        case 'session.execution.interrupted': {
          // 主动中断（用户 / 关停 / 被新 turn 取代）不算错误，直接结束本轮。
          finish()
          break
        }
        case 'form.created': {
          // Agent 的交互式提问：建了一张 form 等人回答。YorZ 没有承载它的界面，
          // 必须主动结算掉 —— 否则工具永远不返回，本轮也就永远不结束。
          const form = readFormInfo(data)
          if (form) void this.settleForm(form)
          break
        }
        case 'permission.asked': {
          // `question` 工具在建 form 之前会先申请权限；这一步同样会阻塞。
          const request = readPermissionRequest(data)
          if (request) void this.settlePermission(request)
          break
        }
        default:
          break
      }
    })

    // 事件流是易失的，断线即丢；周期性扫描是「永不终止」的最终保险。
    const sweepTimer = setInterval(() => {
      void this.sweepPending()
    }, this.adapter.pendingSweepIntervalMs)
    // 别让这个定时器拖住进程退出。
    sweepTimer.unref?.()

    try {
      const model = parseQualifiedModel(this.runtime.model)
      await this.adapter.sendPrompt(this.id, prompt, {
        model,
        variant: this.runtime.reasoningEffort,
      })
      // 补偿事件流的竞态窗口：提交 prompt 前后落下的待答请求，这里立刻补扫一次。
      void this.sweepPending()
    } catch (err) {
      queue.push({ type: 'error', message: err instanceof Error ? err.message : String(err) })
      finish()
    }

    try {
      for await (const event of queue) {
        if (this.aborted) return
        yield event
      }
    } finally {
      clearInterval(sweepTimer)
      this.forceFinish = null
      unsubscribe()
    }
  }

  private async abortInternal(): Promise<void> {
    this.aborted = true
    try {
      await this.adapter.interrupt(this.id)
    } catch {
      // best-effort
    }
  }

  abort(): void {
    void this.abortInternal()
  }
}

// ---------------------------------------------------------------------------
// 适配器
// ---------------------------------------------------------------------------

export interface OpenCodeV2AdapterOptions {
  /**
   * 显式指定 v2 的 opencode 可执行文件。给定后跳过自动探测（也跳过版本校验）。
   * 生产环境一般用 `OPENCODE_V2_CLI` 环境变量；这个选项主要给测试用。
   */
  cli?: string
  /**
   * 冷启动后等待 `/api/model` 变非空的最长时间（毫秒）。服务端刚起来时 provider
   * 目录还在后台加载，第一次查询固定返回空数组；等一会儿再查才有数据。
   */
  modelCatalogWarmupMs?: number
  /** 上面那次等待的轮询间隔（毫秒）。 */
  modelCatalogRetryMs?: number
  /**
   * 目录连续保持不变多久才算加载完成（毫秒）。服务端 provider 分批加载：第一次
   * 非空时往往只有部分 provider（如只有 `opencode`），几秒后才出现 `opencode-go`。
   */
  modelCatalogSettleMs?: number
  /**
   * turn 期间扫描「待答请求」的间隔（毫秒）。事件流是易失的，扫描是兜底。
   * 生产用默认值；测试用短间隔。
   */
  pendingSweepIntervalMs?: number
  /**
   * 结算待答请求连续失败多少次后强制中断本轮。默认 3 次。
   */
  pendingSettleMaxFailures?: number
  /**
   * 关闭服务端时等待其退出的宽限期（毫秒）。超时后升级为 SIGKILL。
   * 默认 2000；测试可用更小的值。
   */
  serverCloseTimeoutMs?: number
}

/**
 * 实测 opencode 2.4.x：服务端启动后第一次 `GET /api/model` 返回 `data: []`，
 * 约 2~4 秒后同一实例再查才返回完整列表（provider 目录异步加载）。全局模型
 * 目录接口每次都新建 registry 并在结束时 dispose，服务端永远是冷的，所以必须
 * 在这里补一次轮询，否则目录永远是空。
 *
 * 目录是**分批**加载的：实测先出现 89 项（只有 `opencode` provider），约 1.6 秒后
 * 才变成 46 项并包含 `opencode-go`。因此不能拿到第一个非空结果就返回，必须等
 * 列表稳定下来。上限放宽到 15 秒，给慢机器留余量。
 */
const MODEL_CATALOG_WARMUP_MS = 15_000
/** 冷启动轮询 `/api/model` 的间隔（毫秒）。 */
const MODEL_CATALOG_RETRY_MS = 250
/** 目录连续不变这么久才视为加载完成（毫秒）。须大于实测的 provider 分批间隔。 */
const MODEL_CATALOG_SETTLE_MS = 3_000
/** turn 期间扫描待答请求的间隔（毫秒）。 */
const PENDING_SWEEP_INTERVAL_MS = 15_000
/** 结算待答请求连续失败多少次后强制中断本轮。 */
const PENDING_SETTLE_MAX_FAILURES = 3
/** 消息历史单页上限：服务端硬上限 200，超过会被以 400 拒绝。 */
const MESSAGE_PAGE_LIMIT = 200
/** 消息历史翻页上限：兜底，防止异常数据把一次读取拖成无界循环。 */
const MESSAGE_MAX_PAGES = 50

export class OpenCodeV2Adapter implements AgentSdkAdapter {
  readonly kind = 'opencode-v2' as const
  readonly descriptor: AgentDescriptor = {
    id: 'opencode-v2',
    displayName: 'OpenCode V2',
    source: 'builtin',
    capabilities: { listSessions: true, getMessages: true, usageStatus: false },
  }

  private booting: Promise<{ server: OpenCodeV2Server; http: V2Http }> | null = null
  /**
   * 本适配器启动过的**所有**服务端实例。
   *
   * dispose 必须把它们全部关掉：只关最后一个的话，其余的会被 init 收养，
   * 变成停服后残留的 opencode 进程。
   */
  private readonly servers = new Set<OpenCodeV2Server>()
  private bus: V2EventBus | null = null
  /** 服务端是否已经预热过模型目录（预热后 `GET /api/model` 才会立即返回数据）。 */
  private catalogWarm = false

  /** turn 期间扫描待答请求的间隔（毫秒）。 */
  get pendingSweepIntervalMs(): number {
    return this.options.pendingSweepIntervalMs ?? PENDING_SWEEP_INTERVAL_MS
  }

  /** 结算待答请求连续失败多少次后强制中断本轮。 */
  get pendingSettleMaxFailures(): number {
    return this.options.pendingSettleMaxFailures ?? PENDING_SETTLE_MAX_FAILURES
  }

  constructor(
    private readonly cwd: string,
    private readonly options: OpenCodeV2AdapterOptions = {},
  ) {}

  /**
   * 启动本地 v2 服务端（单飞）。
   *
   * `this.booting` 必须在任何 await **之前**赋值。原来这里是
   * `if (!this.booting) { const cli = await resolveOpenCodeV2Cli(); ... }`——
   * 探测 CLI 要跑 `opencode --version`（实测几百毫秒），这段时间里
   * `this.booting` 仍是 null，第二个并发调用就会**再开一个服务端**。
   * 而 `dispose()` 只能关掉最后赋值的那一个，多出来的那个就变成没人管的
   * 孤儿进程：停服后仍然残留 opencode，且它会一直占着端口和内存。
   *
   * 典型触发场景：GUI 同一时刻既建会话又拉模型目录（两者都走 ensure()）。
   */
  private ensure(): Promise<{ server: OpenCodeV2Server; http: V2Http }> {
    if (!this.booting) {
      // boot() 是 async：调用即返回 promise，赋值在同一个同步块内完成，
      // 中间没有 await，别的并发调用看不到「半成品」的 booting。
      const booting = this.boot()
      this.booting = booting
      // 启动失败时清空，允许下次重试。
      booting.catch(() => {
        if (this.booting === booting) this.booting = null
      })
    }
    return this.booting
  }

  /** 真正拉起服务端的流程（可能失败）。 */
  private async boot(): Promise<{ server: OpenCodeV2Server; http: V2Http }> {
    const cli = this.options.cli ?? (await resolveOpenCodeV2Cli())
    if (!cli) throw new Error(this.cliNotFoundMessage())
    this.catalogWarm = false
    const server = await OpenCodeV2Server.start(cli)
    // 登记到实例列表：dispose 要能关掉**每一个**被启动过的服务端。
    this.servers.add(server)
    return {
      server,
      http: new V2Http(server.url, server.password, this.cwd),
    }
  }

  /**
   * 「找不到 CLI」的报错。
   *
   * opencode v2 的运行时不再随 YorZ 一起安装（平台二进制 263 MB 起），
   * 所以这条报错必须说清「去哪儿装」——只说「未找到」等于把用户丢在半路。
   */
  private cliNotFoundMessage(): string {
    return opencodeV2CliNotFoundMessage(Boolean(findPackagedCli()))
  }

  /** 全局事件流；整条流由所有 session 共享。 */
  async ensureEvents(): Promise<V2EventBus> {
    if (this.bus) return this.bus
    const { http } = await this.ensure()
    const bus = new V2EventBus(http)
    this.bus = bus
    return bus
  }

  async createSession(opts?: { title?: string } & AgentRuntimeConfig): Promise<AgentSession> {
    const { http } = await this.ensure()
    const model = parseQualifiedModel(opts?.model)
    const res = await http.json<{ data: { id: string } }>('/api/session', {
      method: 'POST',
      json: {
        ...(opts?.title ? { title: opts.title } : {}),
        ...(model
          ? {
              model: {
                id: model.modelID,
                providerID: model.providerID,
                ...(opts?.reasoningEffort ? { variant: opts.reasoningEffort } : {}),
              },
            }
          : {}),
        location: { directory: this.cwd },
      },
    })
    const id = res?.data?.id
    if (!id) throw new Error('opencode v2 session.create failed')
    return new OpenCodeV2Session(id, this, opts)
  }

  async resumeSession(id: string, runtime?: AgentRuntimeConfig): Promise<AgentSession> {
    const { http } = await this.ensure()
    // 2.x 没有「创建时带模型」的补票：恢复会话时若指定了模型，需要显式切换。
    const model = parseQualifiedModel(runtime?.model)
    if (model) {
      // best-effort：会话不在这个服务端实例上时（404）不应该让恢复失败——
      // 与 v1 的宽松语义保持一致，真正的失败留到发消息时再报。
      await http
        .json(`/api/session/${id}/model`, {
          method: 'POST',
          json: {
            model: {
              id: model.modelID,
              providerID: model.providerID,
              ...(runtime?.reasoningEffort ? { variant: runtime.reasoningEffort } : {}),
            },
          },
        })
        .catch(() => undefined)
    }
    return new OpenCodeV2Session(id, this, runtime)
  }

  async listSessions(): Promise<SessionInfo[]> {
    const { http } = await this.ensure()
    const res = await http.json<{ data?: V2SessionInfo[] }>(
      `/api/session?directory=${encodeURIComponent(this.cwd)}&limit=200`,
    )
    return (res.data ?? []).map((s) => ({
      id: s.id,
      title: s.title || s.id,
      kind: this.kind,
      createdAt: s.time?.created ?? 0,
      updatedAt: s.time?.updated ?? s.time?.created ?? 0,
    }))
  }

  /**
   * 读一个会话的**完整**消息历史。
   *
   * `GET /api/session/{id}/message` 是分页接口：`limit` 缺省时只回**一页**
   * （服务端默认 50 条），`order` 缺省是 newest-first。只发一次无参请求的话，
   * 超过一页的会话在刷新后就会丢掉全部旧历史 —— 所以这里按游标把整条时间线
   * 走完：首屏 `order=asc`（直接拿到最旧在前），后续页只带 `cursor`（协议明确
   * 不要与 order 组合）。
   */
  async getMessages(id: string): Promise<NormalizedMessage[]> {
    const { http } = await this.ensure()
    const raw: V2Message[] = []
    let cursor: string | undefined
    for (let page = 0; page < MESSAGE_MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ limit: String(MESSAGE_PAGE_LIMIT) })
      if (cursor) query.set('cursor', cursor)
      else query.set('order', 'asc')
      let res: { data?: V2Message[]; cursor?: { next?: string } }
      try {
        res = await http.json<{ data?: V2Message[]; cursor?: { next?: string } }>(
          `/api/session/${id}/message?${query.toString()}`,
        )
      } catch (err) {
        // 首页失败要如实报错；翻页失败则保留已经拿到的部分历史 —— 半截历史远好过
        // 整个读取失败。
        if (page === 0) throw err
        log().warn('opencode v2 消息翻页失败，保留已取到的历史', {
          sessionId: id,
          page,
          message: err instanceof Error ? err.message : String(err),
        })
        break
      }
      raw.push(...(res.data ?? []))
      cursor = res.cursor?.next
      if (!cursor) break
      if (page === MESSAGE_MAX_PAGES - 1) {
        log().warn('opencode v2 消息历史达到翻页上限，已截断', {
          sessionId: id,
          pages: MESSAGE_MAX_PAGES,
          messages: raw.length,
        })
      }
    }
    // GUI 按数组顺序渲染（messagesToParts → groupParts），所以这里必须是
    // oldest-first，与其它适配器、以及 `NormalizedMessage[]` 的契约保持一致。
    const messages = ensureOldestFirst(raw)
    const out: NormalizedMessage[] = []
    for (const message of messages) {
      if (message.type === 'user') {
        const text = message.text
        if (text)
          out.push({ role: 'user', parts: [{ type: 'text', text }], ts: message.time?.created })
        continue
      }
      if (message.type !== 'assistant') continue
      const parts: MessagePart[] = []
      for (const part of message.content ?? []) {
        if (part.type === 'text' && part.text) {
          parts.push({ type: 'text', text: part.text })
        } else if (part.type === 'tool') {
          parts.push({
            type: 'tool-use',
            name: part.name ?? 'tool',
            input: part.state?.input,
          })
        }
      }
      if (parts.length) {
        out.push({ role: 'assistant', parts, ts: message.time?.created })
      }
    }
    return out
  }

  /** 取消一张待答的 form：让工具立刻返回，本轮得以继续。 */
  async cancelForm(sessionID: string, formID: string, message: string): Promise<void> {
    const { http } = await this.ensure()
    const query = new URLSearchParams({ message })
    await http.json(`/api/session/${sessionID}/form/${formID}?${query.toString()}`, {
      method: 'DELETE',
      // 409 = 已经结算过（幂等），不算失败。
      allow: [409],
    })
  }

  /** 答复一条待批的权限请求。 */
  async replyPermission(
    sessionID: string,
    requestID: string,
    decision: 'once' | 'always' | 'reject',
    message?: string,
  ): Promise<void> {
    const { http } = await this.ensure()
    await http.json(`/api/session/${sessionID}/permission/${requestID}/reply`, {
      method: 'POST',
      json: { decision, ...(message ? { message } : {}) },
      allow: [409],
    })
  }

  /** 本会话仍待答的 form（已结算的不会出现在这里）。 */
  async listPendingForms(sessionID: string): Promise<V2FormInfo[]> {
    const { http } = await this.ensure()
    const res = await http.json<{ data?: V2FormInfo[] }>(`/api/session/${sessionID}/form`)
    return res.data ?? []
  }

  /** 本会话仍待批的权限请求（已答复的不会出现在这里）。 */
  async listPendingPermissions(sessionID: string): Promise<V2PermissionRequest[]> {
    const { http } = await this.ensure()
    const res = await http.json<{ data?: V2PermissionRequest[] }>(
      `/api/session/${sessionID}/permission`,
    )
    return res.data ?? []
  }

  capabilities(): Capabilities {
    return this.descriptor.capabilities
  }

  async listModels(): Promise<AgentModelCatalog> {
    const { http } = await this.ensure()
    const data = await this.fetchModelList(http)
    const models: AgentModelOption[] = []
    for (const model of data) {
      if (model.enabled === false) continue
      if (model.status && model.status !== 'active') continue
      const id = `${model.providerID}/${model.id}`
      models.push({
        id,
        displayName: model.name ? `${model.providerID} · ${model.name}` : id,
        reasoningEfforts: (model.variants ?? []).map((variant) => ({
          id: variant.id,
          displayName: variant.id,
        })),
      })
    }
    return { models, defaultReasoningEfforts: [] }
  }

  /**
   * 读 `/api/model`，冷启动时轮询到目录稳定为止。
   *
   * 「稳定」= 非空且连续 `settleMs` 内没有变化；每次变化都会重新计时，因此分批
   * 加载时会一直等到最后一批到齐。到达预热上限仍未稳定则返回最后一次的结果。
   *
   * 已经预热过的服务端不会等待：此时空数组就是真的没有可用模型（用户没配
   * provider），立刻返回，避免每次刷新都白等一轮。
   */
  private async fetchModelList(http: V2Http): Promise<V2ModelInfo[]> {
    const warm = this.catalogWarm
    const warmupMs = warm ? 0 : (this.options.modelCatalogWarmupMs ?? MODEL_CATALOG_WARMUP_MS)
    const settleMs = warm ? 0 : (this.options.modelCatalogSettleMs ?? MODEL_CATALOG_SETTLE_MS)
    const retryMs = this.options.modelCatalogRetryMs ?? MODEL_CATALOG_RETRY_MS
    const started = Date.now()
    const deadline = started + warmupMs
    let snapshot = ''
    let stableSince = started
    for (;;) {
      const res = await http.json<{ data?: V2ModelInfo[] }>('/api/model')
      const data = res.data ?? []
      const key = data.map((m) => `${m.providerID}/${m.id}`).join('\n')
      const now = Date.now()
      if (key !== snapshot) {
        snapshot = key
        stableSince = now
      }
      if (data.length > 0 && now - stableSince >= settleMs) {
        this.catalogWarm = true
        return data
      }
      if (now >= deadline) return data
      await new Promise((resolve) => setTimeout(resolve, Math.min(retryMs, deadline - now)))
    }
  }

  /** 提交一轮 prompt。2.x 的 body 是平铺的 `{ text }`，不是 `{ prompt: { text } }`。 */
  async sendPrompt(
    sessionID: string,
    prompt: string,
    opts?: { model?: { providerID: string; modelID: string }; variant?: string },
  ): Promise<void> {
    const { http } = await this.ensure()
    if (opts?.model) {
      await http.json(`/api/session/${sessionID}/model`, {
        method: 'POST',
        json: {
          model: {
            id: opts.model.modelID,
            providerID: opts.model.providerID,
            ...(opts.variant ? { variant: opts.variant } : {}),
          },
        },
      })
    }
    await http.json(`/api/session/${sessionID}/prompt`, {
      method: 'POST',
      json: { text: prompt },
    })
  }

  async interrupt(sessionID: string): Promise<void> {
    const { http } = await this.ensure()
    await http.json(`/api/session/${sessionID}/interrupt`, { method: 'POST', json: {} })
  }

  async dispose(): Promise<void> {
    this.bus?.dispose()
    this.bus = null
    this.catalogWarm = false
    // 等正在启动的服务端起来：它会把自己登记进 servers，下面的循环才收得到。
    if (this.booting) {
      await this.booting.catch(() => {
        // 启动失败：没有活着的服务端要关。
      })
    }
    // 关掉**每一个**启动过的服务端，而不是只有最后一个。
    const servers = [...this.servers]
    this.servers.clear()
    for (const server of servers) {
      await server.close(this.options.serverCloseTimeoutMs).catch(() => {
        // best-effort
      })
    }
    this.booting = null
  }
}
