import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SystemNotificationCenter,
  UpdateProcessError,
  buildInstallEnv,
  compareVersions,
  describeInstallCommand,
  describeUpdateError,
  formatDuration,
  installGlobalPackage,
  isReleaseAgeBlocked,
  planInstallCommand,
  readTimeoutFromEnv,
  releaseAgeGuidance,
  resolveGlobalInstallCommand,
  resolveRestartCommand,
  resolveVersionCommand,
  runProcess,
  type UpdateCommandPlan,
} from '../system-notifications.js'
import { createApp } from '../server.js'
import { ProjectRegistry } from '../project-registry.js'

describe('system notifications', () => {
  it('compares numeric semver versions', () => {
    expect(compareVersions('0.4.3', '0.4.2')).toBe(1)
    expect(compareVersions('0.4.2', '0.4.2')).toBe(0)
    expect(compareVersions('0.4.1', '0.4.2')).toBe(-1)
  })

  it('resolves global install command from the invoking package manager', () => {
    expect(resolveGlobalInstallCommand({ npm_config_user_agent: 'pnpm/10.0.0' })).toEqual({
      cmd: 'pnpm',
      args: ['add', '-g', '@yorz/cli@latest'],
    })
    expect(
      resolveGlobalInstallCommand({}, [
        'node',
        '/Users/fenghen/Library/pnpm/global/5/.pnpm/@yorz+cli@0.5.0_@anthropic-ai+sdk@0.111.0_zod@3.25.76__@modelcontextprotocol+sdk@1.18.2_zod@3.25.76/node_modules/@yorz/cli/dist/cli/index.js',
      ]),
    ).toEqual({
      cmd: 'pnpm',
      args: ['add', '-g', '@yorz/cli@latest'],
    })
    expect(
      resolveGlobalInstallCommand({}, [
        'node',
        '/home/user/.local/share/pnpm/global/5/.pnpm/@yorz+cli@0.5.0/node_modules/@yorz/cli/dist/cli/index.js',
      ]),
    ).toEqual({
      cmd: 'pnpm',
      args: ['add', '-g', '@yorz/cli@latest'],
    })
    expect(
      resolveGlobalInstallCommand({}, [
        'node',
        String.raw`C:\Users\user\AppData\Local\pnpm\global\5\.pnpm\@yorz+cli@0.5.0\node_modules\@yorz\cli\dist\cli\index.js`,
      ]),
    ).toEqual({
      cmd: 'pnpm',
      args: ['add', '-g', '@yorz/cli@latest'],
    })
    expect(resolveGlobalInstallCommand({ npm_config_user_agent: 'bun/1.2.0' })).toEqual({
      cmd: 'bun',
      args: ['add', '-g', '@yorz/cli@latest'],
    })
    expect(resolveGlobalInstallCommand({ npm_config_user_agent: 'yarn/1.22.0' })).toEqual({
      cmd: 'yarn',
      args: ['global', 'add', '@yorz/cli@latest'],
    })
    expect(resolveGlobalInstallCommand({}, [])).toEqual({
      cmd: 'npm',
      args: ['install', '-g', '@yorz/cli@latest'],
    })
  })

  it('installs a concrete version so package manager cooldowns cannot downgrade it', () => {
    expect(
      resolveGlobalInstallCommand({ npm_config_user_agent: 'pnpm/10.0.0' }, [], '0.14.4'),
    ).toEqual({
      cmd: 'pnpm',
      args: ['add', '-g', '@yorz/cli@0.14.4'],
    })
    expect(resolveGlobalInstallCommand({}, [], '0.14.4')).toEqual({
      cmd: 'npm',
      args: ['install', '-g', '@yorz/cli@0.14.4'],
    })
    expect(
      resolveGlobalInstallCommand({ npm_config_user_agent: 'yarn/1.22.0' }, [], '0.14.4'),
    ).toEqual({
      cmd: 'yarn',
      args: ['global', 'add', '@yorz/cli@0.14.4'],
    })
  })

  it('falls back to the latest tag for unusable version specs', () => {
    expect(resolveGlobalInstallCommand({}, [], '  ')).toEqual({
      cmd: 'npm',
      args: ['install', '-g', '@yorz/cli@latest'],
    })
    expect(resolveGlobalInstallCommand({}, [], '1.0.0 --force')).toEqual({
      cmd: 'npm',
      args: ['install', '-g', '@yorz/cli@latest'],
    })
  })

  it('resolves restart through the current yorz command on PATH', () => {
    expect(resolveRestartCommand('darwin')).toEqual({
      cmd: 'yorz',
      args: ['serve', 'restart'],
    })
    expect(resolveRestartCommand('linux')).toEqual({
      cmd: 'yorz',
      args: ['serve', 'restart'],
    })
    expect(resolveRestartCommand('win32')).toEqual({
      cmd: 'yorz.cmd',
      args: ['serve', 'restart'],
    })
  })

  it('reads the installed version through the same yorz command the restart uses', () => {
    expect(resolveVersionCommand('linux')).toEqual({
      cmd: 'yorz',
      args: ['--version'],
    })
    expect(resolveVersionCommand('win32')).toEqual({
      cmd: 'yorz.cmd',
      args: ['--version'],
    })
  })

  it('upserts one version notification and deletes it', () => {
    const center = new SystemNotificationCenter()
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.3' })
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.4' })

    const items = center.list()
    expect(items).toHaveLength(1)
    expect(items[0]!.metadata?.latestVersion).toBe('0.4.4')
    expect(center.delete('version-update')).toBe(true)
    expect(center.list()).toHaveLength(0)
  })

  it('updates the existing version notification when a newer latest is detected', () => {
    const center = new SystemNotificationCenter()
    let changed = 0
    center.subscribe(() => changed++)

    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.3' })
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.4' })

    const items = center.list()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'version-update',
      action: 'update-available',
      metadata: { latestVersion: '0.4.4' },
    })
    expect(changed).toBe(2)
  })

  it('resets restart-ready when a newer latest version is detected', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {},
      readInstalledVersion: async () => '0.4.3',
    })
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.3' })
    await center.update('version-update')
    await center.waitForUpdate()

    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.4' })

    expect(center.list()[0]).toMatchObject({
      action: 'update-available',
      metadata: { latestVersion: '0.4.4' },
    })
  })

  it('accepts the update in the background and settles to restart-ready afterwards', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {},
      readInstalledVersion: async () => '0.4.3',
    })
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.3' })

    const accepted = await center.update('version-update')

    // 请求不等安装结束：安装可能因为下载上百 MB 的原生二进制而跑很久。
    expect(accepted.action).toBe('updating')
    await center.waitForUpdate()
    expect(center.list()[0]!.action).toBe('restart-ready')
  })

  it('installs the concrete latest version instead of the latest tag', async () => {
    const installed: string[] = []
    const center = new SystemNotificationCenter({
      runUpdate: async (version) => {
        installed.push(version)
      },
      readInstalledVersion: async () => '0.14.4',
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await center.update('version-update')
    await center.waitForUpdate()

    expect(installed).toEqual(['0.14.4'])
  })

  it('does not spawn a second install while one is already running', async () => {
    let runs = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const center = new SystemNotificationCenter({
      runUpdate: async () => {
        runs += 1
        await gate
      },
      readInstalledVersion: async () => '0.14.4',
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await center.update('version-update')
    const second = await center.update('version-update')

    expect(runs).toBe(1)
    expect(second.action).toBe('updating')
    release()
    await center.waitForUpdate()
  })

  it('records install progress into the notification metadata', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async (_version, ctx) => {
        ctx.onOutput('Progress: resolved 400, reused 380\n')
        ctx.onOutput('Tarball download average speed is below 64 KiB/s\n')
      },
      readInstalledVersion: async () => '0.14.4',
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await center.update('version-update')
    await center.waitForUpdate()

    const item = center.list()[0]!
    expect(item.metadata?.updateStartedAt).toMatch(/^\d+$/)
    expect(item.metadata?.updateCommand).toContain('@yorz/cli@0.14.4')
    expect(item.metadata?.updateLog).toContain('Progress: resolved 400')
  })

  it('never overrides the pnpm store configured by the user', async () => {
    let planned: UpdateCommandPlan | undefined
    const center = new SystemNotificationCenter({
      packageManager: 'pnpm',
      runUpdate: async (_version, ctx) => {
        planned = ctx.command
      },
      readInstalledVersion: async () => '0.14.4',
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await center.update('version-update')
    await center.waitForUpdate()

    const item = center.list()[0]!
    // 实测 `pnpm add -g` 始终用全局 store，与 cwd 无关
    // （cwd 下放 `store-dir=` 的 .npmrc 也不会被全局安装采纳），
    // 所以不需要、也不应该往命令里塞 --config.store-dir：那会覆盖用户自己配的 store。
    expect(item.metadata?.updateCommand).toBe('pnpm add -g @yorz/cli@0.14.4')
    expect(item.metadata?.updateCommand).not.toContain('store-dir')
    expect(item.metadata?.updateStoreDir).toBeUndefined()
    // 通知里展示的命令与真正 spawn 的命令必须是同一份。
    expect(planned?.text).toBe(item.metadata?.updateCommand)
  })

  it('runs the install child process in the home directory', async () => {
    const outcome = await runProcess(
      process.execPath,
      ['-e', 'process.stdout.write(process.cwd())'],
      { cwd: homedir() },
    )
    expect(outcome.code).toBe(0)
    // cwd 固定到 $HOME 是为了确定性：服务启动目录被删掉时，
    // spawn 到已消失的 cwd 会直接 ENOENT，更新就再也跑不起来。
    expect(outcome.stdout.trim()).toBe(homedir())
  })

  it('cancels a running update and reports it as cancelled', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async (_version, ctx) => {
        await new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener(
            'abort',
            () => reject(new UpdateProcessError('更新已取消', 'cancelled')),
            { once: true },
          )
        })
      },
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await center.update('version-update')
    const cancelled = await center.cancel('version-update')

    expect(cancelled.action).toBe('update-available')
    expect(cancelled.metadata?.error).toBe('更新已取消')
  })

  it('fails the update when the installed version did not change', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {},
      readInstalledVersion: async () => '0.14.2',
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await center.update('version-update')
    await center.waitForUpdate()

    expect(center.list()[0]).toMatchObject({
      action: 'update-available',
      metadata: { error: expect.stringContaining('0.14.2') },
    })
  })

  it('skips the version check when the installed version cannot be read', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {},
      readInstalledVersion: async () => null,
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await center.update('version-update')
    await center.waitForUpdate()

    expect(center.list()[0]!.action).toBe('restart-ready')
  })

  it('surfaces the install failure reason on the notification', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {
        throw new Error('pnpm exited with 1: ERR_PNPM_META_FETCH_FAIL')
      },
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await center.update('version-update')
    await center.waitForUpdate()

    expect(center.list()[0]?.metadata?.error).toContain('ERR_PNPM_META_FETCH_FAIL')
  })

  it('clears a previous failure reason when a new update starts', async () => {
    let shouldFail = true
    const center = new SystemNotificationCenter({
      runUpdate: async () => {
        if (shouldFail) throw new Error('boom')
      },
      readInstalledVersion: async () => '0.14.4',
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })
    await center.update('version-update')
    await center.waitForUpdate()
    expect(center.list()[0]?.metadata?.error).toBe('boom')

    shouldFail = false
    await center.update('version-update')
    await center.waitForUpdate()

    expect(center.list()[0]?.action).toBe('restart-ready')
    expect(center.list()[0]?.metadata?.error).toBeUndefined()
  })

  it('serves global notification routes', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const center = new SystemNotificationCenter({
      runUpdate: async () => {
        await gate
      },
      readInstalledVersion: async () => '0.4.3',
    })
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.3' })
    const app = createApp({
      registry: new ProjectRegistry(),
      systemNotifications: center,
      disableAuth: true,
    })

    const list = await app.request('/api/system-notifications')
    expect(list.status).toBe(200)
    expect(await list.json()).toMatchObject([{ id: 'version-update' }])

    const update = await app.request('/api/system-notifications/version-update/update', {
      method: 'POST',
    })
    expect(update.status).toBe(200)
    expect(await update.json()).toMatchObject({ action: 'updating' })

    release()
    await center.waitForUpdate()
    const settled = await app.request('/api/system-notifications')
    expect(await settled.json()).toMatchObject([{ action: 'restart-ready' }])

    const del = await app.request('/api/system-notifications/version-update', { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(center.list()).toHaveLength(0)
  })

  it('serves the cancel route', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async (_version, ctx) => {
        await new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener(
            'abort',
            () => reject(new UpdateProcessError('更新已取消', 'cancelled')),
            { once: true },
          )
        })
      },
    })
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.3' })
    const app = createApp({
      registry: new ProjectRegistry(),
      systemNotifications: center,
      disableAuth: true,
    })

    await app.request('/api/system-notifications/version-update/update', { method: 'POST' })

    const missing = await app.request('/api/system-notifications/nope/cancel', { method: 'POST' })
    expect(missing.status).toBe(404)

    const cancel = await app.request('/api/system-notifications/version-update/cancel', {
      method: 'POST',
    })
    expect(cancel.status).toBe(200)
    expect(await cancel.json()).toMatchObject({ action: 'update-available' })
  })
})

describe('global install execution', () => {
  it.skipIf(process.platform === 'win32')(
    'reports the command output when the install fails',
    async () => {
      await expect(installGlobalPackage('sh', ['-c', 'echo boom >&2; exit 3'])).rejects.toThrow(
        /exited with 3: boom/,
      )
    },
  )

  it.skipIf(process.platform === 'win32')(
    'resolves when the install command succeeds',
    async () => {
      await expect(installGlobalPackage('sh', ['-c', 'exit 0'])).resolves.toBeUndefined()
    },
  )
})

describe('install watchdog', () => {
  it.skipIf(process.platform === 'win32')(
    'terminates a silent install command after the idle timeout',
    async () => {
      await expect(runProcess('sh', ['-c', 'sleep 30'], { idleTimeoutMs: 200 })).rejects.toThrow(
        /没有任何输出/,
      )
    },
  )

  it.skipIf(process.platform === 'win32')(
    'terminates the install command after the absolute limit',
    async () => {
      await expect(
        runProcess('sh', ['-c', 'echo hi; sleep 30'], { timeoutMs: 300 }),
      ).rejects.toThrow(/上限/)
    },
  )

  it.skipIf(process.platform === 'win32')('kills the child process on timeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yorz-update-'))
    const pidFile = join(dir, 'pid')
    try {
      await expect(
        runProcess('sh', ['-c', `echo $$ > ${pidFile}; sleep 5`], { idleTimeoutMs: 200 }),
      ).rejects.toThrow(/没有任何输出/)
      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      expect(Number.isFinite(pid)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 500))
      // 进程必须已经被终止（不存在），否则就等于「杀不掉」。
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('reports cancellation instead of a failure', async () => {
    const controller = new AbortController()
    const pending = runProcess('sh', ['-c', 'sleep 30'], { signal: controller.signal })
    setTimeout(() => controller.abort(), 100)
    await expect(pending).rejects.toThrow(/已取消/)
  })

  it('reports the failure reason on the update process error', () => {
    const err = new UpdateProcessError('boom', 'idle-timeout', 'output')
    expect(err.reason).toBe('idle-timeout')
    expect(err.output).toBe('output')
    expect(describeUpdateError(err, '0.14.6')).toContain('可在终端手动执行')
  })

  it('reads timeout overrides from the environment', () => {
    const previous = process.env.YORZ_UPDATE_TIMEOUT_MS
    try {
      process.env.YORZ_UPDATE_TIMEOUT_MS = '1234'
      expect(readTimeoutFromEnv('YORZ_UPDATE_TIMEOUT_MS', 60_000)).toBe(1234)
      process.env.YORZ_UPDATE_TIMEOUT_MS = 'not-a-number'
      expect(readTimeoutFromEnv('YORZ_UPDATE_TIMEOUT_MS', 60_000)).toBe(60_000)
      delete process.env.YORZ_UPDATE_TIMEOUT_MS
      expect(readTimeoutFromEnv('YORZ_UPDATE_TIMEOUT_MS', 60_000)).toBe(60_000)
    } finally {
      if (previous === undefined) delete process.env.YORZ_UPDATE_TIMEOUT_MS
      else process.env.YORZ_UPDATE_TIMEOUT_MS = previous
    }
  })

  it('formats durations for the user facing messages', () => {
    expect(formatDuration(0)).toBe('0 秒')
    expect(formatDuration(45_000)).toBe('45 秒')
    expect(formatDuration(65_000)).toBe('1 分 5 秒')
    expect(formatDuration(120_000)).toBe('2 分钟')
  })

  it('injects the package manager download speed floor into the install environment', () => {
    expect(buildInstallEnv()).toEqual({ PNPM_CONFIG_FETCH_MIN_SPEED_KI_BPS: '64' })
  })

  it('recognises the package manager release-age cooldown and gives an actionable hint', () => {
    const message = 'ERR_PNPM_MINIMUM_RELEASE_AGE_DENIED 0.14.6 does not meet the minimumReleaseAge'
    expect(isReleaseAgeBlocked(message)).toBe(true)
    expect(isReleaseAgeBlocked('ERR_PNPM_META_FETCH_FAIL')).toBe(false)
    const guidance = releaseAgeGuidance('0.14.6')
    expect(guidance).toContain('--config.minimum-release-age=0')
    expect(guidance).toContain('0.14.6')
    expect(describeUpdateError(new Error(message), '0.14.6')).toContain(
      '--config.minimum-release-age=0',
    )
  })

  it('describes the install command for the user', () => {
    expect(describeInstallCommand('0.14.6')).toContain('@yorz/cli@0.14.6')
  })
})
