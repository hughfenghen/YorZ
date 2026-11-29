import { readFile } from 'node:fs/promises'
import { resolve as resolvePath, sep as pathSep } from 'node:path'
import { execFileWithoutWindow } from './process.js'

export interface GitChange {
  path: string
  index: string
  worktree: string
  status: string
  renamedFrom?: string
}

export interface CommitOptions {
  message: string
  paths: string[]
}

export interface DiscardOptions {
  paths: string[]
}

export interface StashOptions {
  message: string
  paths: string[]
}

export interface FileDiff {
  path: string
  /** Unified diff text; empty when there is nothing to show (binary/no change). */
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
  /** Raw git-log position to resume from; null means the history is exhausted. */
  nextCursor: number | null
}

export interface GitCommitFile {
  path: string
  status: string
  renamedFrom?: string
}

export interface ListHistoryOptions {
  query?: string
  cursor?: number
}

export interface PartitionedPaths {
  tracked: string[]
  untracked: string[]
  renamed: Array<{ path: string; renamedFrom: string }>
}

export class GitError extends Error {
  readonly code: string
  readonly stderr: string

  constructor(code: string, message: string, stderr = '') {
    super(message)
    this.name = 'GitError'
    this.code = code
    this.stderr = stderr
  }
}

const STATUS_FROM_CODE: Record<string, GitChange['status']> = {
  ' M': 'M',
  'M ': 'M',
  MM: 'M',
  ' A': 'A',
  'A ': 'A',
  AM: 'A',
  ' D': 'D',
  'D ': 'D',
  ' R': 'R',
  'R ': 'R',
  '??': '??',
}

function classifyStatus(index: string, worktree: string): GitChange['status'] {
  const key = `${index}${worktree}`
  if (STATUS_FROM_CODE[key]) return STATUS_FROM_CODE[key]
  if (index === '?' && worktree === '?') return '??'
  if (worktree === 'M') return 'M'
  if (worktree === 'D') return 'D'
  if (index === 'A') return 'A'
  if (index === 'M') return 'M'
  if (index === 'D') return 'D'
  if (index === 'R') return 'R'
  return index === ' ' ? worktree : index
}

/** Reject obviously hostile paths before handing them to `git add`. */
export function assertSafeRelativePath(cwd: string, p: string): string {
  if (typeof p !== 'string' || p.length === 0) {
    throw new GitError('invalid_path', 'path must be a non-empty string')
  }
  if (p.startsWith('/')) {
    throw new GitError('invalid_path', `absolute path not allowed: ${p}`)
  }
  if (p.split(/[\\/]/).some((seg) => seg === '..')) {
    throw new GitError('invalid_path', `parent traversal not allowed: ${p}`)
  }
  const absolute = resolvePath(cwd, p)
  const cwdWithSep = cwd.endsWith(pathSep) ? cwd : `${cwd}${pathSep}`
  if (absolute !== cwd && !absolute.startsWith(cwdWithSep)) {
    throw new GitError('invalid_path', `path escapes cwd: ${p}`)
  }
  return p
}

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileWithoutWindow('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
    return { stdout: result.stdout, stderr: result.stderr }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string }
    if (e.code === 'ENOENT') {
      throw new GitError('git_missing', 'git not found on PATH')
    }
    throw new GitError('git_failed', `git ${args[0]} failed`, e.stderr ?? e.message)
  }
}

/**
 * Throwing form of `git` shared with WorktreeManager. Preserves the GitError
 * shape so callers can distinguish missing-git from execution failure.
 */
export async function runGitChecked(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return runGit(cwd, args)
}

/**
 * Non-throwing form for commands where a non-zero exit is meaningful state
 * (e.g. `git merge` conflicting). Returns the exit code along with stdout/stderr.
 */
export async function runGitRaw(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const result = await execFileWithoutWindow('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
    return { stdout: result.stdout, stderr: result.stderr, code: 0 }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stderr?: string
      stdout?: string
      code?: number | string
    }
    if (e.code === 'ENOENT') {
      throw new GitError('git_missing', 'git not found on PATH')
    }
    const code = typeof e.code === 'number' ? e.code : 1
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '', code }
  }
}

export async function listChanges(cwd: string): Promise<GitChange[]> {
  const { stdout } = await runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  return parsePorcelain(stdout)
}

function parsePorcelain(raw: string): GitChange[] {
  const out: GitChange[] = []
  if (!raw) return out
  // Records are NUL-terminated; rename entries are followed by an extra NUL-terminated origin path.
  const records = raw.split('\0')
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec) continue
    if (rec.length < 3) continue
    const index = rec[0]
    const worktree = rec[1]
    const path = rec.slice(3)
    const change: GitChange = {
      path,
      index,
      worktree,
      status: classifyStatus(index, worktree),
    }
    if (index === 'R' || worktree === 'R') {
      const from = records[i + 1] ?? ''
      change.renamedFrom = from
      i += 1
    }
    out.push(change)
  }
  return out
}

async function partitionPathsByStatus(cwd: string, paths: string[]): Promise<PartitionedPaths> {
  const all = await listChanges(cwd)
  const byPath = new Map(all.map((c) => [c.path, c]))
  const result: PartitionedPaths = { tracked: [], untracked: [], renamed: [] }
  for (const p of paths) {
    const change = byPath.get(p)
    if (!change) continue
    if (change.status === '??') {
      result.untracked.push(p)
    } else if (change.renamedFrom) {
      result.renamed.push({ path: p, renamedFrom: change.renamedFrom })
    } else {
      result.tracked.push(p)
    }
  }
  return result
}

/**
 * Narrow a selection down to the paths `git add` can actually match.
 *
 * `git add` resolves its pathspec against the worktree and the index, and a
 * pathspec matching neither aborts the *whole* call with
 * `fatal: pathspec '<p>' did not match any files` — one such path poisons every
 * other path in the same invocation. Two ordinary states hit that:
 *   - a staged deletion (`D `): the file is gone from the worktree and its index
 *     entry has already been removed;
 *   - the origin side of a staged rename (`R  old -> new`): `old` is likewise
 *     absent from both.
 * Both are recognisable by a blank porcelain worktree column — the path is
 * already fully staged, so there is nothing left to add. The commit below takes
 * the whole index anyway, so dropping them stages exactly the same tree.
 */
function pathsNeedingStage(changes: GitChange[], paths: string[]): string[] {
  const byPath = new Map(changes.map((c) => [c.path, c]))
  const out: string[] = []
  for (const p of paths) {
    const change = byPath.get(p)
    // `git status` omits both clean paths and stale selections. Neither has a
    // worktree change to stage, and passing a vanished path to `git add` would
    // abort the whole batch instead of committing the paths that still exist.
    if (!change) continue
    if (change.worktree === ' ') continue
    out.push(p)
  }
  return out
}

/**
 * Message for an empty index. It states the reason in English on purpose:
 * the wording is part of the machine-readable contract the GUI and the tests
 * match on, while git's own localized wording varies with the host locale.
 */
const NOTHING_TO_COMMIT_MESSAGE =
  'nothing to commit: selected paths have no staged changes — the file list is out of date, refresh and retry'

/**
 * Ask git whether the index holds anything that differs from HEAD.
 *
 * `git commit` reports the empty-index case with a localized, human-readable
 * message ("nothing to commit" in an English locale, "无文件要提交" in a Chinese
 * one), so its wording cannot be matched on: the very same failure reads
 * differently depending on the machine's locale, and a regex over it silently
 * stops recognising it. `git diff --cached --quiet` answers the same question
 * with an exit code — 0 = the index matches HEAD, so a commit would have
 * nothing to write; 1 = it differs.
 *
 * Any other exit code means the question could not be answered; the caller
 * must not read that as "nothing to commit".
 */
async function indexMatchesHead(cwd: string): Promise<boolean> {
  const res = await runGitRaw(cwd, [
    'diff',
    '--cached',
    '--quiet',
    '--no-ext-diff',
    '--no-textconv',
  ])
  return res.code === 0
}

export async function commit(cwd: string, opts: CommitOptions): Promise<{ commit: string }> {
  const message = opts.message?.trim() ?? ''
  if (!message) throw new GitError('invalid_message', 'commit message must not be empty')
  if (!Array.isArray(opts.paths) || opts.paths.length === 0) {
    throw new GitError('no_paths', 'commit requires at least one path')
  }
  for (const p of opts.paths) assertSafeRelativePath(cwd, p)

  // A rename's origin path is deliberately NOT staged here: `git mv` already put
  // both sides in the index, and `git add -- <old>` would abort on the pathspec.
  const toStage = pathsNeedingStage(await listChanges(cwd), opts.paths)

  // Stage first, then commit the index without a pathspec. A pathspec commit
  // (`git commit -- <paths>`) builds a temporary index, so a pre-commit hook
  // that rewrites files (e.g. a formatter) writes into that throwaway index:
  // after the commit the real index and the worktree disagree and the same file
  // shows up as both staged and unstaged with opposite diffs.
  if (toStage.length) await runGit(cwd, ['add', '--', ...toStage])

  // An empty index is not an infrastructure failure but an ordinary
  // stale-selection race: the panel's file list is a 1s poll snapshot, so a
  // path can be committed or reverted by an agent (or by a previous click)
  // between the snapshot and this call. Detect it through the exit code
  // instead of git's localized wording, and give it its own code and an
  // actionable message instead of "git commit failed".
  if (await indexMatchesHead(cwd)) {
    throw new GitError('nothing_to_commit', NOTHING_TO_COMMIT_MESSAGE)
  }

  const committed = await runGitRaw(cwd, ['commit', '-m', message])
  if (committed.code !== 0) {
    const detail = `${committed.stdout}\n${committed.stderr}`.trim()
    // A pre-commit hook can still empty the index (e.g. by resetting it),
    // which git reports as "nothing to commit"; re-ask the exit-code question
    // before blaming the commit itself.
    if (await indexMatchesHead(cwd)) {
      throw new GitError('nothing_to_commit', NOTHING_TO_COMMIT_MESSAGE, detail)
    }
    // Secondary signal for git states the exit code cannot express.
    if (/nothing (added )?to commit|no changes added to commit/i.test(detail)) {
      throw new GitError('nothing_to_commit', NOTHING_TO_COMMIT_MESSAGE, detail)
    }
    throw new GitError('git_failed', 'git commit failed', detail)
  }
  const { stdout } = await runGit(cwd, ['rev-parse', 'HEAD'])
  return { commit: stdout.trim() }
}

export async function discard(cwd: string, opts: DiscardOptions): Promise<void> {
  if (!Array.isArray(opts.paths) || opts.paths.length === 0) {
    throw new GitError('no_paths', 'discard requires at least one path')
  }
  for (const p of opts.paths) assertSafeRelativePath(cwd, p)

  const { tracked, untracked, renamed } = await partitionPathsByStatus(cwd, opts.paths)

  if (tracked.length) {
    await runGit(cwd, ['restore', '--staged', '--worktree', '--', ...tracked])
  }
  if (untracked.length) {
    await runGit(cwd, ['clean', '-fd', '--', ...untracked])
  }
  for (const r of renamed) {
    await runGitRaw(cwd, ['reset', '-q', 'HEAD', '--', r.renamedFrom, r.path])
    await runGit(cwd, ['restore', '--worktree', '--', r.renamedFrom])
    await runGit(cwd, ['clean', '-fd', '--', r.path])
  }
}

/** Patches larger than this are cut off — the browser cannot usefully render them. */
const MAX_PATCH_BYTES = 512 * 1024
const MAX_PATCH_LINES = 3000
export const GIT_HISTORY_PAGE_SIZE = 20
const GIT_HISTORY_SCAN_BATCH = 200

function truncatePatch(patch: string): { patch: string; truncated: boolean } {
  let text = patch
  let truncated = false
  if (Buffer.byteLength(text, 'utf8') > MAX_PATCH_BYTES) {
    text = text.slice(0, MAX_PATCH_BYTES)
    truncated = true
  }
  const lines = text.split('\n')
  if (lines.length > MAX_PATCH_LINES) {
    text = lines.slice(0, MAX_PATCH_LINES).join('\n')
    truncated = true
  }
  return { patch: text, truncated }
}

function patchResult(path: string, raw: string): FileDiff {
  if (!raw.includes('@@') && /^Binary files .* differ$/m.test(raw)) {
    return { path, patch: '', binary: true, truncated: false }
  }
  const { patch, truncated } = truncatePatch(raw)
  return { path, patch, binary: false, truncated }
}

/**
 * Synthesise an all-additions patch for an untracked file. `git diff --no-index`
 * against the null device would do the same, but the null device path differs on
 * Windows, so we build the hunk ourselves and keep the code platform-neutral.
 */
async function untrackedDiff(cwd: string, path: string): Promise<FileDiff> {
  let buf: Buffer
  try {
    buf = await readFile(resolvePath(cwd, path))
  } catch {
    // Vanished between `git status` and here — nothing to show.
    return { path, patch: '', binary: false, truncated: false }
  }
  if (buf.subarray(0, 8000).includes(0)) {
    return { path, patch: '', binary: true, truncated: false }
  }
  const text = buf.toString('utf8')
  const lines = text.length === 0 ? [] : text.replace(/\n$/, '').split('\n')
  const body = lines.map((l) => `+${l}`).join('\n')
  const header = `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n`
  const { patch, truncated } = truncatePatch(lines.length ? `${header}${body}` : header)
  return { path, patch, binary: false, truncated }
}

/**
 * Unified diff of a single working-tree path against HEAD (covers both staged
 * and unstaged edits, which is what the review UI shows as one file entry).
 */
export async function fileDiff(cwd: string, path: string): Promise<FileDiff> {
  assertSafeRelativePath(cwd, path)
  const change = (await listChanges(cwd)).find((c) => c.path === path)
  if (change?.status === '??') return untrackedDiff(cwd, path)

  const pathArgs = change?.renamedFrom ? [change.renamedFrom, path] : [path]
  const res = await runGitRaw(cwd, ['diff', 'HEAD', '--', ...pathArgs])
  if (res.code !== 0 && !res.stdout) {
    throw new GitError('git_failed', res.stderr.trim() || 'git diff failed', res.stderr)
  }
  return patchResult(path, res.stdout)
}

function parseHistoryBatch(raw: string): GitCommit[] {
  const fields = raw.split('\0')
  const commits: GitCommit[] = []
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const sha = fields[i]?.trim() ?? ''
    const committedAt = fields[i + 1]?.trim() ?? ''
    const authorName = fields[i + 2]?.trim() ?? ''
    const authorEmail = fields[i + 3]?.trim() ?? ''
    const subject = fields[i + 4]?.trim() ?? ''
    if (!/^[0-9a-f]{40}$/i.test(sha)) continue
    commits.push({ sha, subject, authorName, authorEmail, committedAt })
  }
  return commits
}

async function historyBatch(cwd: string, cursor: number, count: number): Promise<GitCommit[]> {
  const { stdout } = await runGit(cwd, [
    'log',
    'HEAD',
    `--skip=${cursor}`,
    `--max-count=${count}`,
    '--format=%H%x00%cI%x00%an%x00%ae%x00%s%x00',
  ])
  return parseHistoryBatch(stdout)
}

/**
 * List commits reachable from the current HEAD, newest first.
 *
 * The cursor counts raw commits rather than matches. A filtered request can
 * therefore continue scanning where the previous page stopped without
 * re-reading the whole prefix of a large repository.
 */
export async function listHistory(
  cwd: string,
  opts: ListHistoryOptions = {},
): Promise<GitHistoryPage> {
  const cursor = opts.cursor ?? 0
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new GitError('invalid_cursor', 'cursor must be a non-negative integer')
  }

  // `git log HEAD` exits 128 in a freshly initialized repository. That is a
  // legitimate empty state for the history page, not a request failure.
  const head = await runGitRaw(cwd, ['rev-parse', '--verify', 'HEAD'])
  if (head.code !== 0) return { commits: [], nextCursor: null }

  const query = opts.query?.trim().toLowerCase() ?? ''
  const batchSize = query ? GIT_HISTORY_SCAN_BATCH : GIT_HISTORY_PAGE_SIZE + 1
  const commits: GitCommit[] = []
  let scanCursor = cursor

  for (;;) {
    const batch = await historyBatch(cwd, scanCursor, batchSize)
    if (batch.length === 0) return { commits, nextCursor: null }

    for (const commit of batch) {
      const matches =
        !query ||
        commit.subject.toLowerCase().includes(query) ||
        commit.authorName.toLowerCase().includes(query) ||
        commit.authorEmail.toLowerCase().includes(query)
      if (matches) {
        // Do not consume the 21st match: nextCursor points at it so the next
        // request returns it as the first row instead of silently skipping it.
        if (commits.length === GIT_HISTORY_PAGE_SIZE) {
          return { commits, nextCursor: scanCursor }
        }
        commits.push(commit)
      }
      scanCursor += 1
    }

    if (batch.length < batchSize) return { commits, nextCursor: null }
  }
}

async function assertCommit(cwd: string, sha: string): Promise<string> {
  const commit = sha.trim()
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    throw new GitError('invalid_commit', 'commit must be a full 40-character SHA')
  }
  const exists = await runGitRaw(cwd, ['cat-file', '-e', `${commit}^{commit}`])
  if (exists.code !== 0) throw new GitError('invalid_commit', 'commit does not exist')
  return commit
}

async function firstParent(cwd: string, commit: string): Promise<string | null> {
  const { stdout } = await runGit(cwd, ['rev-list', '--parents', '-n', '1', commit])
  return stdout.trim().split(/\s+/)[1] ?? null
}

export async function listCommitFiles(cwd: string, sha: string): Promise<GitCommitFile[]> {
  const commit = await assertCommit(cwd, sha)
  const parent = await firstParent(cwd, commit)
  const args = [
    'diff-tree',
    '--no-commit-id',
    '--name-status',
    '-r',
    '-z',
    '-M',
    ...(parent ? [parent, commit] : ['--root', commit]),
  ]
  const { stdout } = await runGit(cwd, args)
  const fields = stdout.split('\0')
  const files: GitCommitFile[] = []
  for (let i = 0; i < fields.length; ) {
    const rawStatus = fields[i++] ?? ''
    if (!rawStatus) continue
    const status = rawStatus[0] ?? rawStatus
    if (status === 'R' || status === 'C') {
      const renamedFrom = fields[i++] ?? ''
      const path = fields[i++] ?? ''
      if (path) files.push({ path, status, ...(renamedFrom ? { renamedFrom } : {}) })
      continue
    }
    const path = fields[i++] ?? ''
    if (path) files.push({ path, status })
  }
  return files
}

export async function commitFileDiff(cwd: string, sha: string, path: string): Promise<FileDiff> {
  assertSafeRelativePath(cwd, path)
  const commit = await assertCommit(cwd, sha)
  const file = (await listCommitFiles(cwd, commit)).find((entry) => entry.path === path)
  if (!file) throw new GitError('invalid_path', 'path is not changed by this commit')
  const pathArgs = file.renamedFrom ? [file.renamedFrom, file.path] : [file.path]
  const parent = await firstParent(cwd, commit)
  const res = await runGitRaw(
    cwd,
    parent
      ? ['diff', '--find-renames', '--no-ext-diff', parent, commit, '--', ...pathArgs]
      : ['show', '--format=', '--find-renames', '--no-ext-diff', commit, '--', ...pathArgs],
  )
  if (res.code !== 0 && !res.stdout) {
    throw new GitError('git_failed', res.stderr.trim() || 'git show failed', res.stderr)
  }
  return patchResult(path, res.stdout)
}

export interface GitBranchState {
  current: string
  /** Local branches only — `checkoutBranch` uses this list as its whitelist. */
  branches: string[]
  /** Remote-tracking branches (`origin/x`): merge sources, never checkout targets. */
  remoteBranches: string[]
}

export interface MergeResult {
  current: string
  merged: string
  alreadyUpToDate: boolean
}

export async function currentBranch(cwd: string): Promise<string> {
  const { stdout } = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const branch = stdout.trim()
  if (!branch || branch === 'HEAD') {
    throw new GitError('detached_head', 'cannot operate from a detached HEAD')
  }
  return branch
}

function parseRefLines(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

export async function listBranches(cwd: string): Promise<GitBranchState> {
  const [current, branchesResult, remotesResult] = await Promise.all([
    currentBranch(cwd),
    runGit(cwd, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)',
      'refs/heads',
    ]),
    runGit(cwd, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)',
      'refs/remotes',
    ]),
  ])
  const branches = parseRefLines(branchesResult.stdout)
  // `origin/HEAD` is a symbolic alias, not a branch anyone can merge meaningfully.
  const remoteBranches = parseRefLines(remotesResult.stdout).filter((ref) => !ref.endsWith('/HEAD'))
  return { current, branches, remoteBranches }
}

export async function checkoutBranch(cwd: string, branch: string): Promise<{ current: string }> {
  const target = branch?.trim() ?? ''
  if (!target) throw new GitError('invalid_branch', 'branch must not be empty')
  const state = await listBranches(cwd)
  const isLocal = state.branches.includes(target)
  const isRemote = state.remoteBranches.includes(target)
  if (!isLocal && !isRemote) {
    throw new GitError('invalid_branch', `unknown branch: ${target}`)
  }
  if (state.current === target) return { current: state.current }

  // A remote-tracking ref (`origin/x`) is checked out by materializing a local
  // tracking branch: strip the remote prefix to get the local name; if that
  // local branch already exists just switch to it, otherwise create it tracking
  // the remote.
  let args: string[]
  if (isLocal) {
    args = ['checkout', target]
  } else {
    const localName = target.replace(/^[^/]+\//, '')
    if (!localName) {
      throw new GitError('invalid_branch', `cannot derive local name from: ${target}`)
    }
    if (state.current === localName) return { current: state.current }
    args = state.branches.includes(localName)
      ? ['checkout', localName]
      : ['checkout', '-b', localName, '--track', target]
  }

  const res = await runGitRaw(cwd, args)
  if (res.code !== 0) {
    throw new GitError('checkout_failed', res.stderr.trim() || 'git checkout failed', res.stderr)
  }
  return { current: await currentBranch(cwd) }
}

/**
 * Create a new local branch from the current HEAD and switch to it. `checkout -b`
 * matches the user's "create a branch" mental model (branch off HEAD + switch).
 */
export async function createBranch(cwd: string, name: string): Promise<{ current: string }> {
  const target = name?.trim() ?? ''
  if (!target) throw new GitError('invalid_branch', 'branch name must not be empty')
  // Defensive syntax check; git still has the final say on name validity.
  const fmt = await runGitRaw(cwd, ['check-ref-format', '--branch', target])
  if (fmt.code !== 0) {
    throw new GitError(
      'invalid_branch',
      fmt.stderr.trim() || `invalid branch name: ${target}`,
      fmt.stderr,
    )
  }
  const state = await listBranches(cwd)
  if (state.branches.includes(target)) {
    throw new GitError('branch_exists', `branch already exists: ${target}`)
  }
  const res = await runGitRaw(cwd, ['checkout', '-b', target])
  if (res.code !== 0) {
    throw new GitError(
      'create_branch_failed',
      res.stderr.trim() || 'git checkout -b failed',
      res.stderr,
    )
  }
  return { current: await currentBranch(cwd) }
}

/**
 * Fetch all remotes with `--prune` so deleted remote branches stop showing up.
 * A non-zero exit (offline, auth, no remote config) surfaces as a GitError the
 * route maps to 400; callers treat it as non-fatal and show it inline.
 */
export async function fetchRemotes(cwd: string): Promise<{ ok: true }> {
  const res = await runGitRaw(cwd, ['fetch', '--prune'])
  if (res.code !== 0) {
    throw new GitError('fetch_failed', res.stderr.trim() || 'git fetch failed', res.stderr)
  }
  return { ok: true }
}

async function conflictFiles(cwd: string): Promise<string[]> {
  const res = await runGitRaw(cwd, ['diff', '--name-only', '--diff-filter=U'])
  if (res.code !== 0) return []
  return parseRefLines(res.stdout)
}

/**
 * Merge `branch` into the current branch. A conflicting merge never survives the
 * call: the conflict list is captured, the merge is aborted, and the working
 * tree returns to its pre-merge state — the GUI has no conflict-resolution
 * surface, same stance as the deliberate `pull --ff-only`.
 */
export async function mergeBranch(cwd: string, branch: string): Promise<MergeResult> {
  const target = branch?.trim() ?? ''
  if (!target) throw new GitError('invalid_branch', 'branch must not be empty')

  const state = await listBranches(cwd)
  // Whitelist first: the branch name is only handed to git once it is known.
  if (!state.branches.includes(target) && !state.remoteBranches.includes(target)) {
    throw new GitError('invalid_branch', `unknown branch: ${target}`)
  }
  if (state.current === target) {
    throw new GitError('merge_self', `cannot merge ${target} into itself`)
  }

  const before = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim()
  const res = await runGitRaw(cwd, ['merge', '--no-edit', target])
  if (res.code !== 0) {
    const conflicts = await conflictFiles(cwd)
    // Best-effort rollback; a failing abort (e.g. no merge in progress) must not
    // mask the real reason the merge failed.
    await runGitRaw(cwd, ['merge', '--abort'])
    const detail =
      [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n') || 'git merge failed'
    const message = conflicts.length
      ? `${detail}\nconflicting files (merge aborted): ${conflicts.join(', ')}`
      : detail
    throw new GitError(conflicts.length ? 'merge_conflict' : 'merge_failed', message, res.stderr)
  }

  const after = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim()
  return { current: state.current, merged: target, alreadyUpToDate: before === after }
}

/**
 * Push the current branch. Never force-pushes; when the branch has no upstream
 * it is published to `origin` under the same name.
 */
export async function push(cwd: string): Promise<{ branch: string; createdUpstream: boolean }> {
  const branch = await currentBranch(cwd)
  const upstream = await runGitRaw(cwd, [
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{u}',
  ])
  const hasUpstream = upstream.code === 0 && upstream.stdout.trim().length > 0
  const args = hasUpstream ? ['push'] : ['push', '--set-upstream', 'origin', branch]
  const res = await runGitRaw(cwd, args)
  if (res.code !== 0) {
    throw new GitError('push_failed', res.stderr.trim() || 'git push failed', res.stderr)
  }
  return { branch, createdUpstream: !hasUpstream }
}

/**
 * Fast-forward-only pull. A diverged branch fails loudly instead of leaving the
 * worktree in a MERGING state the UI has no way to resolve.
 */
export async function pull(cwd: string): Promise<{ branch: string; updated: boolean }> {
  const branch = await currentBranch(cwd)
  const before = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim()
  const res = await runGitRaw(cwd, ['pull', '--ff-only'])
  if (res.code !== 0) {
    throw new GitError('pull_failed', res.stderr.trim() || 'git pull failed', res.stderr)
  }
  const after = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim()
  return { branch, updated: before !== after }
}

export async function stash(cwd: string, opts: StashOptions): Promise<void> {
  if (!Array.isArray(opts.paths) || opts.paths.length === 0) {
    throw new GitError('no_paths', 'stash requires at least one path')
  }
  for (const p of opts.paths) assertSafeRelativePath(cwd, p)

  const { renamed } = await partitionPathsByStatus(cwd, opts.paths)
  const extraPaths = renamed.map((r) => r.renamedFrom)
  const allPaths = [...opts.paths, ...extraPaths]

  const message = opts.message?.trim() || 'yorz:stash'
  await runGit(cwd, ['stash', 'push', '--include-untracked', '-m', message, '--', ...allPaths])
}
