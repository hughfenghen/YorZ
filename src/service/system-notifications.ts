import { homedir } from 'node:os'
import pkg from '../../package.json' with { type: 'json' }
import { getLogger } from './logger.js'
import { spawnWithoutWindow } from './process.js'

export type SystemNotificationKind = 'version-update'
export type SystemNotificationAction = 'none' | 'update-available' | 'updating' | 'restart-ready'

export interface SystemNotification {
  id: string
  kind: SystemNotificationKind
  title: string
  message: string
  createdAt: number
  updatedAt: number
  action: SystemNotificationAction
  metadata?: Record<string, string>
}

export interface VersionInfo {
  current: string
  latest: string
}

/** 安装子进程被终止 / 失败的原因分类。 */
export type UpdateFailureReason = 'idle-timeout' | 'timeout' | 'cancelled' | 'failed'

/**
 * 安装过程的可控异常。`reason` 让调用方能区分「用户取消」「无进展超时」
 * 「绝对超时」「命令失败」，从而给出不同的文案。
 */
export class UpdateProcessError extends Error {
  constructor(
    message: string,
    readonly reason: UpdateFailureReason,
    readonly output = '',
  ) {
    super(message)
    this.name = 'UpdateProcessError'
  }
}

/** 更新任务运行时传给安装命令的上下文。 */
export interface UpdateRunContext {
  /** 安装子进程每产生一段输出就回调一次（用于写日志与刷新界面进度）。 */
  onOutput: (text: string) => void
  /** 外部取消信号：用户点「取消」或服务退出时被 abort。 */
  signal: AbortSignal
  /**
   * 本次更新的安装命令（由通知中心统一解析后下发）。
   *
   * 通知元数据里的 `updateCommand` 与真正 spawn 的命令必须来自同一份解析结果，
   * 否则用户照着界面上的命令手动执行会与自动更新行为不一致。
   */
  command?: UpdateCommandPlan
}

/** 一次更新所用的安装命令计划。 */
export interface UpdateCommandPlan {
  cmd: 'npm' | 'pnpm' | 'bun' | 'yarn'
  args: string[]
  /** 完整命令文本，供界面展示与错误提示复用。 */
  text: string
}

export interface SystemNotificationCenterOptions {
  /**
   * 执行全局安装。参数是本次要安装的**具体版本**（通知里的 latestVersion），
   * 而不是 dist-tag：包管理器的冷却期策略只作用于 tag/范围解析。
   */
  runUpdate?: (version: string, ctx: UpdateRunContext) => Promise<void>
  runRestart?: () => Promise<void>
  fetchLatestVersion?: () => Promise<string | null>
  /** 读取当前 PATH 上 yorz 的实际版本，用于安装后的结果校验。 */
  readInstalledVersion?: () => Promise<string | null>
  /** 覆盖包管理器判定（测试用；生产按环境自动识别）。 */
  packageManager?: GlobalInstallCommand['cmd']
  /** 拼装安装命令（测试可注入；生产用默认解析）。 */
  planCommand?: (version: string) => UpdateCommandPlan
}

type Listener = () => void

const VERSION_NOTIFICATION_ID = 'version-update'
export const VERSION_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000

/**
 * 静默超时：子进程连续这么久没有任何输出就判定为「无进展」。
 *
 * 取 30 分钟而非更短，是因为包管理器在下载单个大体积 tarball 期间**完全没有
 * 输出**（进度行要等 tarball 下载结束才推进）——阈值太短会误杀正常的慢网下载。
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000
/** 绝对上限：安装命令最长允许运行多久，超时必定终止。 */
export const DEFAULT_UPDATE_TIMEOUT_MS = 60 * 60 * 1000
/** SIGTERM 之后等待多久再 SIGKILL。 */
const KILL_GRACE_MS = 3000
/** 通知里保留的安装输出行数。 */
const UPDATE_LOG_LINES = 40
/** 安装输出回灌到通知的最小间隔，避免 SSE 被刷屏。 */
const UPDATE_LOG_EMIT_INTERVAL_MS = 500
/** 取消后等待安装任务收敛的最长时间；超时也照常返回，避免取消接口被拖住。 */
const CANCEL_SETTLE_TIMEOUT_MS = 3000
/** pnpm 的下载速度告警阈值（KiB/s）；低于该值 pnpm 会打告警，能作为「网络很慢」的信号。 */
export const FETCH_MIN_SPEED_KI_BPS = '64'

const log = () => getLogger().child('system-notifications')

/** 当前正在跑的更新任务。 */
interface RunningUpdate {
  id: string
  controller: AbortController
  log: string[]
  done: Promise<void>
  /** 本次更新实际使用的安装命令计划（供错误提示复用同一份命令）。 */
  plan?: UpdateCommandPlan
}

export class SystemNotificationCenter {
  private items = new Map<string, SystemNotification>()
  private listeners = new Set<Listener>()
  private timer: ReturnType<typeof setInterval> | null = null
  private checking = false
  /** 正在运行的更新任务：并发守卫与取消入口都靠它。 */
  private running: RunningUpdate | null = null
  private lastLogEmitAt = 0

  constructor(private opts: SystemNotificationCenterOptions = {}) {}

  list(): SystemNotification[] {
    return [...this.items.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  delete(id: string): boolean {
    const deleted = this.items.delete(id)
    if (deleted) this.emit()
    return deleted
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  upsertVersionUpdate(info: VersionInfo): SystemNotification {
    const now = Date.now()
    const current = this.items.get(VERSION_NOTIFICATION_ID)
    const sameLatest = current?.metadata?.latestVersion === info.latest
    const next: SystemNotification = {
      id: VERSION_NOTIFICATION_ID,
      kind: 'version-update',
      title: 'YorZ update available',
      message: `YorZ ${info.latest} is available. Current version: ${info.current}.`,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
      action:
        current?.action === 'restart-ready' && sameLatest ? 'restart-ready' : 'update-available',
      metadata: { currentVersion: info.current, latestVersion: info.latest },
    }
    this.items.set(next.id, next)
    this.emit()
    return next
  }

  /**
   * 启动一次更新并**立即返回**（不在这里等安装结束）。
   *
   * 安装可能因为下载上百 MB 的原生二进制而跑上几十分钟，把它挂在 HTTP 请求上
   * 会让请求长期挂起、界面永远停在「更新中…」。改为后台推进后，终态仍然经由
   * 既有的 emit → SSE 推给界面，协议不变。
   */
  async update(id: string): Promise<SystemNotification> {
    const item = this.requireVersionNotification(id)
    // 并发守卫：已有更新在跑就直接返回当前通知，绝不再拉起第二个包管理器进程
    // （第二个进程会阻塞在包管理器的 store 锁上，把两者一起拖死）。
    if (this.running) return this.requireVersionNotification(this.running.id)

    const target = item.metadata?.latestVersion?.trim() || LATEST_SPEC
    const controller = new AbortController()
    const state: RunningUpdate = { id, controller, log: [], done: Promise.resolve() }
    // 先占位再 await：并发守卫必须在这条 await 之前生效，
    // 否则两次并发的 update() 会各自拉起一个包管理器进程。
    this.running = state
    const plan = this.planCommand(target)
    state.plan = plan
    this.setAction(id, 'updating', {
      updateStartedAt: String(Date.now()),
      updateCommand: plan.text,
      updateLog: '',
    })
    state.done = this.runUpdate(state, target)
    return this.requireVersionNotification(id)
  }

  /** 本次更新使用的包管理器。 */
  private packageManager(): GlobalInstallCommand['cmd'] {
    return this.opts.packageManager ?? detectInstallManager()
  }

  /** 拼装本次更新的安装命令（通知展示与真正 spawn 用同一份）。 */
  private planCommand(version: string): UpdateCommandPlan {
    if (this.opts.planCommand) return this.opts.planCommand(version)
    return planInstallCommand(version, { manager: this.opts.packageManager })
  }

  private async runUpdate(state: RunningUpdate, target: string): Promise<void> {
    const { id } = state
    try {
      await (this.opts.runUpdate ?? defaultRunUpdate)(target, {
        signal: state.controller.signal,
        onOutput: (text) => this.appendUpdateLog(state, text),
        command: state.plan,
      })
      await this.verifyInstalledVersion(target)
      this.setAction(id, 'restart-ready')
    } catch (err) {
      const current = this.requireVersionNotification(id)
      const next = {
        ...current,
        action: 'update-available' as const,
        updatedAt: Date.now(),
        metadata: {
          ...(current.metadata ?? {}),
          error: describeUpdateError(err, target),
        },
      }
      this.items.set(id, next)
      this.emit()
      log().warn('version update failed', { err })
    } finally {
      if (this.running === state) this.running = null
    }
  }

  /** 取消正在跑的更新：终止安装子进程，通知回到「可重试 + 已取消」。 */
  async cancel(id: string): Promise<SystemNotification> {
    this.requireVersionNotification(id)
    const state = this.running
    if (!state || state.id !== id) throw new Error('no update in progress')
    state.controller.abort()
    // 取消本身不能被拖住：安装实现若迟迟不响应 abort，请求也必须收敛。
    await Promise.race([state.done, delay(CANCEL_SETTLE_TIMEOUT_MS)])
    return this.requireVersionNotification(id)
  }

  /** 服务退出时清理：终止未完成的安装子进程，避免留下占着包管理器 store 锁的孤儿进程。 */
  dispose(): void {
    this.stopVersionChecks()
    this.running?.controller.abort()
  }

  /** 等待当前更新任务结束（测试与关闭流程用）。 */
  async waitForUpdate(): Promise<void> {
    await this.running?.done
  }

  async restart(id: string): Promise<SystemNotification> {
    const item = this.requireVersionNotification(id)
    if (item.action !== 'restart-ready') throw new Error('restart is not ready')
    await (this.opts.runRestart ?? defaultRunRestart)()
    return item
  }

  /**
   * 安装命令退出码为 0 并不代表版本真的换了：包管理器可能因为冷却期、镜像延迟
   * 或解析到别的安装位置而“什么都没装”。这里回读 PATH 上 yorz 的实际版本，
   * 与目标版本对不上就当作失败，让 GUI 能把原因显示出来。
   */
  private async verifyInstalledVersion(target: string): Promise<void> {
    if (!isConcreteVersion(target)) return
    const installed = await (this.opts.readInstalledVersion ?? defaultReadInstalledVersion)()
    if (!installed) {
      log().warn('installed version unknown, skip update verification', { target })
      return
    }
    if (compareVersions(installed, target) < 0) {
      throw new Error(`install finished but @yorz/cli is still ${installed} (expected ${target})`)
    }
  }

  startVersionChecks(intervalMs: number = VERSION_CHECK_INTERVAL_MS): void {
    if (this.timer) return
    void this.checkVersion()
    this.timer = setInterval(() => void this.checkVersion(), intervalMs)
    this.timer.unref?.()
  }

  stopVersionChecks(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  async checkVersion(): Promise<void> {
    if (this.checking) return
    this.checking = true
    try {
      const latest = await (this.opts.fetchLatestVersion ?? fetchLatestVersion)()
      if (!latest) return
      const current = pkg.version
      if (compareVersions(latest, current) > 0) {
        this.upsertVersionUpdate({ current, latest })
      }
    } catch (err) {
      log().warn('version check failed', { err })
    } finally {
      this.checking = false
    }
  }

  private requireVersionNotification(id: string): SystemNotification {
    const item = this.items.get(id)
    if (!item) throw new Error('notification not found')
    if (item.kind !== 'version-update') throw new Error('notification has no update action')
    return item
  }

  private setAction(
    id: string,
    action: SystemNotificationAction,
    extra?: Record<string, string>,
  ): SystemNotification {
    const item = this.requireVersionNotification(id)
    // 开始新一轮更新时清掉上一轮的失败原因，避免成功后 GUI 仍显示旧错误。
    const metadata = action === 'updating' ? omitError(item.metadata) : item.metadata
    const next = {
      ...item,
      action,
      updatedAt: Date.now(),
      metadata: { ...(metadata ?? {}), ...(extra ?? {}) },
    }
    this.items.set(id, next)
    this.emit()
    return next
  }

  /** 把安装输出追加进通知元数据（节流后 emit），让界面能看到「正在做什么」。 */
  private appendUpdateLog(state: RunningUpdate, text: string): void {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (lines.length === 0) return
    state.log = [...state.log, ...lines].slice(-UPDATE_LOG_LINES)
    const now = Date.now()
    if (now - this.lastLogEmitAt < UPDATE_LOG_EMIT_INTERVAL_MS) return
    this.lastLogEmitAt = now
    const item = this.items.get(state.id)
    if (!item) return
    this.items.set(state.id, {
      ...item,
      updatedAt: now,
      metadata: { ...(item.metadata ?? {}), updateLog: state.log.join('\n') },
    })
    this.emit()
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // listeners must not break store updates
      }
    }
  }
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    const diff = pa[i]! - pb[i]!
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

export interface GlobalInstallCommand {
  cmd: 'npm' | 'pnpm' | 'bun' | 'yarn'
  args: string[]
}

export interface GlobalInstallCommandOptions {
  /** 强制指定包管理器（跳过环境探测；测试用）。 */
  manager?: GlobalInstallCommand['cmd']
}

export interface RestartCommand {
  cmd: string
  args: string[]
}

export interface VersionCommand {
  cmd: string
  args: string[]
}

/** 未指定具体版本时使用的 dist-tag。 */
export const LATEST_SPEC = 'latest'

type PackageManagerEnv = Partial<
  Record<'npm_config_user_agent' | 'npm_execpath' | 'NODE_PATH', string>
>

export function resolveGlobalInstallCommand(
  env: PackageManagerEnv = process.env,
  argv: string[] = process.argv,
  version: string = LATEST_SPEC,
  opts: GlobalInstallCommandOptions = {},
): GlobalInstallCommand {
  return resolveGlobalPackageInstall(env, argv, `@yorz/cli@${sanitizeVersionSpec(version)}`, opts)
}

/**
 * 拼出「全局安装某个包」的完整命令。
 *
 * 包管理器判定与 YorZ 自更新走同一套逻辑，用户把命令复制到终端就能装上，
 * 不会因为「界面里给的是 pnpm、终端里跑的是 npm」而装错地方。
 */
export function resolveGlobalPackageInstall(
  env: PackageManagerEnv = process.env,
  argv: string[] = process.argv,
  spec: string,
  opts: GlobalInstallCommandOptions = {},
): GlobalInstallCommand {
  const manager = opts.manager ?? detectInstallManager(env, argv)

  // 刻意**不**往命令里塞 `--config.store-dir`：实测 `pnpm add -g` 始终用全局 store，
  // 与 cwd 无关（cwd 下放一个 `store-dir=` 的 .npmrc 也不会被全局安装采纳），
  // 写死反而会覆盖用户自己在 `~/.npmrc` 里配的 store。
  switch (manager) {
    case 'pnpm':
      return { cmd: 'pnpm', args: ['add', '-g', spec] }
    case 'bun':
      return { cmd: 'bun', args: ['add', '-g', spec] }
    case 'yarn':
      return { cmd: 'yarn', args: ['global', 'add', spec] }
    default:
      return { cmd: 'npm', args: ['install', '-g', spec] }
  }
}

/** 判断本次更新会用哪个包管理器（与 `resolveGlobalInstallCommand` 同一套判定）。 */
export function detectInstallManager(
  env: PackageManagerEnv = process.env,
  argv: string[] = process.argv,
): GlobalInstallCommand['cmd'] {
  const envManager = detectPackageManager([env.npm_config_user_agent, env.npm_execpath])
  return envManager ?? detectPackageManager([env.NODE_PATH, ...argv]) ?? 'npm'
}

/**
 * 解析本次更新要执行的安装命令，并把结果固化成一份「计划」。
 *
 * 通知里展示的命令与真正 spawn 的命令都来自这一份计划，
 * 用户照着界面手动执行时行为与自动更新一致。
 */
export function planInstallCommand(
  version: string,
  opts: GlobalInstallCommandOptions = {},
): UpdateCommandPlan {
  const install = resolveGlobalInstallCommand(process.env, process.argv, version, opts)
  return {
    cmd: install.cmd,
    args: install.args,
    text: [install.cmd, ...install.args].join(' '),
  }
}

export function resolveRestartCommand(
  platform: NodeJS.Platform = process.platform,
): RestartCommand {
  return { cmd: platform === 'win32' ? 'yorz.cmd' : 'yorz', args: ['serve', 'restart'] }
}

/**
 * 读取 PATH 上 yorz 的版本命令。与 resolveRestartCommand 走同一套 PATH 解析，
 * 因此校验到的就是重启后真正会跑的那份安装。
 */
export function resolveVersionCommand(
  platform: NodeJS.Platform = process.platform,
): VersionCommand {
  return { cmd: platform === 'win32' ? 'yorz.cmd' : 'yorz', args: ['--version'] }
}

function detectPackageManager(
  values: Array<string | undefined>,
): GlobalInstallCommand['cmd'] | null {
  const source = values.filter(Boolean).join(' ').toLowerCase()
  if (source.includes('pnpm')) return 'pnpm'
  if (source.includes('bun')) return 'bun'
  if (source.includes('yarn')) return 'yarn'
  return null
}

function parseVersion(value: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

async function fetchLatestVersion(): Promise<string | null> {
  const res = await fetch('https://registry.npmjs.org/@yorz/cli/latest')
  if (!res.ok) throw new Error(`npm registry returned ${res.status}`)
  const body = (await res.json()) as { version?: unknown }
  return typeof body.version === 'string' ? body.version : null
}

function defaultRunUpdate(version: string, ctx: UpdateRunContext): Promise<void> {
  const plan = ctx.command ?? planInstallCommand(version)
  log().info('running global install', { cmd: plan.cmd, args: plan.args, cwd: homedir() })
  return installGlobalPackage(plan.cmd, plan.args, {
    // cwd 固定到 `$HOME`。注意这**不是**为了让 pnpm 选对 store——
    // 实测 `pnpm add -g` 始终用全局 store，与 cwd 无关（cwd 下放 `store-dir=` 的
    // .npmrc 也不会被全局安装采纳）。它要的是确定性：服务启动目录若被删掉或改名，
    // spawn 到那个已消失的 cwd 会直接 ENOENT，更新就再也跑不起来。
    cwd: homedir(),
    timeoutMs: readTimeoutFromEnv('YORZ_UPDATE_TIMEOUT_MS', DEFAULT_UPDATE_TIMEOUT_MS),
    idleTimeoutMs: readTimeoutFromEnv('YORZ_UPDATE_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS),
    signal: ctx.signal,
    onOutput: (text) => {
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed) log().info('install output', { line: trimmed })
      }
      ctx.onOutput(text)
    },
    // pnpm 在下载速度低于阈值时会打告警——这是「网络很慢」唯一能被拿到的信号。
    env: buildInstallEnv(),
  })
}

/**
 * 安装子进程的环境变量覆盖。
 *
 * pnpm 的 `fetchMinSpeedKiBps` 会在下载速度低于阈值时打告警——那是我们能拿到的
 * 唯一「网络很慢」信号（注意：该设置只告警、不中断，中断职责由 YorZ 自己的
 * 看门狗承担）。
 */
export function buildInstallEnv(): NodeJS.ProcessEnv {
  return { PNPM_CONFIG_FETCH_MIN_SPEED_KI_BPS: FETCH_MIN_SPEED_KI_BPS }
}

/**
 * 读取 PATH 上 yorz 的实际版本。读不到（命令不存在、退出码非 0、输出无法解析）
 * 一律返回 null，让调用方跳过校验而不是把更新判成失败。
 */
async function defaultReadInstalledVersion(): Promise<string | null> {
  const version = resolveVersionCommand()
  try {
    const outcome = await runProcess(version.cmd, version.args, {
      shell: process.platform === 'win32',
    })
    if (outcome.code !== 0) return null
    const match = /(\d+\.\d+\.\d+)/.exec(outcome.stdout)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

function defaultRunRestart(): Promise<void> {
  const restart = resolveRestartCommand()
  // win32 下 yorz.cmd 是 .cmd shim，必须经 shell 解析（新版 Node 对无 shell 的
  // .cmd spawn 直接 EINVAL）；spawnWithoutWindow 会附带 windowsHide 避免闪控制台。
  const child = spawnWithoutWindow(restart.cmd, restart.args, {
    detached: true,
    stdio: 'ignore',
    ...(process.platform === 'win32' ? { shell: true } : {}),
  })
  child.unref()
  return Promise.resolve()
}

interface ProcessOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

export interface RunProcessOptions {
  shell?: boolean
  /** 绝对上限（毫秒）：超过即终止子进程。`0` 表示不限。 */
  timeoutMs?: number
  /** 静默上限（毫秒）：连续没有输出即终止子进程。`0` 表示不限。 */
  idleTimeoutMs?: number
  /** 每收到一段输出就回调（用于写日志与刷新进度）。 */
  onOutput?: (text: string) => void
  /** 外部取消信号。 */
  signal?: AbortSignal
  /** 追加到子进程的环境变量。 */
  env?: NodeJS.ProcessEnv
  /** 子进程工作目录；不传则继承当前进程。 */
  cwd?: string
}

/**
 * 执行外部命令并收集输出。安装/查询命令的输出要带回给用户看，
 * 所以这里用 pipe 而不是 ignore。
 *
 * 这个执行器带两道看门狗：静默超时（长时间没有任何输出）与绝对上限，
 * 两者都会终止子进程并抛出 {@link UpdateProcessError}——否则包管理器一旦挂起，
 * 等待它的 promise 永远不会结束，界面就会永远停在「更新中…」。
 */
export function runProcess(
  cmd: string,
  args: string[],
  options: RunProcessOptions = {},
): Promise<ProcessOutcome> {
  const { shell = false, timeoutMs = 0, idleTimeoutMs = 0, onOutput, signal, env, cwd } = options
  return new Promise((resolve, reject) => {
    const child = spawnWithoutWindow(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(shell ? { shell: true } : {}),
      ...(env ? { env: { ...process.env, ...env } } : {}),
      ...(cwd ? { cwd } : {}),
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let hardTimer: ReturnType<typeof setTimeout> | null = null
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const clearTimers = (): void => {
      if (idleTimer) clearTimeout(idleTimer)
      if (hardTimer) clearTimeout(hardTimer)
      if (killTimer) clearTimeout(killTimer)
      idleTimer = null
      hardTimer = null
      killTimer = null
    }

    const settle = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimers()
      fn()
    }

    /** 终止子进程：先 SIGTERM，宽限 3 秒后 SIGKILL。 */
    const terminate = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        child.kill('SIGTERM')
      } catch {
        // 已经退出
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 已经退出
        }
      }, KILL_GRACE_MS)
      killTimer.unref?.()
    }

    const collected = (): string =>
      formatProcessOutput({ code: null, signal: null, stdout, stderr })

    const armIdleTimer = (): void => {
      if (idleTimeoutMs <= 0) return
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        terminate()
        settle(() =>
          reject(
            new UpdateProcessError(
              `安装命令 ${formatDuration(idleTimeoutMs)} 没有任何输出，已终止（可能正在低速下载上百 MB 的依赖）`,
              'idle-timeout',
              collected(),
            ),
          ),
        )
      }, idleTimeoutMs)
      idleTimer.unref?.()
    }

    if (timeoutMs > 0) {
      hardTimer = setTimeout(() => {
        terminate()
        settle(() =>
          reject(
            new UpdateProcessError(
              `安装命令超过 ${formatDuration(timeoutMs)} 上限，已终止`,
              'timeout',
              collected(),
            ),
          ),
        )
      }, timeoutMs)
      hardTimer.unref?.()
    }

    if (signal) {
      const onAbort = (): void => {
        terminate()
        settle(() => reject(new UpdateProcessError('更新已取消', 'cancelled', collected())))
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    armIdleTimer()

    child.stdout?.on('data', (chunk) => {
      const text = String(chunk)
      stdout += text
      armIdleTimer()
      onOutput?.(text)
    })
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk)
      stderr += text
      armIdleTimer()
      onOutput?.(text)
    })

    child.on('error', (err) => settle(() => reject(err)))
    // 用 close 而不是 exit：exit 触发时 stdout 可能还没读完。
    child.on('close', (code, signal) => settle(() => resolve({ code, signal, stdout, stderr })))
  })
}

/**
 * 执行全局安装命令。失败时把命令输出带进错误信息：包管理器常把真正的原因
 * （解析失败、冷却期拦截、权限不足）写在 stdout/stderr 里，丢掉就只剩一个退出码。
 */
export async function installGlobalPackage(
  cmd: string,
  args: string[],
  options: RunProcessOptions = {},
): Promise<void> {
  const outcome = await runProcess(cmd, args, options)
  const output = formatProcessOutput(outcome)
  if (outcome.code === 0) {
    log().info('global install finished', { cmd, args, output })
    return
  }
  const reason = outcome.code ?? outcome.signal ?? 'unknown'
  throw new Error(`${cmd} exited with ${reason}${output ? `: ${output}` : ''}`)
}

function formatProcessOutput(outcome: ProcessOutcome): string {
  const text = [outcome.stdout, outcome.stderr]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n')
  if (!text) return ''
  const limit = 800
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** 版本号来自远端仓库，先做白名单校验再拼进安装参数。 */
function sanitizeVersionSpec(version: string): string {
  const trimmed = version.trim()
  if (!trimmed) return LATEST_SPEC
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(trimmed)) return LATEST_SPEC
  return trimmed
}

function isConcreteVersion(value: string): boolean {
  return parseVersion(value) !== null
}

function omitError(metadata?: Record<string, string>): Record<string, string> | undefined {
  if (!metadata || metadata.error === undefined) return metadata
  const { error: _error, ...rest } = metadata
  return rest
}

/** 等待若干毫秒。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** 从环境变量读超时阈值；非法或缺省时回落到默认值，`0` 表示禁用该看门狗。 */
export function readTimeoutFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return parsed
}

/** 人类可读的时长文案（用于超时与已用时）。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 秒'
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`
}

/** 拼出「装指定版本」的完整命令，供界面展示与错误提示复用。 */
export function describeInstallCommand(version: string): string {
  return planInstallCommand(version).text
}

/**
 * pnpm 的 24 小时冷却期（minimumReleaseAge）会拦截刚发布的版本。
 * 默认不放行（沿用既有立场：失败要可见），但必须把原因讲清楚并给出出路。
 */
export function isReleaseAgeBlocked(message: string): boolean {
  const lower = message.toLowerCase()
  return lower.includes('minimumreleaseage') || lower.includes('minimum release age')
}

/** 冷却期场景下给用户的可执行指引。 */
export function releaseAgeGuidance(version: string): string {
  const install = resolveGlobalInstallCommand(process.env, process.argv, version)
  const allow = install.cmd === 'pnpm' ? ' --config.minimum-release-age=0' : ''
  const command = [install.cmd, ...install.args].join(' ') + allow
  return `版本 ${version} 刚发布，处于包管理器的冷却期保护窗口内（默认 24 小时）。可等待冷却期结束后重试，或在终端显式放行：${command}`
}

/** 把安装异常翻译成用户能看懂、并且知道下一步该做什么的文案。 */
export function describeUpdateError(err: unknown, version: string): string {
  if (err instanceof UpdateProcessError) {
    if (err.reason === 'cancelled') return '更新已取消'
    if (err.reason === 'idle-timeout') {
      return `${err.message}。可在终端手动执行：${describeInstallCommand(version)}`
    }
    if (err.reason === 'timeout') {
      return `${err.message}。可在终端手动执行：${describeInstallCommand(version)}`
    }
    return err.message
  }
  const message = err instanceof Error ? err.message : String(err)
  if (isReleaseAgeBlocked(message)) return releaseAgeGuidance(version)
  return message
}
