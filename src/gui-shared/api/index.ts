import type { ProjectListItem, WorktreeMeta } from './project.js'
import { notifyUnauthorized, withAuthHeaders } from './auth.js'

/**
 * 统一注入配对令牌头并在 401 时回调的 fetch 封装。request() 与各处裸 fetch
 * 都走它，确保桌面/移动端请求携带 `x-yorz-pair-token`，未授权时触发 onUnauthorized。
 */
async function authedFetch(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(path, withAuthHeaders(init))
  if (res.status === 401) notifyUnauthorized()
  return res
}

export type SpecType = 'feat' | 'refct' | 'fix'

export type SpecStage = 'plan' | 'tasks' | 'execute' | 'done'

export interface SpecListItem {
  id: string
  title: string
  stage: SpecStage
  updated_at: string
  summary: string
  mtime: number
}

export interface SpecDetail {
  id: string
  frontmatter: {
    stage: SpecStage
    last_action: string
    updated_at: string
    summary: string
  }
  body: string
  mtime: number
}

export interface CreateSpecBody {
  type: SpecType
  title?: string
  summary?: string
  requirement?: string
  draftId?: string
  /**
   * Project holding the draft attachments when it differs from the project
   * receiving the spec — i.e. the worktree flow, where the upload happened in
   * the main project before the worktree existed.
   */
  draftProjectId?: string
}

export type AttachmentKind = 'image' | 'pdf' | 'text' | 'file'

export interface AttachmentMeta {
  storedName: string
  name: string
  size: number
  mime: string
  kind: AttachmentKind
}

export interface AnnotationBody {
  sectionPath: string
  quote: string
  note: string
}

export interface QuestionAnswerBody {
  questionId?: string
  questionText: string
  selectedOptionLabel?: string
  note?: string
}

export interface QuestionAnswersBody {
  answers: QuestionAnswerBody[]
  freeformAnnotations: AnnotationBody[]
}

export type AppendItemKind = 'feat' | 'refct' | 'fix'

export interface AppendItemBody {
  kind: AppendItemKind
  description: string
  sectionPath?: string
  quote?: string
}

export type GitOpsAction = 'commit' | 'discard' | 'stash'

export interface GitChange {
  path: string
  index: string
  worktree: string
  status: string
  renamedFrom?: string
}

export interface FileDiff {
  path: string
  /** Unified diff text; empty for binary files or when nothing differs. */
  patch: string
  binary: boolean
  truncated: boolean
}

export interface GitCommit {
  sha: string
  subject: string
  authorName: string
  authorEmail: string
  committedAt: string
}

export interface GitHistoryPage {
  commits: GitCommit[]
  nextCursor: number | null
}

export interface GitCommitFile {
  path: string
  status: string
  renamedFrom?: string
}

export interface GitBranchState {
  current: string
  /** Local branches only — the only valid checkout targets. */
  branches: string[]
  /** Remote-tracking branches (`origin/x`); merge sources only. */
  remoteBranches: string[]
}

export interface CreateWorktreeBody {
  specSlug: string
  branch?: string
}

export interface CreateWorktreeResponse {
  id: string
  name: string
  path: string
  lastActivityAt: string | null
  worktree: WorktreeMeta
  branch: string
  baseRef: string
}

export interface MergeWorktreeBody {
  commitMessage?: string
}

export type MergeWorktreeResponse =
  | { status: 'merged'; mainProjectId: string; mergeCommit: string }
  | {
      status: 'conflict'
      mainProjectId: string
      conflictSpecId: string
      conflictSpecPath: string
      conflictFiles: string[]
    }

// `kind` is open: 'inherit', a builtin id, or any `customAgents[].id`.
export interface AgentConfig {
  kind: string
  model?: string
  reasoningEffort?: string
}

export interface CommandDef {
  id: string
  name: string
  cli: string
  createdAt: number
}

export type CommandRunStatus = 'running' | 'exited' | 'killed' | 'failed'

export interface CommandRun {
  runId: string
  commandId: string
  name: string
  cli: string
  pid: number
  status: CommandRunStatus
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  signal?: string | null
  /** POSIX path relative to the project root — pasteable into an agent prompt. */
  logFile: string
}

export interface CommandOutputSlice {
  offset: number
  text: string
  size: number
  truncated: boolean
}

export interface ProjectConfig {
  version: 1
  agent: AgentConfig
  specsDir: string
  /**
   * Managed by the command routes, not by the config dialog. Kept on the type
   * so a round-trip through this object cannot silently drop it.
   */
  commands: CommandDef[]
  /**
   * Project-scoped slash commands, managed by their own routes for the same
   * reason as `commands`.
   */
  customInstructions: CustomInstruction[]
}

export interface GlobalConfig {
  agent: {
    // Open string: a builtin id or any global `customAgents[].id`.
    defaultKind: string
    model?: string
    reasoningEffort?: string
  }
  notifications: {
    sessionEnd: {
      banner: boolean
      sound: boolean
    }
    push: {
      enabled: boolean
    }
  }
  shortcuts: Partial<
    Record<
      'newSpec' | 'toggleSpecDetailFullscreen' | 'projectSettings' | 'globalSettings',
      string | null
    >
  >
  power: {
    inhibitWhenRunning: 'system-default' | 'prevent-display-sleep' | 'keep-system-awake'
  }
  appearance: {
    themeMode: 'system' | 'light' | 'dark'
    themeName: 'terminal' | 'graphite' | 'paper'
    language: 'zh-CN' | 'en'
  }
  customInstructions: CustomInstruction[]
}

/** 浏览器 `PushSubscription.toJSON()` 的结构，POST 给服务端保存。 */
export interface PushSubscriptionPayload {
  endpoint: string
  expirationTime?: number | null
  keys: { p256dh: string; auth: string }
}

export interface CustomInstruction {
  id: string
  name: string
  description: string
  /** Appended on send, hidden from the composer and the chat bubble. */
  hiddenPrompt: string
  prefill: string
  createdAt: number
}

export interface FileCompletionResult {
  items: string[]
}

// Open agent id — a builtin id or any configured external agent id.
export type AgentKind = string

export interface AgentCapabilities {
  listSessions: boolean
  getMessages: boolean
  usageStatus: boolean
}

/** Mirror of the service `AgentDescriptor` — the GUI's single source for the
 *  agent dropdown (builtin + external), fetched from `GET /agents`. */
export interface AgentDescriptor {
  id: AgentKind
  displayName: string
  source: 'builtin' | 'external'
  capabilities: AgentCapabilities
}

export interface AgentOption {
  id: string
  displayName: string
}

export interface AgentModelOption extends AgentOption {
  reasoningEfforts: AgentOption[]
}

export interface AgentModelCatalog {
  models: AgentModelOption[]
  defaultReasoningEfforts: AgentOption[]
}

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

/** opencode v2 运行时的来源分级（与服务端一致）。 */
export type OpencodeV2RuntimeSource =
  | 'env'
  | 'packaged'
  | 'packaged-platform'
  | 'desktop'
  | 'path'
  | 'none'

/** opencode v2 运行时的状态（服务端探测 + 按需安装进度）。 */
export interface OpencodeV2RuntimeStatus {
  /** 是否找到可用的 opencode v2 可执行文件。 */
  available: boolean
  /** 命中的是哪一级候选；一个都没找到时为 `none`。 */
  source: OpencodeV2RuntimeSource
  /** 命中的可执行文件路径。 */
  cli?: string
  /** 按需安装命令：可整行复制到终端。 */
  installCommand: string
  /** 正在安装时为 true。 */
  installing: boolean
  /** 最近的安装输出。 */
  log: string
  /** 最近的失败原因。 */
  error?: string
}

export type AgentContextKind = 'recommended_plugins' | 'agents_instructions' | 'environment_context'

export interface SessionInfo {
  id: string
  title: string
  kind: AgentKind
  createdAt: number
  updatedAt: number
  specId?: string
  groupId?: string
  /** A turn is currently in flight for this session (transient list state). */
  running?: boolean
}

export interface AgentUsageWindow {
  key: string
  label: string
  utilization: number | null
  resetsAt: string | null
}

export interface AgentUsageStatus {
  kind: AgentKind
  status: 'available' | 'unavailable' | 'error'
  checkedAt: number
  source?: 'native-sdk' | 'private-api' | 'local-snapshot' | 'external-cli'
  subscriptionType?: string | null
  rateLimitsAvailable?: boolean
  windows?: AgentUsageWindow[]
  message?: string
}

export type MessagePart =
  | { type: 'text'; text: string; contextKind?: AgentContextKind }
  | { type: 'tool-use'; name: string; input: unknown }
  | { type: 'tool-result'; text: string }
  /** Image produced by the model or a tool; `data` is a `data:` or `http(s)` URL. */
  | { type: 'image'; data: string; mime: string; alt?: string }

export interface SessionMessage {
  role: 'user' | 'assistant'
  parts: MessagePart[]
  ts?: number
}

/**
 * One session's slice of a spec's aggregated transcript, oldest session first.
 * `kind` / `createdAt` label the divider drawn between two sessions.
 */
export interface SpecSessionMessages {
  sessionId: string
  kind: AgentKind
  createdAt: number
  messages: SessionMessage[]
}

function projectBase(pid: string): string {
  return `/api/projects/${encodeURIComponent(pid)}`
}

async function extractErrorDetail(res: Response): Promise<string> {
  const text = await res.text()
  if (!text) return ''
  try {
    const body = JSON.parse(text) as { error?: string }
    return body.error ?? text
  } catch {
    return text
  }
}

export interface FsListEntry {
  name: string
  path: string
}

/** `GET /api/fs/list` 的响应；`sep` 是平台分隔符，前端拼路径必须用它而非硬编码 `/`。 */
export interface FsListResult {
  path: string
  parent: string | null
  sep: string
  /** 服务端用户主目录；win32 缺省落点是盘符层，没有它「主目录」就没有入口。 */
  home: string
  entries: FsListEntry[]
  truncated: boolean
}

export type AddProjectOutcome =
  | { ok: true; project: ProjectListItem }
  | { ok: false; needGitInit: true; path: string }

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await authedFetch(path, init)
  if (!res.ok) {
    const detail = await extractErrorDetail(res)
    throw new Error(`${res.status} ${detail || res.statusText}`)
  }
  return res.json() as Promise<T>
}

export const api = {
  listSpecs: (pid: string) => request<SpecListItem[]>(`${projectBase(pid)}/specs`),
  getSpec: (pid: string, id: string) =>
    request<SpecDetail>(`${projectBase(pid)}/specs/${encodeURIComponent(id)}`),
  deleteSpec: (pid: string, id: string) =>
    request<{ ok: true }>(`${projectBase(pid)}/specs/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  setStage: (pid: string, id: string, stage: SpecStage) =>
    request<{ ok: true }>(`${projectBase(pid)}/specs/${encodeURIComponent(id)}/stage`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage }),
    }),
  createSpec: (
    pid: string,
    body: CreateSpecBody,
  ): Promise<
    { id: string; path: string; draft?: false } | { runId: string; sessionId: string; draft: true }
  > =>
    authedFetch(`${projectBase(pid)}/specs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (res) => {
      if (!res.ok) {
        const detail = await extractErrorDetail(res)
        throw new Error(`${res.status} ${detail || res.statusText}`)
      }
      return res.json()
    }),
  appendAnnotation: (pid: string, id: string, body: AnnotationBody) =>
    request<{ ok: true }>(`${projectBase(pid)}/specs/${encodeURIComponent(id)}/inputs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'annotate', ...body }),
    }),
  submitQuestionAnswers: (pid: string, id: string, body: QuestionAnswersBody) =>
    request<{ ok: true }>(`${projectBase(pid)}/specs/${encodeURIComponent(id)}/questions/answers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  runAgent: (pid: string, id: string) =>
    request<{ runId: string; sessionId: string }>(
      `${projectBase(pid)}/specs/${encodeURIComponent(id)}/run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    ),
  // `busy` means the item was saved but no round was dispatched: the spec
  // already had a session running, and two agents must not edit one spec.md.
  appendItem: (pid: string, id: string, body: AppendItemBody) =>
    request<{
      ok: true
      runId?: string
      sessionId?: string
      busy?: boolean
      /** The `/yorz-spec …` line to paint as the round's user bubble (optimistic). */
      commandLine?: string
      /** The round session's agent kind, for the optimistic divider. */
      kind?: AgentKind
    }>(`${projectBase(pid)}/specs/${encodeURIComponent(id)}/appends`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  explain: (pid: string, id: string, text: string) =>
    request<{ runId: string; sessionId: string }>(
      `${projectBase(pid)}/specs/${encodeURIComponent(id)}/explain`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      },
    ),
  gitOp: (pid: string, id: string, action: GitOpsAction) =>
    request<{ runId: string; sessionId: string }>(
      `${projectBase(pid)}/specs/${encodeURIComponent(id)}/git`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      },
    ),
  getProjectChanges: (pid: string) =>
    request<{ changes: GitChange[] }>(`${projectBase(pid)}/git/changes`),
  getFileDiff: (pid: string, path: string) =>
    request<FileDiff>(`${projectBase(pid)}/git/diff?path=${encodeURIComponent(path)}`),
  getGitHistory: (pid: string, query = '', cursor?: number) => {
    const params = new URLSearchParams()
    if (query.trim()) params.set('q', query.trim())
    if (cursor !== undefined) params.set('cursor', String(cursor))
    const suffix = params.size ? `?${params.toString()}` : ''
    return request<GitHistoryPage>(`${projectBase(pid)}/git/history${suffix}`)
  },
  getGitCommitFiles: (pid: string, sha: string) =>
    request<{ files: GitCommitFile[] }>(
      `${projectBase(pid)}/git/history/${encodeURIComponent(sha)}/files`,
    ),
  getGitCommitFileDiff: (pid: string, sha: string, path: string) =>
    request<FileDiff>(
      `${projectBase(pid)}/git/history/${encodeURIComponent(sha)}/diff?path=${encodeURIComponent(path)}`,
    ),
  getGitBranches: (pid: string) => request<GitBranchState>(`${projectBase(pid)}/git/branches`),
  checkoutGitBranch: (pid: string, branch: string) =>
    request<{ ok: true; current: string }>(`${projectBase(pid)}/git/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch }),
    }),
  createGitBranch: (pid: string, name: string) =>
    request<{ ok: true; current: string }>(`${projectBase(pid)}/git/create-branch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  gitFetch: (pid: string) =>
    request<{ ok: true }>(`${projectBase(pid)}/git/fetch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
  mergeGitBranch: (pid: string, branch: string) =>
    request<{ ok: true; current: string; merged: string; alreadyUpToDate: boolean }>(
      `${projectBase(pid)}/git/merge`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ branch }),
      },
    ),
  projectCommit: (pid: string, body: { message: string; paths: string[] }) =>
    request<{ commit: string }>(`${projectBase(pid)}/git/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  projectDiscard: (pid: string, body: { paths: string[] }) =>
    request<{ ok: true }>(`${projectBase(pid)}/git/discard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  projectPush: (pid: string) =>
    request<{ ok: true; branch: string; createdUpstream: boolean }>(
      `${projectBase(pid)}/git/push`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    ),
  projectPull: (pid: string) =>
    request<{ ok: true; branch: string; updated: boolean }>(`${projectBase(pid)}/git/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  getDebug: (pid: string, id: string) =>
    request<{ exists: boolean; text: string }>(
      `${projectBase(pid)}/specs/${encodeURIComponent(id)}/debug`,
    ),
  listProjects: () => request<ProjectListItem[]>('/api/projects'),
  /**
   * 列举本地目录，供添加项目时的目录选择器使用。
   *
   * @param path 目标目录绝对路径；`undefined` 回落到用户主目录，空串在 Windows 上表示盘符列表层。
   * @param showHidden 是否纳入点号开头的隐藏目录。
   */
  listDirs: (path?: string, showHidden?: boolean) => {
    const params = new URLSearchParams()
    if (path !== undefined) params.set('path', path)
    if (showHidden) params.set('showHidden', '1')
    const qs = params.toString()
    return request<FsListResult>(`/api/fs/list${qs ? `?${qs}` : ''}`)
  },
  /**
   * 在指定父目录下新建单层目录，供目录选择器的「新建文件夹」使用。
   *
   * @param parent 父目录绝对路径。
   * @param name 新目录名（单层，不含分隔符）。
   * @returns 新目录的归一化绝对路径；非 2xx 抛错，由调用方渲染 inline 提示。
   */
  createDir: (parent: string, name: string) =>
    request<{ path: string }>('/api/fs/mkdir', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parent, name }),
    }),
  /**
   * 添加项目，语义与 CLI `yorz add` 对齐。
   *
   * 目标不是 git 仓库时后端返回 409：这里转成 `{ ok: false, needGitInit: true }`
   * 而非抛错，由调用方弹二次确认后带 `gitInit: true` 重试。
   */
  addProject: async (path: string, opts?: { gitInit?: boolean }): Promise<AddProjectOutcome> => {
    const res = await authedFetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, ...(opts?.gitInit ? { gitInit: true } : {}) }),
    })
    if (res.status === 409) {
      const body = (await res.json()) as { needGitInit?: boolean; path?: string }
      if (body.needGitInit) return { ok: false, needGitInit: true, path: body.path ?? path }
    }
    if (!res.ok) {
      const detail = await extractErrorDetail(res)
      throw new Error(`${res.status} ${detail || res.statusText}`)
    }
    return { ok: true, project: (await res.json()) as ProjectListItem }
  },
  listSystemNotifications: () => request<SystemNotification[]>('/api/system-notifications'),
  deleteSystemNotification: (id: string) =>
    request<{ ok: true }>(`/api/system-notifications/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  updateSystemNotification: (id: string) =>
    request<SystemNotification>(`/api/system-notifications/${encodeURIComponent(id)}/update`, {
      method: 'POST',
    }),
  cancelSystemNotification: (id: string) =>
    request<SystemNotification>(`/api/system-notifications/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    }),
  restartSystemNotification: (id: string) =>
    request<SystemNotification>(`/api/system-notifications/${encodeURIComponent(id)}/restart`, {
      method: 'POST',
    }),
  getOpencodeV2Runtime: () => request<OpencodeV2RuntimeStatus>('/api/agent-runtime/opencode-v2'),
  installOpencodeV2Runtime: () =>
    request<{ started: boolean }>('/api/agent-runtime/opencode-v2/install', { method: 'POST' }),
  removeProject: (id: string) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  removeProjectWithFiles: (id: string) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}?deleteFiles=true`, {
      method: 'DELETE',
    }),
  createWorktree: (projectId: string, body: CreateWorktreeBody) =>
    request<CreateWorktreeResponse>(`/api/projects/${encodeURIComponent(projectId)}/worktrees`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  mergeWorktreeToMain: (projectId: string, body: MergeWorktreeBody) =>
    request<MergeWorktreeResponse>(`/api/projects/${encodeURIComponent(projectId)}/merge-main`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  getProjectConfig: (pid: string) =>
    request<ProjectConfig>(`/api/projects/${encodeURIComponent(pid)}/config`),
  updateProjectConfig: (pid: string, body: { agent: AgentConfig; specsDir: string }) =>
    request<{ ok: true; config: ProjectConfig }>(
      `/api/projects/${encodeURIComponent(pid)}/config`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    ),
  getProjectCustomInstructions: (pid: string) =>
    request<{ customInstructions: CustomInstruction[] }>(
      `/api/projects/${encodeURIComponent(pid)}/custom-instructions`,
    ),
  updateProjectCustomInstructions: (pid: string, customInstructions: CustomInstruction[]) =>
    request<{ ok: true; customInstructions: CustomInstruction[] }>(
      `/api/projects/${encodeURIComponent(pid)}/custom-instructions`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ customInstructions }),
      },
    ),
  // ---- pairing ----
  /** 可信端（持主令牌）签发一次性配对码，供手机扫码/手输换设备令牌。 */
  getPairingCode: () => request<{ code: string; expiresAt: number }>('/api/pairing/code'),
  /** 手机端以配对码换取设备令牌（放行清单，无需令牌）。 */
  claimPairing: (code: string) =>
    request<{ token: string }>('/api/pairing/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    }),
  // ---- web push ----
  getVapidPublicKey: () => request<{ publicKey: string }>('/api/push/vapid-public-key'),
  savePushSubscription: (sub: PushSubscriptionPayload) =>
    request<{ ok: true }>('/api/push/subscriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sub),
    }),
  deletePushSubscription: (endpoint: string) =>
    request<{ ok: true; removed: boolean }>('/api/push/subscriptions', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    }),
  getGlobalConfig: () => request<GlobalConfig>('/api/global-config'),
  /** Project-independent roster (builtin + global `customAgents`) for the global default. */
  listGlobalAgents: () => request<AgentDescriptor[]>('/api/agents'),
  listGlobalAgentModels: (kind: AgentKind) =>
    request<AgentModelCatalog>(`/api/agents/${encodeURIComponent(kind)}/models`),
  updateGlobalConfig: (body: GlobalConfig) =>
    request<{ ok: true; config: GlobalConfig }>('/api/global-config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  createDraft: (pid: string) =>
    request<{ draftId: string }>(`${projectBase(pid)}/spec-drafts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  uploadAttachment: async (pid: string, draftId: string, file: File): Promise<AttachmentMeta> => {
    const fd = new FormData()
    fd.append('file', file, file.name)
    const res = await authedFetch(
      `${projectBase(pid)}/spec-drafts/${encodeURIComponent(draftId)}/attachments`,
      {
        method: 'POST',
        body: fd,
      },
    )
    if (!res.ok) {
      const detail = await extractErrorDetail(res)
      throw new Error(`${res.status} ${detail || res.statusText}`)
    }
    return res.json() as Promise<AttachmentMeta>
  },
  deleteAttachment: (pid: string, draftId: string, storedName: string) =>
    request<{ ok: true }>(
      `${projectBase(pid)}/spec-drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(storedName)}`,
      { method: 'DELETE' },
    ),
  renameAttachment: (pid: string, draftId: string, storedName: string, name: string) =>
    request<AttachmentMeta>(
      `${projectBase(pid)}/spec-drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(storedName)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      },
    ),
  draftAttachmentUrl: (pid: string, draftId: string, storedName: string): string =>
    `${projectBase(pid)}/spec-drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(storedName)}`,
  chatAttachmentUrl: (pid: string, draftId: string, storedName: string): string =>
    `${projectBase(pid)}/chat-attachments/${encodeURIComponent(draftId)}/${encodeURIComponent(storedName)}`,
  specAttachmentUrl: (pid: string, specId: string, name: string): string =>
    `${projectBase(pid)}/specs/${encodeURIComponent(specId)}/attachments/${encodeURIComponent(name)}`,
  listFiles: (pid: string, query: string, limit = 50) =>
    request<FileCompletionResult>(
      `${projectBase(pid)}/files?query=${encodeURIComponent(query)}&limit=${limit}`,
    ),
  listSessions: (pid: string) => request<SessionInfo[]>(`${projectBase(pid)}/sessions`),
  listAgents: (pid: string) => request<AgentDescriptor[]>(`${projectBase(pid)}/agents`),
  listAgentModels: (pid: string, kind: AgentKind) =>
    request<AgentModelCatalog>(`${projectBase(pid)}/agents/${encodeURIComponent(kind)}/models`),
  getAgentUsageStatus: (pid: string) =>
    request<AgentUsageStatus>(`${projectBase(pid)}/agent-usage`),
  createSession: (
    pid: string,
    body: { title?: string; agentKind?: AgentKind; groupFromSessionId?: string } = {},
  ) =>
    request<{ sessionId: string; kind: AgentKind }>(`${projectBase(pid)}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  getSessionMessages: (pid: string, sid: string) =>
    request<SessionMessage[]>(`${projectBase(pid)}/sessions/${encodeURIComponent(sid)}/messages`),
  // Every round of a spec, merged in order — the Chat panel renders a spec's
  // sessions as a single grouped conversation.
  getSpecMessages: (pid: string, specId: string) =>
    request<SpecSessionMessages[]>(
      `${projectBase(pid)}/specs/${encodeURIComponent(specId)}/messages`,
    ),
  getSessionGroupMessages: (pid: string, groupId: string) =>
    request<SpecSessionMessages[]>(
      `${projectBase(pid)}/session-groups/${encodeURIComponent(groupId)}/messages`,
    ),
  sendSessionMessage: (pid: string, sid: string, prompt: string, draftId?: string) =>
    request<{ runId: string; sessionId: string }>(
      `${projectBase(pid)}/sessions/${encodeURIComponent(sid)}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(draftId ? { prompt, draftId } : { prompt }),
      },
    ),
  abortSession: (pid: string, sid: string) =>
    request<{ aborted: boolean }>(`${projectBase(pid)}/sessions/${encodeURIComponent(sid)}/abort`, {
      method: 'POST',
    }),
  // Read-only probe: `sessionId` is null when the spec has no session yet
  // (sessions are created lazily, on the first system round).
  getSpecSession: (pid: string, id: string) =>
    request<{ sessionId: string | null; kind: AgentKind | null; running: boolean }>(
      `${projectBase(pid)}/specs/${encodeURIComponent(id)}/session`,
    ),

  // ---- commands ----
  listCommands: (pid: string) => request<CommandDef[]>(`${projectBase(pid)}/commands`),
  createCommand: (pid: string, body: { name: string; cli: string }) =>
    request<CommandDef>(`${projectBase(pid)}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  deleteCommand: (pid: string, commandId: string) =>
    request<{ ok: true }>(`${projectBase(pid)}/commands/${encodeURIComponent(commandId)}`, {
      method: 'DELETE',
    }),
  listCommandRuns: (pid: string) => request<CommandRun[]>(`${projectBase(pid)}/command-runs`),
  getCommandRun: (pid: string, runId: string) =>
    request<CommandRun>(`${projectBase(pid)}/command-runs/${encodeURIComponent(runId)}`),
  runCommand: (pid: string, commandId: string) =>
    request<CommandRun>(`${projectBase(pid)}/command-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId }),
    }),
  readCommandOutput: (pid: string, runId: string, offset?: number) =>
    request<CommandOutputSlice>(
      `${projectBase(pid)}/command-runs/${encodeURIComponent(runId)}/output${
        offset === undefined ? '' : `?offset=${offset}`
      }`,
    ),
  stopCommandRun: (pid: string, runId: string) =>
    request<{ ok: true; run: CommandRun }>(
      `${projectBase(pid)}/command-runs/${encodeURIComponent(runId)}/stop`,
      { method: 'POST' },
    ),
  clearCommandRun: (pid: string, runId: string) =>
    request<{ ok: true }>(`${projectBase(pid)}/command-runs/${encodeURIComponent(runId)}`, {
      method: 'DELETE',
    }),
}
