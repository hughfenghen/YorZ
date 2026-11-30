import { describe, expect, it } from 'vitest'
import {
  SystemNotificationCenter,
  compareVersions,
  installGlobalPackage,
  resolveGlobalInstallCommand,
  resolveRestartCommand,
  resolveVersionCommand,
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

    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.4' })

    expect(center.list()[0]).toMatchObject({
      action: 'update-available',
      metadata: { latestVersion: '0.4.4' },
    })
  })

  it('moves version update action to restart-ready after update succeeds', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {},
      readInstalledVersion: async () => '0.4.3',
    })
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.3' })

    const item = await center.update('version-update')

    expect(item.action).toBe('restart-ready')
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

    expect(installed).toEqual(['0.14.4'])
  })

  it('fails the update when the installed version did not change', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {},
      readInstalledVersion: async () => '0.14.2',
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await expect(center.update('version-update')).rejects.toThrow(/still 0\.14\.2/)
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

    const item = await center.update('version-update')

    expect(item.action).toBe('restart-ready')
  })

  it('surfaces the install failure reason on the notification', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {
        throw new Error('pnpm exited with 1: ERR_PNPM_META_FETCH_FAIL')
      },
    })
    center.upsertVersionUpdate({ current: '0.14.2', latest: '0.14.4' })

    await expect(center.update('version-update')).rejects.toThrow('ERR_PNPM_META_FETCH_FAIL')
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
    await expect(center.update('version-update')).rejects.toThrow('boom')
    expect(center.list()[0]?.metadata?.error).toBe('boom')

    shouldFail = false
    const item = await center.update('version-update')

    expect(item.action).toBe('restart-ready')
    expect(item.metadata?.error).toBeUndefined()
  })

  it('serves global notification routes', async () => {
    const center = new SystemNotificationCenter({
      runUpdate: async () => {},
      readInstalledVersion: async () => '0.4.3',
    })
    center.upsertVersionUpdate({ current: '0.4.2', latest: '0.4.3' })
    const app = createApp({ registry: new ProjectRegistry(), systemNotifications: center, disableAuth: true })

    const list = await app.request('/api/system-notifications')
    expect(list.status).toBe(200)
    expect(await list.json()).toMatchObject([{ id: 'version-update' }])

    const update = await app.request('/api/system-notifications/version-update/update', {
      method: 'POST',
    })
    expect(update.status).toBe(200)
    expect(await update.json()).toMatchObject({ action: 'restart-ready' })

    const del = await app.request('/api/system-notifications/version-update', { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(center.list()).toHaveLength(0)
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
