import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve as resolvePath, sep } from 'node:path'
import { SpecStore } from './spec-store.js'
import { SpecWatcher } from './watcher.js'
import { AttachmentStore } from './attachment-store.js'
import { SessionManager } from './session-manager.js'
import { SessionStore } from './session-store.js'
import { createSessionEndNotifier } from './session-end-notifier.js'
import { getPowerInhibitController } from './power-inhibit.js'
import { getCommandManager, type CommandManager } from './command-manager.js'
import { scheduleChatDebugCleanup } from './chat-debug.js'
import {
  ensureSpecsDirExists,
  loadProjectConfig,
  resolveSpecsDir,
  type AgentConfig,
} from './project-config.js'
import {
  addProject,
  generateProjectId,
  loadGlobalConfig,
  prepareProjectDir,
  removeProject,
  resolveGlobalConfigPath,
  type GlobalAgentConfig,
  type GlobalAgentKind,
  type GlobalProjectEntry,
  type WorktreeMeta,
} from './global-config.js'
import { addProjectWithGit, type AddProjectWithGitResult } from './project-add.js'
import type { AgentKind, AgentRuntimeConfig } from './agent-sdk/types.js'

export interface ProjectInstance {
  id: string
  path: string
  /** Absolute path to the spec directory. */
  specsDir: string
  /** POSIX-style spec directory path relative to project root. */
  specsDirRelative: string
  store: SpecStore
  watcher: SpecWatcher
  sessions: SessionManager
  attachments: AttachmentStore
  /**
   * Process-level singleton, only referenced here. Deliberately NOT torn down
   * by close(): saving the project config triggers reload(), which discards
   * this instance, and that must not orphan running command processes.
   */
  commands: CommandManager
  /** Stop watchers + free resources. Idempotent. */
  close(): Promise<void>
}

export interface ProjectInstanceInput {
  id: string
  path: string
}

export interface ProjectListItem {
  id: string
  name: string
  path: string
  lastActivityAt: string | null
  worktree?: WorktreeMeta
  /** 该项目下是否有任意 session 任务正在运行（仅从已缓存实例读取，不触发 materialize）。 */
  running: boolean
}

export interface ProjectRegistryOptions {
  globalConfigPath?: string
}

interface CachedInstance {
  instance: ProjectInstance
  startPromise: Promise<void>
}

export class ProjectRegistry {
  private readonly globalConfigPath?: string
  private readonly cache = new Map<string, CachedInstance>()
  /**
   * 正在物化中的项目：id -> 实例 promise。
   *
   * 物化是异步的（要读配置、建 watcher），期间缓存里还没有这个 id；没有这张表
   * 的话并发请求会各自物化一份，缓存只留最后一个，其余的永远不会被 close()。
   */
  private readonly pending = new Map<string, Promise<ProjectInstance | null>>()
  /** 任一项目的会话 running 状态翻转时触发；由 server 接到 projects 列表变更总线。 */
  private sessionActivityListener?: () => void

  constructor(opts: ProjectRegistryOptions = {}) {
    this.globalConfigPath = opts.globalConfigPath
  }

  configPath(): string {
    return this.globalConfigPath ?? resolveGlobalConfigPath()
  }

  /**
   * 注册「某项目有会话 running 状态翻转」的监听器。后置设置：registry 先于
   * projectsBus 构造，两者之间不存在任何 materialize，故不会漏接已存在实例。
   */
  setSessionActivityListener(cb: () => void): void {
    this.sessionActivityListener = cb
  }

  async list(): Promise<ProjectListItem[]> {
    const config = await loadGlobalConfig(this.globalConfigPath)
    // running 只在最终 map 聚合，中间排序结构不含该字段。
    const items: Array<Omit<ProjectListItem, 'running'> & { sortKey: string }> = []
    for (const p of config.projects) {
      const name = basename(p.path)
      const fallback = await maxSpecUpdatedAt(p.path)
      const sortKey = p.lastActivityAt ?? fallback ?? ''
      const item: Omit<ProjectListItem, 'running'> & { sortKey: string } = {
        id: p.id,
        name,
        path: p.path,
        lastActivityAt: p.lastActivityAt,
        sortKey,
      }
      if (p.worktree) item.worktree = p.worktree
      items.push(item)
    }
    items.sort((a, b) => (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0))
    return items.map(({ id, name, path, lastActivityAt, worktree }) => {
      // 只读已缓存实例：未 materialize 的项目不可能有 running 会话，故一律 false，
      // 且绝不在这里触发 getOrCreate（否则列出侧栏会把所有项目的 watcher 全拉起）。
      const running = this.cache.get(id)?.instance.sessions.hasRunningSession() ?? false
      const out: ProjectListItem = { id, name, path, lastActivityAt, running }
      if (worktree) out.worktree = worktree
      return out
    })
  }

  async findEntry(id: string): Promise<GlobalProjectEntry | null> {
    const config = await loadGlobalConfig(this.globalConfigPath)
    return config.projects.find((p) => p.id === id) ?? null
  }

  /**
   * Lazily construct (and cache) the in-memory instance for a given project.
   *
   * 同 id 的并发请求必须共用**同一次**物化。物化要读配置、建 watcher、起
   * SessionManager（各自带一套 Agent 适配器），而缓存只在物化**结束后**才写入；
   * 并发请求各自物化就会造出多个项目实例，缓存只留最后一个，其余的既不会被
   * close()，它们拉起的 opencode 服务端也就成了停服后残留的进程。
   */
  async getOrCreate(id: string): Promise<ProjectInstance | null> {
    const cached = this.cache.get(id)
    if (cached) {
      await cached.startPromise
      return cached.instance
    }
    const inFlight = this.pending.get(id)
    if (inFlight) return inFlight
    const promise = this.materializeProject(id)
    this.pending.set(id, promise)
    try {
      return await promise
    } finally {
      if (this.pending.get(id) === promise) this.pending.delete(id)
    }
  }

  /** 物化一个项目（读配置 → 建实例 → 写入缓存）。 */
  private async materializeProject(id: string): Promise<ProjectInstance | null> {
    const entry = await this.findEntry(id)
    if (!entry) return null
    return this.materialize({ id: entry.id, path: entry.path })
  }

  async add(absPath: string): Promise<{ entry: GlobalProjectEntry; created: boolean }> {
    if (!isAbsolute(absPath)) throw new Error(`path must be absolute: ${absPath}`)
    const normalized = await prepareProjectDir(absPath)
    return await addProject(normalized, this.globalConfigPath)
  }

  /**
   * 与 CLI `yorz add` 语义对齐的添加：含 git 仓库检查 / `git init` / `.gitignore` 写入。
   *
   * @param absPath 项目目录绝对路径（调用方需先归一化）。
   * @param opts `gitInit` 为 true 时授权对非 git 目录自动执行 `git init`。
   * @returns 注册结果。
   * @throws {NeedGitInitError} 目标非 git 仓库且未授权 `git init`；此时无任何副作用。
   */
  async addWithGit(
    absPath: string,
    opts: { gitInit?: boolean } = {},
  ): Promise<AddProjectWithGitResult> {
    if (!isAbsolute(absPath)) throw new Error(`path must be absolute: ${absPath}`)
    return await addProjectWithGit({
      path: absPath,
      gitInit: opts.gitInit === true,
      ...(this.globalConfigPath !== undefined ? { globalConfigPath: this.globalConfigPath } : {}),
    })
  }

  async remove(id: string): Promise<boolean> {
    await this.release(id).catch(() => {
      // 保持 remove 的既有 best-effort 语义；调用方需要严格释放时应直接调用 release。
    })
    return await removeProject(id, this.globalConfigPath)
  }

  /**
   * 关闭并移除项目的缓存实例，但保留全局 registry 配置供失败恢复。
   *
   * @param id 要释放的项目 id。
   * @returns 缓存实例关闭完成后结束；关闭失败会原样抛出。
   */
  async release(id: string): Promise<void> {
    const cached = this.cache.get(id)
    if (!cached) return
    try {
      await cached.instance.close()
    } finally {
      this.cache.delete(id)
    }
  }

  /**
   * Drop the cached instance for a project so the next getOrCreate() rebuilds
   * SpecStore + watcher with the current project config. Used after the
   * project's `.yorz/config.json` changes (e.g. specsDir or agent override).
   */
  async reload(id: string): Promise<void> {
    await this.release(id).catch(() => {
      // best-effort
    })
  }

  /** Refresh effective Agent defaults for materialized projects after a global save. */
  async refreshAgentConfigs(): Promise<void> {
    const globalCfg = await loadGlobalConfig(this.globalConfigPath)
    await Promise.all(
      [...this.cache.values()].map(async ({ instance }) => {
        const projectCfg = await loadProjectConfig(instance.path)
        instance.sessions.updateDefaultAgent(
          resolveProjectAgentConfig(projectCfg.agent, globalCfg.agent),
        )
      }),
    )
  }

  async closeAll(): Promise<void> {
    const tasks: Array<Promise<void>> = []
    for (const c of this.cache.values()) {
      tasks.push(
        c.instance.close().catch(() => {
          // best-effort
        }),
      )
    }
    this.cache.clear()
    await Promise.all(tasks)
  }

  /** Test helper / explicit registration with a known id. */
  async registerExistingId(absPath: string): Promise<GlobalProjectEntry> {
    const id = generateProjectId(absPath)
    const cached = await this.add(absPath)
    return cached.entry ?? { id, path: absPath, addedAt: '', lastActivityAt: null }
  }

  private async materialize(input: ProjectInstanceInput): Promise<ProjectInstance> {
    const cfg = await loadProjectConfig(input.path)
    const globalCfg = await loadGlobalConfig(this.globalConfigPath)
    const specsDir = resolveSpecsDir(input.path, cfg)
    const specsDirRelative = posixRelative(input.path, specsDir)
    await ensureSpecsDirExists(specsDir)
    const watcher = new SpecWatcher({ cwd: input.path, specsDir })
    const store = new SpecStore({
      cwd: input.path,
      specsDir,
      onWrite: (path, mtime) => watcher.markSelfWrite(path, mtime),
    })
    const attachments = new AttachmentStore({ cwd: input.path })
    const sessionStore = new SessionStore(input.path)
    const notifySessionEnded = createSessionEndNotifier({
      globalConfigPath: this.globalConfigPath,
      projectName: basename(input.path),
    })
    const powerInhibit = getPowerInhibitController(this.globalConfigPath)
    const defaultAgent = resolveProjectAgentConfig(cfg.agent, globalCfg.agent)
    const sessions = new SessionManager(input.path, defaultAgent, sessionStore, {
      onSessionEnd: notifySessionEnded,
      ...(this.globalConfigPath !== undefined ? { globalConfigPath: this.globalConfigPath } : {}),
      onSessionStatusChange: (ev) => {
        powerInhibit.setSessionRunning(`${input.id}:${ev.sessionId}`, ev.running)
        // 会话 running 翻转「升维」为项目列表变更信号，驱动侧栏呼吸点刷新。
        this.sessionActivityListener?.()
      },
    })

    const commands = getCommandManager(input.path)
    const stopChatDebugCleanup = scheduleChatDebugCleanup(input.path)

    let closed = false
    const instance: ProjectInstance = {
      id: input.id,
      path: input.path,
      specsDir,
      specsDirRelative,
      store,
      watcher,
      sessions,
      attachments,
      commands,
      async close() {
        if (closed) return
        closed = true
        stopChatDebugCleanup()
        await watcher.close()
        await sessions.dispose().catch(() => {})
      },
    }

    const startPromise = (async () => {
      await store.ensureRoot()
      await attachments.ensureRoot()
      void attachments.cleanupExpired().catch(() => {})
      void commands.init().catch(() => {})
      await watcher.start()
    })()

    this.cache.set(input.id, { instance, startPromise })
    await startPromise
    return instance
  }
}

export function resolveProjectAgentKind(
  projectAgent: AgentConfig,
  globalDefault: GlobalAgentKind,
): AgentKind {
  // `kind` is open now: 'inherit' delegates to the global default, any other
  // non-empty value (builtin id or customAgents id) is returned verbatim and
  // resolved by the adapter registry (which falls back to claude on a miss).
  if (!projectAgent.kind || projectAgent.kind === 'inherit') return globalDefault
  return projectAgent.kind
}

export function resolveProjectAgentConfig(
  projectAgent: AgentConfig,
  globalAgent: GlobalAgentConfig,
): { kind: AgentKind } & AgentRuntimeConfig {
  if (!projectAgent.kind || projectAgent.kind === 'inherit') {
    return {
      kind: globalAgent.defaultKind,
      ...(globalAgent.model ? { model: globalAgent.model } : {}),
      ...(globalAgent.reasoningEffort ? { reasoningEffort: globalAgent.reasoningEffort } : {}),
    }
  }
  return {
    kind: projectAgent.kind,
    ...(projectAgent.model ? { model: projectAgent.model } : {}),
    ...(projectAgent.reasoningEffort ? { reasoningEffort: projectAgent.reasoningEffort } : {}),
  }
}

function basename(p: string): string {
  const parts = p.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

function posixRelative(from: string, to: string): string {
  return relative(resolvePath(from), to).split(sep).join('/')
}

async function maxSpecUpdatedAt(projectPath: string): Promise<string | null> {
  try {
    const cfg = await loadProjectConfig(projectPath)
    const specsDir = resolveSpecsDir(projectPath, cfg)
    if (!existsSync(specsDir)) return null
    // Reuse SpecStore.list() semantics: max(updated_at) among specs
    const store = new SpecStore({ cwd: projectPath, specsDir })
    const items = await store.list()
    if (items.length === 0) return null
    let best: string = ''
    for (const it of items) {
      if (it.updated_at && it.updated_at > best) best = it.updated_at
    }
    return best || null
  } catch {
    return null
  }
}
