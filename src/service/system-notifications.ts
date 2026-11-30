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

export interface SystemNotificationCenterOptions {
  /**
   * 执行全局安装。参数是本次要安装的**具体版本**（通知里的 latestVersion），
   * 而不是 dist-tag：包管理器的冷却期策略只作用于 tag/范围解析。
   */
  runUpdate?: (version: string) => Promise<void>
  runRestart?: () => Promise<void>
  fetchLatestVersion?: () => Promise<string | null>
  /** 读取当前 PATH 上 yorz 的实际版本，用于安装后的结果校验。 */
  readInstalledVersion?: () => Promise<string | null>
}

type Listener = () => void

const VERSION_NOTIFICATION_ID = 'version-update'
export const VERSION_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000

const log = () => getLogger().child('system-notifications')

export class SystemNotificationCenter {
  private items = new Map<string, SystemNotification>()
  private listeners = new Set<Listener>()
  private timer: ReturnType<typeof setInterval> | null = null
  private checking = false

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

  async update(id: string): Promise<SystemNotification> {
    const item = this.requireVersionNotification(id)
    this.setAction(item.id, 'updating')
    try {
      // 装具体版本而不是 @yorz/cli@latest：pnpm 的 minimumReleaseAge（默认 24 小时）
      // 会把刚发布的版本静默降级成旧版本，而退出码仍是 0。
      const target = item.metadata?.latestVersion?.trim() || LATEST_SPEC
      await (this.opts.runUpdate ?? defaultRunUpdate)(target)
      await this.verifyInstalledVersion(target)
      return this.setAction(item.id, 'restart-ready')
    } catch (err) {
      const current = this.requireVersionNotification(id)
      const next = {
        ...current,
        action: 'update-available' as const,
        updatedAt: Date.now(),
        metadata: {
          ...(current.metadata ?? {}),
          error: err instanceof Error ? err.message : String(err),
        },
      }
      this.items.set(id, next)
      this.emit()
      throw err
    }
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

  private setAction(id: string, action: SystemNotificationAction): SystemNotification {
    const item = this.requireVersionNotification(id)
    // 开始新一轮更新时清掉上一轮的失败原因，避免成功后 GUI 仍显示旧错误。
    const metadata = action === 'updating' ? omitError(item.metadata) : item.metadata
    const next = { ...item, action, updatedAt: Date.now(), metadata }
    this.items.set(id, next)
    this.emit()
    return next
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
): GlobalInstallCommand {
  const envManager = detectPackageManager([env.npm_config_user_agent, env.npm_execpath])
  const manager = envManager ?? detectPackageManager([env.NODE_PATH, ...argv]) ?? 'npm'
  const spec = `@yorz/cli@${sanitizeVersionSpec(version)}`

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

function defaultRunUpdate(version: string): Promise<void> {
  const install = resolveGlobalInstallCommand(process.env, process.argv, version)
  log().info('running global install', { cmd: install.cmd, args: install.args })
  return installGlobalPackage(install.cmd, install.args)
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

/**
 * 执行外部命令并收集输出。安装/查询命令的输出要带回给用户看，
 * 所以这里用 pipe 而不是 ignore。
 */
function runProcess(
  cmd: string,
  args: string[],
  options: { shell?: boolean } = {},
): Promise<ProcessOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawnWithoutWindow(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.shell ? { shell: true } : {}),
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    // 用 close 而不是 exit：exit 触发时 stdout 可能还没读完。
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
}

/**
 * 执行全局安装命令。失败时把命令输出带进错误信息：包管理器常把真正的原因
 * （解析失败、冷却期拦截、权限不足）写在 stdout/stderr 里，丢掉就只剩一个退出码。
 */
export async function installGlobalPackage(cmd: string, args: string[]): Promise<void> {
  const outcome = await runProcess(cmd, args)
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
