import { execFile } from 'node:child_process'
import { mkdtemp, writeFile, rm, mkdir, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  GitError,
  assertSafeRelativePath,
  commit,
  discard,
  stash,
  listChanges,
  fileDiff,
  listBranches,
  checkoutBranch,
  mergeBranch,
  push,
  pull,
  listHistory,
  listCommitFiles,
  commitFileDiff,
} from '../git.js'

const execFileP = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', args, { cwd })
  return stdout
}

async function gitWithDates(cwd: string, args: string[], isoDate: string): Promise<string> {
  const { stdout } = await execFileP('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: isoDate,
      GIT_COMMITTER_DATE: isoDate,
    },
  })
  return stdout
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'yorz-git-'))
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(dir, '.gitkeep'), '', 'utf8')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-q', '-m', 'init'])
  return dir
}

describe('git.listChanges', () => {
  it('parses M / A / D / ?? changes from porcelain output', async () => {
    const cwd = await initRepo()
    // Seed a tracked file we can later modify or delete.
    await writeFile(join(cwd, 'tracked.txt'), 'orig\n', 'utf8')
    await git(cwd, ['add', 'tracked.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])

    // Seed a separate file that will be deleted in the test below.
    await writeFile(join(cwd, 'will-delete.txt'), 'x\n', 'utf8')
    await git(cwd, ['add', 'will-delete.txt'])
    await git(cwd, ['commit', '-q', '-m', 'set up delete'])

    // Modify tracked, add new untracked, stage a brand-new add, delete one.
    await writeFile(join(cwd, 'tracked.txt'), 'changed\n', 'utf8')
    await writeFile(join(cwd, 'untracked.txt'), 'new\n', 'utf8')
    await writeFile(join(cwd, 'added.txt'), 'staged\n', 'utf8')
    await git(cwd, ['add', 'added.txt'])
    await rm(join(cwd, 'will-delete.txt'))

    const changes = await listChanges(cwd)
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c]))
    expect(byPath['tracked.txt']?.status).toBe('M')
    expect(byPath['added.txt']?.status).toBe('A')
    expect(byPath['will-delete.txt']?.status).toBe('D')
    expect(byPath['untracked.txt']?.status).toBe('??')

    await rm(cwd, { recursive: true, force: true })
  })
})

describe('git history', () => {
  it('paginates current HEAD in fixed pages and filters message or author', async () => {
    const cwd = await initRepo()
    for (let i = 0; i < 25; i += 1) {
      await writeFile(join(cwd, 'history.txt'), `${i}\n`, 'utf8')
      await git(cwd, ['add', 'history.txt'])
      await gitWithDates(
        cwd,
        ['commit', '-q', '-m', i === 7 ? 'needle message' : `history ${i}`],
        `2026-01-${String(i + 1).padStart(2, '0')}T12:00:00Z`,
      )
    }
    await writeFile(join(cwd, 'author.txt'), 'alice\n', 'utf8')
    await git(cwd, ['add', 'author.txt'])
    await git(cwd, [
      'commit',
      '-q',
      '--author=Alice Example <alice@example.com>',
      '-m',
      'authored row',
    ])

    const first = await listHistory(cwd)
    expect(first.commits).toHaveLength(20)
    expect(first.nextCursor).not.toBeNull()
    const second = await listHistory(cwd, { cursor: first.nextCursor! })
    expect(second.commits.length).toBeGreaterThan(0)
    expect(second.nextCursor).toBeNull()
    expect(new Set([...first.commits, ...second.commits].map((c) => c.sha)).size).toBe(27)

    const message = await listHistory(cwd, { query: 'NEEDLE' })
    expect(message.commits.map((c) => c.subject)).toEqual(['needle message'])
    const author = await listHistory(cwd, { query: 'alice@example.com' })
    expect(author.commits).toHaveLength(1)
    expect(author.commits[0]?.authorName).toBe('Alice Example')

    await expect(listHistory(cwd, { cursor: -1 })).rejects.toBeInstanceOf(GitError)
    await rm(cwd, { recursive: true, force: true })
  }, 30_000)

  it('lists root and renamed files, then renders commit-scoped diffs', async () => {
    const cwd = await initRepo()
    const rootSha = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    expect(await listCommitFiles(cwd, rootSha)).toEqual([
      expect.objectContaining({ path: '.gitkeep', status: 'A' }),
    ])

    await writeFile(join(cwd, 'old.txt'), 'same one\nsame two\nbefore\n', 'utf8')
    await git(cwd, ['add', 'old.txt'])
    await git(cwd, ['commit', '-q', '-m', 'add old'])
    await git(cwd, ['mv', 'old.txt', 'new.txt'])
    await writeFile(join(cwd, 'new.txt'), 'same one\nsame two\nafter\n', 'utf8')
    await git(cwd, ['add', 'new.txt'])
    await git(cwd, ['commit', '-q', '-m', 'rename old'])
    const renameSha = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    expect(await listCommitFiles(cwd, renameSha)).toEqual([
      expect.objectContaining({ path: 'new.txt', status: 'R', renamedFrom: 'old.txt' }),
    ])
    const renamed = await commitFileDiff(cwd, renameSha, 'new.txt')
    expect(renamed.patch).toContain('+after')
    expect(renamed.patch).toContain('-before')

    await git(cwd, ['checkout', '-q', '-b', 'feature/history'])
    await writeFile(join(cwd, 'feature.txt'), 'feature\n', 'utf8')
    await git(cwd, ['add', 'feature.txt'])
    await git(cwd, ['commit', '-q', '-m', 'feature side'])
    await git(cwd, ['checkout', '-q', 'main'])
    await writeFile(join(cwd, 'main.txt'), 'main\n', 'utf8')
    await git(cwd, ['add', 'main.txt'])
    await git(cwd, ['commit', '-q', '-m', 'main side'])
    await git(cwd, ['merge', '-q', '--no-ff', '-m', 'merge history', 'feature/history'])
    const mergeSha = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    expect(await listCommitFiles(cwd, mergeSha)).toEqual([
      expect.objectContaining({ path: 'feature.txt', status: 'A' }),
    ])
    expect((await commitFileDiff(cwd, mergeSha, 'feature.txt')).patch).toContain('+feature')

    await expect(commitFileDiff(cwd, renameSha, '../escape')).rejects.toBeInstanceOf(GitError)
    await expect(commitFileDiff(cwd, 'bad', 'new.txt')).rejects.toBeInstanceOf(GitError)
    await rm(cwd, { recursive: true, force: true })
  }, 30_000)

  it('marks binary commit diffs and truncates oversized text patches', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'binary.bin'), Buffer.from([0, 1, 2, 3]))
    await git(cwd, ['add', 'binary.bin'])
    await git(cwd, ['commit', '-q', '-m', 'binary'])
    const binarySha = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    expect(await commitFileDiff(cwd, binarySha, 'binary.bin')).toMatchObject({
      binary: true,
      patch: '',
    })

    await writeFile(
      join(cwd, 'large.txt'),
      Array.from({ length: 3100 }, (_, i) => `line ${i}`).join('\n'),
      'utf8',
    )
    await git(cwd, ['add', 'large.txt'])
    await git(cwd, ['commit', '-q', '-m', 'large'])
    const largeSha = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    expect((await commitFileDiff(cwd, largeSha, 'large.txt')).truncated).toBe(true)
    await rm(cwd, { recursive: true, force: true })
  }, 30_000)
})

describe('git.commit', () => {
  it('stages and commits exactly the requested paths', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'a.txt'), 'a\n', 'utf8')
    await writeFile(join(cwd, 'b.txt'), 'b\n', 'utf8')
    const { commit: sha } = await commit(cwd, { message: 'add a', paths: ['a.txt'] })
    expect(sha).toMatch(/^[0-9a-f]{40}$/)
    const logged = (await git(cwd, ['log', '-1', '--name-only', '--pretty='])).trim()
    expect(logged).toBe('a.txt')
    // b.txt should still be untracked.
    const status = await listChanges(cwd)
    expect(status.find((c) => c.path === 'b.txt')?.status).toBe('??')
    await rm(cwd, { recursive: true, force: true })
  })

  it('rejects out-of-tree paths via GitError', async () => {
    const cwd = await initRepo()
    await expect(commit(cwd, { message: 'm', paths: ['../escape.txt'] })).rejects.toBeInstanceOf(
      GitError,
    )
    await rm(cwd, { recursive: true, force: true })
  })

  it('rejects empty messages', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'x.txt'), 'x\n', 'utf8')
    await expect(commit(cwd, { message: '   ', paths: ['x.txt'] })).rejects.toBeInstanceOf(GitError)
    await rm(cwd, { recursive: true, force: true })
  })

  // An empty index must be recognised through git's exit code, not through its
  // message: the wording is localized ("nothing to commit" in an English
  // locale, "无文件要提交" in a Chinese one), so a regex over it only works on
  // an English-locale machine.
  it('reports an empty index as nothing_to_commit on any locale', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'a.txt'), 'a\n', 'utf8')
    await commit(cwd, { message: 'add a', paths: ['a.txt'] })

    const err = await commit(cwd, { message: 'add a again', paths: ['a.txt'] }).catch((e) => e)
    expect(err).toBeInstanceOf(GitError)
    expect((err as GitError).code).toBe('nothing_to_commit')
    expect((err as GitError).message).toMatch(/nothing to commit/i)

    await rm(cwd, { recursive: true, force: true })
  })
})

describe('assertSafeRelativePath', () => {
  it('accepts simple relative paths', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'yorz-safe-'))
    await mkdir(join(cwd, 'sub'), { recursive: true })
    expect(() => assertSafeRelativePath(cwd, 'sub/file.txt')).not.toThrow()
    await rm(cwd, { recursive: true, force: true })
  })

  it('rejects absolute paths', () => {
    expect(() => assertSafeRelativePath('/tmp', '/etc/passwd')).toThrow(GitError)
  })

  it('rejects parent traversal', () => {
    expect(() => assertSafeRelativePath('/tmp', '../etc/passwd')).toThrow(GitError)
  })
})

describe('git.discard', () => {
  it('discards mixed tracked + untracked files without error', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'tracked.txt'), 'orig\n', 'utf8')
    await git(cwd, ['add', 'tracked.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])

    await writeFile(join(cwd, 'tracked.txt'), 'changed\n', 'utf8')
    await writeFile(join(cwd, 'untracked.txt'), 'new\n', 'utf8')

    await discard(cwd, { paths: ['tracked.txt', 'untracked.txt'] })

    const status = await listChanges(cwd)
    expect(status.find((c) => c.path === 'tracked.txt')).toBeUndefined()
    expect(status.find((c) => c.path === 'untracked.txt')).toBeUndefined()

    await rm(cwd, { recursive: true, force: true })
  })

  it('discards only untracked files', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'untracked.txt'), 'new\n', 'utf8')

    await discard(cwd, { paths: ['untracked.txt'] })

    const status = await listChanges(cwd)
    expect(status.find((c) => c.path === 'untracked.txt')).toBeUndefined()

    await rm(cwd, { recursive: true, force: true })
  })
})

describe('git.stash', () => {
  it('stashes mixed tracked + untracked files', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'tracked.txt'), 'orig\n', 'utf8')
    await git(cwd, ['add', 'tracked.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])

    await writeFile(join(cwd, 'tracked.txt'), 'changed\n', 'utf8')
    await writeFile(join(cwd, 'untracked.txt'), 'new\n', 'utf8')

    await stash(cwd, { message: 'test-stash', paths: ['tracked.txt', 'untracked.txt'] })

    const status = await listChanges(cwd)
    expect(status.find((c) => c.path === 'tracked.txt')).toBeUndefined()
    expect(status.find((c) => c.path === 'untracked.txt')).toBeUndefined()

    await rm(cwd, { recursive: true, force: true })
  })
})

describe('git.commit mixed states', () => {
  it('commits untracked + unstaged + staged files together', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'existing.txt'), 'orig\n', 'utf8')
    await git(cwd, ['add', 'existing.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])

    await writeFile(join(cwd, 'staged.txt'), 'staged\n', 'utf8')
    await git(cwd, ['add', 'staged.txt'])

    await writeFile(join(cwd, 'existing.txt'), 'modified\n', 'utf8')
    await writeFile(join(cwd, 'untracked.txt'), 'new\n', 'utf8')

    const { commit: sha } = await commit(cwd, {
      message: 'mixed commit',
      paths: ['staged.txt', 'existing.txt', 'untracked.txt'],
    })
    expect(sha).toMatch(/^[0-9a-f]{40}$/)

    const status = await listChanges(cwd)
    expect(status.find((c) => c.path === 'staged.txt')).toBeUndefined()
    expect(status.find((c) => c.path === 'existing.txt')).toBeUndefined()
    expect(status.find((c) => c.path === 'untracked.txt')).toBeUndefined()

    await rm(cwd, { recursive: true, force: true })
  })

  // Regression: a pathspec commit (`git commit -- <paths>`) runs the hook against
  // a temporary index, so a formatting hook's rewrite never lands in the real
  // index and the file ends up both staged and unstaged with opposite diffs.
  it('leaves no staged/unstaged residue when a pre-commit hook rewrites the file', async () => {
    const cwd = await initRepo()
    const hook = join(cwd, '.git', 'hooks', 'pre-commit')
    await writeFile(hook, '#!/bin/sh\nprintf "formatted\\n" > fmt.txt\ngit add fmt.txt\n', 'utf8')
    await chmod(hook, 0o755)

    await writeFile(join(cwd, 'fmt.txt'), 'raw\n', 'utf8')
    await commit(cwd, { message: 'hook rewrite', paths: ['fmt.txt'] })

    // Worktree, index and HEAD must all agree on the hook-formatted content.
    const status = await listChanges(cwd)
    expect(status.filter((c) => c.path === 'fmt.txt')).toEqual([])
    const committed = await git(cwd, ['show', 'HEAD:fmt.txt'])
    expect(committed).toBe('formatted\n')

    await rm(cwd, { recursive: true, force: true })
  })

  // Regression: an already-staged deletion (`D `) is absent from both the
  // worktree and the index, so `git add -- <path>` aborted the whole call with
  // `pathspec ... did not match any files` — surfacing as an opaque 400 that
  // also took down every other selected path in the same commit.
  it('commits an already-staged deletion alongside a normal edit', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'gone.txt'), 'bye\n', 'utf8')
    await writeFile(join(cwd, 'keep.txt'), 'orig\n', 'utf8')
    await git(cwd, ['add', '-A'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])

    await git(cwd, ['rm', '-q', 'gone.txt'])
    await writeFile(join(cwd, 'keep.txt'), 'edited\n', 'utf8')
    expect((await listChanges(cwd)).find((c) => c.path === 'gone.txt')).toMatchObject({
      index: 'D',
      worktree: ' ',
    })

    const { commit: sha } = await commit(cwd, {
      message: 'drop gone, edit keep',
      paths: ['gone.txt', 'keep.txt'],
    })
    expect(sha).toMatch(/^[0-9a-f]{40}$/)
    expect(await listChanges(cwd)).toEqual([])
    const tree = await git(cwd, ['ls-tree', '--name-only', 'HEAD'])
    expect(tree).toContain('keep.txt')
    expect(tree).not.toContain('gone.txt')

    await rm(cwd, { recursive: true, force: true })
  })

  // Regression: `git mv` stages both sides, but the origin path then matches
  // neither worktree nor index — staging it blew up the same way.
  it('commits a staged rename without staging its origin path', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'old.txt'), 'content\n', 'utf8')
    await git(cwd, ['add', 'old.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])
    await git(cwd, ['mv', 'old.txt', 'new.txt'])

    await commit(cwd, { message: 'rename', paths: ['new.txt'] })
    expect(await listChanges(cwd)).toEqual([])
    const tree = await git(cwd, ['ls-tree', '--name-only', 'HEAD'])
    expect(tree).toContain('new.txt')
    expect(tree).not.toContain('old.txt')

    await rm(cwd, { recursive: true, force: true })
  })

  // A staged rename that was edited afterwards (`RM`) still needs the new path
  // staged, so the follow-up edit must land in the commit.
  it('stages the worktree edit of a renamed-then-modified file', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'old.txt'), 'content\n', 'utf8')
    await git(cwd, ['add', 'old.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])
    await git(cwd, ['mv', 'old.txt', 'new.txt'])
    await writeFile(join(cwd, 'new.txt'), 'content\nmore\n', 'utf8')

    await commit(cwd, { message: 'rename + edit', paths: ['new.txt'] })
    expect(await listChanges(cwd)).toEqual([])
    expect(await git(cwd, ['show', 'HEAD:new.txt'])).toBe('content\nmore\n')

    await rm(cwd, { recursive: true, force: true })
  })

  // A path that vanished from `git status` between the panel's poll and the
  // click must not abort the commit for the paths that are still real.
  it('ignores a stale selection entry instead of failing the whole commit', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'real.txt'), 'hi\n', 'utf8')

    await commit(cwd, { message: 'partial', paths: ['real.txt', 'never-existed.txt'] })
    expect(await listChanges(cwd)).toEqual([])

    await rm(cwd, { recursive: true, force: true })
  })
})

describe('git.fileDiff', () => {
  it('diffs a modified tracked file against HEAD', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'a.txt'), 'one\n', 'utf8')
    await git(cwd, ['add', 'a.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])
    await writeFile(join(cwd, 'a.txt'), 'two\n', 'utf8')

    const diff = await fileDiff(cwd, 'a.txt')
    expect(diff.binary).toBe(false)
    expect(diff.truncated).toBe(false)
    expect(diff.patch).toContain('-one')
    expect(diff.patch).toContain('+two')

    await rm(cwd, { recursive: true, force: true })
  })

  it('covers staged edits too (diff is taken against HEAD)', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'a.txt'), 'one\n', 'utf8')
    await git(cwd, ['add', 'a.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])
    await writeFile(join(cwd, 'a.txt'), 'staged\n', 'utf8')
    await git(cwd, ['add', 'a.txt'])

    const diff = await fileDiff(cwd, 'a.txt')
    expect(diff.patch).toContain('+staged')

    await rm(cwd, { recursive: true, force: true })
  })

  it('renders an untracked file as an all-additions patch', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'new.txt'), 'hello\nworld\n', 'utf8')

    const diff = await fileDiff(cwd, 'new.txt')
    expect(diff.binary).toBe(false)
    expect(diff.patch).toContain('+++ b/new.txt')
    expect(diff.patch).toContain('@@ -0,0 +1,2 @@')
    expect(diff.patch).toContain('+hello')
    expect(diff.patch).toContain('+world')

    await rm(cwd, { recursive: true, force: true })
  })

  it('includes both sides of a rename', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'old.txt'), 'content\n', 'utf8')
    await git(cwd, ['add', 'old.txt'])
    await git(cwd, ['commit', '-q', '-m', 'seed'])
    await git(cwd, ['mv', 'old.txt', 'new.txt'])

    const diff = await fileDiff(cwd, 'new.txt')
    expect(diff.patch).toContain('old.txt')
    expect(diff.patch).toContain('new.txt')

    await rm(cwd, { recursive: true, force: true })
  })

  it('flags binary files instead of dumping bytes', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'blob.bin'), Buffer.from([0, 1, 2, 0, 3]))

    const diff = await fileDiff(cwd, 'blob.bin')
    expect(diff.binary).toBe(true)
    expect(diff.patch).toBe('')

    await rm(cwd, { recursive: true, force: true })
  })

  it('truncates oversized patches', async () => {
    const cwd = await initRepo()
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')
    await writeFile(join(cwd, 'big.txt'), `${big}\n`, 'utf8')

    const diff = await fileDiff(cwd, 'big.txt')
    expect(diff.truncated).toBe(true)
    expect(diff.patch.split('\n').length).toBeLessThanOrEqual(3000)

    await rm(cwd, { recursive: true, force: true })
  })

  it('rejects paths outside the repository', async () => {
    const cwd = await initRepo()
    await expect(fileDiff(cwd, '../escape.txt')).rejects.toBeInstanceOf(GitError)
    await rm(cwd, { recursive: true, force: true })
  })
})

describe('git branches', () => {
  it('lists local branches and the current branch', async () => {
    const cwd = await initRepo()
    await git(cwd, ['checkout', '-q', '-b', 'older'])
    await writeFile(join(cwd, 'older.txt'), 'older\n', 'utf8')
    await git(cwd, ['add', 'older.txt'])
    await gitWithDates(cwd, ['commit', '-q', '-m', 'older branch'], '2030-01-01T00:00:00Z')
    await git(cwd, ['checkout', '-q', 'main'])
    await git(cwd, ['checkout', '-q', '-b', 'newer'])
    await writeFile(join(cwd, 'newer.txt'), 'newer\n', 'utf8')
    await git(cwd, ['add', 'newer.txt'])
    await gitWithDates(cwd, ['commit', '-q', '-m', 'newer branch'], '2030-01-02T00:00:00Z')

    const state = await listBranches(cwd)
    expect(state.current).toBe('newer')
    expect(state.branches).toEqual(expect.arrayContaining(['main', 'older', 'newer']))
    expect(state.branches.indexOf('newer')).toBeLessThan(state.branches.indexOf('older'))
    expect(state.remoteBranches).toEqual([])

    await rm(cwd, { recursive: true, force: true })
  })

  it('lists remote-tracking branches separately from local ones', async () => {
    const { cwd, remote } = await initRepoWithRemote()
    await push(cwd)
    await git(cwd, ['fetch', '-q', 'origin'])

    const state = await listBranches(cwd)
    expect(state.remoteBranches).toContain('origin/main')
    expect(state.branches).not.toContain('origin/main')
    expect(state.remoteBranches.some((ref) => ref.endsWith('/HEAD'))).toBe(false)

    await rm(cwd, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  })

  it('checks out a known local branch', async () => {
    const cwd = await initRepo()
    await git(cwd, ['checkout', '-q', '-b', 'feature/demo'])
    await git(cwd, ['checkout', '-q', 'main'])

    const result = await checkoutBranch(cwd, 'feature/demo')
    expect(result.current).toBe('feature/demo')
    expect((await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()).toBe('feature/demo')

    await rm(cwd, { recursive: true, force: true })
  })

  it('rejects unknown branches before calling checkout', async () => {
    const cwd = await initRepo()

    await expect(checkoutBranch(cwd, '../escape')).rejects.toBeInstanceOf(GitError)
    expect((await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()).toBe('main')

    await rm(cwd, { recursive: true, force: true })
  })

  it('surfaces checkout failures as GitError', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'tracked.txt'), 'main\n', 'utf8')
    await git(cwd, ['add', 'tracked.txt'])
    await git(cwd, ['commit', '-q', '-m', 'main file'])
    await git(cwd, ['checkout', '-q', '-b', 'feature/demo'])
    await writeFile(join(cwd, 'tracked.txt'), 'feature\n', 'utf8')
    await git(cwd, ['add', 'tracked.txt'])
    await git(cwd, ['commit', '-q', '-m', 'feature file'])
    await git(cwd, ['checkout', '-q', 'main'])
    await writeFile(join(cwd, 'tracked.txt'), 'dirty\n', 'utf8')

    await expect(checkoutBranch(cwd, 'feature/demo')).rejects.toBeInstanceOf(GitError)
    expect((await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()).toBe('main')

    await rm(cwd, { recursive: true, force: true })
  })
})

describe('git.mergeBranch', () => {
  /** main + a `feature` branch carrying one extra file. */
  async function initRepoWithFeature(): Promise<string> {
    const cwd = await initRepo()
    await git(cwd, ['checkout', '-q', '-b', 'feature'])
    await writeFile(join(cwd, 'feature.txt'), 'feature\n', 'utf8')
    await git(cwd, ['add', 'feature.txt'])
    await git(cwd, ['commit', '-q', '-m', 'feature work'])
    await git(cwd, ['checkout', '-q', 'main'])
    return cwd
  }

  it('merges another branch into the current one', async () => {
    const cwd = await initRepoWithFeature()

    const result = await mergeBranch(cwd, 'feature')
    expect(result).toMatchObject({ current: 'main', merged: 'feature', alreadyUpToDate: false })
    expect(await git(cwd, ['rev-parse', 'HEAD'])).toBe(await git(cwd, ['rev-parse', 'feature']))
    expect(await listChanges(cwd)).toEqual([])

    await rm(cwd, { recursive: true, force: true })
  })

  it('reports an already up-to-date merge without moving HEAD', async () => {
    const cwd = await initRepo()
    await git(cwd, ['branch', 'stale'])
    const before = await git(cwd, ['rev-parse', 'HEAD'])

    const result = await mergeBranch(cwd, 'stale')
    expect(result.alreadyUpToDate).toBe(true)
    expect(await git(cwd, ['rev-parse', 'HEAD'])).toBe(before)

    await rm(cwd, { recursive: true, force: true })
  })

  it('merges a remote-tracking branch', async () => {
    const { cwd, remote } = await initRepoWithRemote()
    await push(cwd)
    await git(cwd, ['checkout', '-q', '-b', 'feature'])
    await writeFile(join(cwd, 'feature.txt'), 'feature\n', 'utf8')
    await git(cwd, ['add', 'feature.txt'])
    await git(cwd, ['commit', '-q', '-m', 'feature work'])
    await git(cwd, ['push', '-q', 'origin', 'feature'])
    await git(cwd, ['checkout', '-q', 'main'])

    const result = await mergeBranch(cwd, 'origin/feature')
    expect(result.merged).toBe('origin/feature')
    expect(await git(cwd, ['rev-parse', 'HEAD'])).toBe(await git(cwd, ['rev-parse', 'feature']))

    await rm(cwd, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  })

  it('rejects an empty, unknown, or self-referencing branch', async () => {
    const cwd = await initRepoWithFeature()

    await expect(mergeBranch(cwd, '  ')).rejects.toBeInstanceOf(GitError)
    await expect(mergeBranch(cwd, 'nope')).rejects.toBeInstanceOf(GitError)
    await expect(mergeBranch(cwd, '../escape')).rejects.toBeInstanceOf(GitError)
    await expect(mergeBranch(cwd, 'main')).rejects.toMatchObject({ code: 'merge_self' })

    await rm(cwd, { recursive: true, force: true })
  })

  it('aborts a conflicting merge and leaves the worktree at the pre-merge state', async () => {
    const cwd = await initRepo()
    await writeFile(join(cwd, 'shared.txt'), 'base\n', 'utf8')
    await git(cwd, ['add', 'shared.txt'])
    await git(cwd, ['commit', '-q', '-m', 'base'])
    await git(cwd, ['checkout', '-q', '-b', 'feature'])
    await writeFile(join(cwd, 'shared.txt'), 'feature\n', 'utf8')
    await git(cwd, ['add', 'shared.txt'])
    await git(cwd, ['commit', '-q', '-m', 'feature edit'])
    await git(cwd, ['checkout', '-q', 'main'])
    await writeFile(join(cwd, 'shared.txt'), 'main\n', 'utf8')
    await git(cwd, ['add', 'shared.txt'])
    await git(cwd, ['commit', '-q', '-m', 'main edit'])
    const before = await git(cwd, ['rev-parse', 'HEAD'])

    const err = await mergeBranch(cwd, 'feature').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GitError)
    expect((err as GitError).code).toBe('merge_conflict')
    expect((err as GitError).message).toContain('shared.txt')

    // Rolled back: no MERGING state, no conflict markers, HEAD untouched.
    expect(await git(cwd, ['rev-parse', 'HEAD'])).toBe(before)
    expect(await listChanges(cwd)).toEqual([])
    expect(await git(cwd, ['status', '--porcelain=v1'])).toBe('')

    await rm(cwd, { recursive: true, force: true })
  })
})

/** A bare repo on disk stands in for `origin` so push/pull stay offline. */
async function initRepoWithRemote(): Promise<{ cwd: string; remote: string }> {
  const remote = await mkdtemp(join(tmpdir(), 'yorz-git-remote-'))
  await git(remote, ['init', '-q', '--bare', '-b', 'main'])
  const cwd = await initRepo()
  await git(cwd, ['remote', 'add', 'origin', remote])
  return { cwd, remote }
}

describe('git.push', () => {
  it('publishes a branch that has no upstream yet', async () => {
    const { cwd, remote } = await initRepoWithRemote()

    const result = await push(cwd)
    expect(result.branch).toBe('main')
    expect(result.createdUpstream).toBe(true)
    expect(await git(remote, ['rev-parse', 'main'])).toBe(await git(cwd, ['rev-parse', 'HEAD']))

    await rm(cwd, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  })

  it('pushes over an existing upstream without recreating it', async () => {
    const { cwd, remote } = await initRepoWithRemote()
    await push(cwd)
    await writeFile(join(cwd, 'next.txt'), 'next\n', 'utf8')
    await commit(cwd, { message: 'next', paths: ['next.txt'] })

    const result = await push(cwd)
    expect(result.createdUpstream).toBe(false)
    expect(await git(remote, ['rev-parse', 'main'])).toBe(await git(cwd, ['rev-parse', 'HEAD']))

    await rm(cwd, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  })

  it('surfaces a rejected push as GitError with git stderr', async () => {
    const { cwd, remote } = await initRepoWithRemote()
    await push(cwd)
    // Someone else advanced the remote branch.
    const other = await mkdtemp(join(tmpdir(), 'yorz-git-other-'))
    await git(other, ['clone', '-q', remote, 'work'])
    const work = join(other, 'work')
    await git(work, ['config', 'user.email', 'other@example.com'])
    await git(work, ['config', 'user.name', 'Other'])
    await writeFile(join(work, 'remote-only.txt'), 'x\n', 'utf8')
    await git(work, ['add', '.'])
    await git(work, ['commit', '-q', '-m', 'remote side'])
    await git(work, ['push', '-q'])
    // Local makes a diverging commit.
    await writeFile(join(cwd, 'local-only.txt'), 'y\n', 'utf8')
    await commit(cwd, { message: 'local side', paths: ['local-only.txt'] })

    await expect(push(cwd)).rejects.toBeInstanceOf(GitError)

    await rm(cwd, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  })
})

describe('git.pull', () => {
  it('fast-forwards and reports the update', async () => {
    const { cwd, remote } = await initRepoWithRemote()
    await push(cwd)
    const other = await mkdtemp(join(tmpdir(), 'yorz-git-other-'))
    await git(other, ['clone', '-q', remote, 'work'])
    const work = join(other, 'work')
    await git(work, ['config', 'user.email', 'other@example.com'])
    await git(work, ['config', 'user.name', 'Other'])
    await writeFile(join(work, 'from-remote.txt'), 'x\n', 'utf8')
    await git(work, ['add', '.'])
    await git(work, ['commit', '-q', '-m', 'remote side'])
    await git(work, ['push', '-q'])

    const result = await pull(cwd)
    expect(result.branch).toBe('main')
    expect(result.updated).toBe(true)
    expect(await listChanges(cwd)).toEqual([])

    // Nothing new the second time around.
    const again = await pull(cwd)
    expect(again.updated).toBe(false)

    await rm(cwd, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  })

  it('refuses to merge a diverged branch', async () => {
    const { cwd, remote } = await initRepoWithRemote()
    await push(cwd)
    const other = await mkdtemp(join(tmpdir(), 'yorz-git-other-'))
    await git(other, ['clone', '-q', remote, 'work'])
    const work = join(other, 'work')
    await git(work, ['config', 'user.email', 'other@example.com'])
    await git(work, ['config', 'user.name', 'Other'])
    await writeFile(join(work, 'remote-only.txt'), 'x\n', 'utf8')
    await git(work, ['add', '.'])
    await git(work, ['commit', '-q', '-m', 'remote side'])
    await git(work, ['push', '-q'])
    await writeFile(join(cwd, 'local-only.txt'), 'y\n', 'utf8')
    await commit(cwd, { message: 'local side', paths: ['local-only.txt'] })

    await expect(pull(cwd)).rejects.toBeInstanceOf(GitError)
    // --ff-only leaves no merge in progress.
    expect(await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).toContain('main')

    await rm(cwd, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  })
})
