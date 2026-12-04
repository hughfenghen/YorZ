import { getLogger } from '../logger.js'
import { installGlobalPackage, type RunProcessOptions } from '../system-notifications.js'
import {
  opencodeV2InstallCommand,
  OPENCODE_V2_PACKAGE,
  OPENCODE_V2_VERSION_RANGE,
} from './opencode-v2-install.js'
import { resolveOpenCodeV2CliWithSource, type OpencodeV2CliSource } from './opencode-v2-adapter.js'

/**
 * opencode v2 运行时的「按需安装」管理。
 *
 * ## 为什么不随包安装
 *
 * `@opencode/cli` 的平台包是**真二进制**（linux-x64 一个就 263 MB，还带一个
 * baseline 变体）。它以前挂在 `optionalDependencies` 里——optional 依赖是**默认要装**
 * 的（它的语义是「装失败不致命」，不是「不装」），而且 optional 是传递的：
 * optional 依赖的 optional 依赖照样装，所以那 526 MB 就跟着 YorZ 一起进了用户机器。
 *
 * 代价是每次 opencode 跨小版本发布（`^2.3.0` 漂到 2.4.x）都要整包重下那 263 MB——
 * 本机那次卡死正是 `@opencode/cli-linux-x64@2.4.4` 首次下载（当时 store 里只有 2.4.2）
 * 撞上 2 KB/s 的网络。而绝大多数用户其实已经在 PATH / 桌面版 / `OPENCODE_V2_CLI` 上有
 * 一份能用的 opencode v2（判定依据是 v2 服务端协议，不是 npm 包版本，见
 * `resolveOpenCodeV2Cli` 的候选链）。
 *
 * 所以现在把它改成「按需安装」：默认不随包带；用户真的缺运行时时，
 * 由 GUI 给出提示与一键安装入口。
 */

export { OPENCODE_V2_PACKAGE, OPENCODE_V2_VERSION_RANGE, opencodeV2InstallCommand }

const log = () => getLogger().child('agent-sdk')

/** opencode v2 运行时的探测结果。 */
export interface OpencodeV2RuntimeStatus {
  /** 是否找到可用的 opencode v2 可执行文件。 */
  available: boolean
  /** 命中的是哪一级候选；一个都没找到时为 `none`。 */
  source: OpencodeV2CliSource | 'none'
  /** 命中的可执行文件路径。 */
  cli?: string
  /** 按需安装命令：用户可以整行复制到终端执行。 */
  installCommand: string
  /** 正在安装时为 true。 */
  installing: boolean
  /** 最近的安装输出（安装进行中时可见）。 */
  log: string
  /** 最近的失败原因。 */
  error?: string
}

/** 探测 opencode v2 运行时的入参（测试可注入）。 */
export interface OpencodeV2RuntimeDeps {
  /** 探测可执行文件。 */
  detect?: () => Promise<{ file?: string; source: OpencodeV2CliSource } | undefined>
  /** 执行全局安装。 */
  install?: (cmd: string, args: string[], options: RunProcessOptions) => Promise<void>
}

/** 探测结果的缓存时长（毫秒）：探测要真的把候选跑一遍 `--version`，不能每次轮询都做。 */
const DETECT_CACHE_TTL_MS = 30_000

/** 探测 opencode v2 运行时是否可用。
 *
 * 命中候选链里的任意一个（且该候选可执行）即视为「有运行时」——
 * 界面据此决定要不要显示安装引导。
 *
 * @param deps 注入的探测实现（测试用）。
 * @param resolved 已探测好的结果（复用缓存时传入，避免重复跑 `--version`）。
 */
export async function detectOpencodeV2Runtime(
  deps: OpencodeV2RuntimeDeps = {},
  resolved?: { file?: string; source: OpencodeV2CliSource } | undefined,
): Promise<OpencodeV2RuntimeStatus> {
  const detect = deps.detect ?? defaultDetect
  const found = resolved ?? (await detect())
  return {
    available: Boolean(found?.file),
    source: found?.source ?? 'none',
    ...(found?.file ? { cli: found.file } : {}),
    installCommand: opencodeV2InstallCommand(),
    installing: false,
    log: '',
  }
}

async function defaultDetect(): Promise<
  | {
      file?: string
      source: OpencodeV2CliSource
    }
  | undefined
> {
  const resolved = await resolveOpenCodeV2CliWithSource()
  if (!resolved) return undefined
  return { file: resolved.file, source: resolved.source }
}

/**
 * opencode v2 运行时的安装管理器。
 *
 * 安装动辄几百 MB，必须后台跑：HTTP 请求不等它结束，界面靠轮询状态拿进度。
 */
export class OpencodeV2RuntimeManager {
  private installing = false
  private lastLog = ''
  private lastError: string | undefined
  private controller: AbortController | null = null
  /** 探测结果的短期缓存：探测要真的把候选跑一遍 `--version`，不能每次轮询都做。 */
  private cached?: { at: number; resolved?: { file?: string; source: OpencodeV2CliSource } }

  constructor(private readonly deps: OpencodeV2RuntimeDeps = {}) {}

  /** 当前状态（含安装进度）。 */
  async status(): Promise<OpencodeV2RuntimeStatus> {
    const detected = await detectOpencodeV2Runtime(this.deps, await this.cachedResolution())
    return {
      ...detected,
      installing: this.installing,
      log: this.lastLog,
      ...(this.lastError ? { error: this.lastError } : {}),
    }
  }

  /** 缓存命中就直接用；否则重新探测并写回缓存。 */
  private async cachedResolution(): Promise<
    { file?: string; source: OpencodeV2CliSource } | undefined
  > {
    const detect = this.deps.detect ?? defaultDetect
    const now = Date.now()
    if (this.cached && now - this.cached.at < DETECT_CACHE_TTL_MS) {
      return this.cached.resolved
    }
    const resolved = await detect()
    this.cached = { at: now, resolved }
    return resolved
  }

  /**
   * 开始按需安装。已经在装时直接返回（不拉起第二个包管理器进程）。
   *
   * @returns `started` 为 false 表示没启动（已在装 / 启动即失败）。
   */
  startInstall(): { started: boolean; error?: string } {
    if (this.installing) return { started: false, error: 'install already in progress' }
    const command = opencodeV2InstallCommand()
    const [cmd, ...args] = command.split(' ')
    if (!cmd) return { started: false, error: 'cannot resolve package manager' }

    this.installing = true
    this.lastLog = ''
    this.lastError = undefined
    // 装完可能多出一个候选（PATH 上的 opencode），缓存必须作废。
    this.cached = undefined
    const controller = new AbortController()
    this.controller = controller
    const install = this.deps.install ?? defaultInstall
    void install(cmd, args, {
      signal: controller.signal,
      onOutput: (text) => {
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed) log().info('opencode v2 install output', { line: trimmed })
        }
        this.lastLog = text.trim() || this.lastLog
      },
    })
      .then(() => {
        log().info('opencode v2 runtime installed', { command })
      })
      .catch((err: unknown) => {
        this.lastError = err instanceof Error ? err.message : String(err)
        log().warn('opencode v2 runtime install failed', { err })
      })
      .finally(() => {
        this.installing = false
        // 装完（或装失败）后重新探测：成功时 PATH 上会多出可执行文件。
        this.cached = undefined
        if (this.controller === controller) this.controller = null
      })
    return { started: true }
  }

  /** 服务退出时终止未完成的安装子进程，避免留下占着包管理器 store 锁的孤儿。 */
  dispose(): void {
    this.controller?.abort()
  }
}

function defaultInstall(cmd: string, args: string[], options: RunProcessOptions): Promise<void> {
  return installGlobalPackage(cmd, args, options)
}
