import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import {
  OPENCODE_V2_PACKAGE,
  OPENCODE_V2_VERSION_RANGE,
  OpencodeV2RuntimeManager,
  detectOpencodeV2Runtime,
  opencodeV2InstallCommand,
} from '../agent-sdk/opencode-v2-runtime.js'
import { createAgentRuntimeRoutes } from '../routes/agent-runtime.js'

describe('opencode v2 runtime', () => {
  it('installs the pinned minor version of the opencode v2 cli', () => {
    const command = opencodeV2InstallCommand(
      { npm_config_user_agent: 'pnpm/12.21.0' } as NodeJS.ProcessEnv,
      [],
    )
    expect(command).toBe(`pnpm add -g ${OPENCODE_V2_PACKAGE}@${OPENCODE_V2_VERSION_RANGE}`)
    // 区间必须锁在 ~2.4.2：跨小版本会触发 263MB 平台二进制整包重下。
    expect(OPENCODE_V2_VERSION_RANGE).toBe('~2.4.2')
  })

  it('reports the runtime as available when a candidate is found', async () => {
    const status = await detectOpencodeV2Runtime({
      detect: async () => ({ file: '/usr/bin/opencode', source: 'path' }),
    })
    expect(status.available).toBe(true)
    expect(status.source).toBe('path')
    expect(status.cli).toBe('/usr/bin/opencode')
    expect(status.installCommand).toContain(OPENCODE_V2_PACKAGE)
  })

  it('reports the runtime as missing with an install command when nothing is found', async () => {
    const status = await detectOpencodeV2Runtime({
      detect: async () => undefined,
    })
    expect(status.available).toBe(false)
    expect(status.source).toBe('none')
    expect(status.cli).toBeUndefined()
    expect(status.installCommand).toContain(`${OPENCODE_V2_PACKAGE}@${OPENCODE_V2_VERSION_RANGE}`)
  })

  it('installs on demand and refuses to start a second install', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const manager = new OpencodeV2RuntimeManager({
      detect: async () => undefined,
      install: async (cmd, args) => {
        calls.push({ cmd, args })
        await gate
      },
    })

    expect(manager.startInstall()).toEqual({ started: true })
    // 已经在装：再点一次不能再拉起第二个包管理器进程（会阻塞在 store 锁上）。
    expect(manager.startInstall().started).toBe(false)
    await Promise.resolve()

    const running = await manager.status()
    expect(running.installing).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args.join(' ')).toContain(
      `${OPENCODE_V2_PACKAGE}@${OPENCODE_V2_VERSION_RANGE}`,
    )

    release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await manager.status()).installing).toBe(false)
  })

  it('records the install failure reason', async () => {
    const manager = new OpencodeV2RuntimeManager({
      detect: async () => undefined,
      install: async () => {
        throw new Error('pnpm exited with 1')
      },
    })
    manager.startInstall()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const status = await manager.status()
    expect(status.installing).toBe(false)
    expect(status.error).toContain('pnpm exited with 1')
  })

  it('serves the runtime status and the install trigger over HTTP', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const manager = new OpencodeV2RuntimeManager({
      detect: async () => undefined,
      install: async () => {
        await gate
      },
    })
    const app = new Hono()
    app.route('/api', createAgentRuntimeRoutes(manager))

    const status = await app.request('/api/agent-runtime/opencode-v2')
    expect(status.status).toBe(200)
    const body = (await status.json()) as { available: boolean; installCommand: string }
    expect(body.available).toBe(false)
    expect(body.installCommand).toContain(OPENCODE_V2_PACKAGE)

    const install = await app.request('/api/agent-runtime/opencode-v2/install', { method: 'POST' })
    expect(install.status).toBe(200)
    expect(await install.json()).toEqual({ started: true })

    // 第二次点安装：已经在装，必须拒绝而不是再拉起一个包管理器进程。
    const again = await app.request('/api/agent-runtime/opencode-v2/install', { method: 'POST' })
    expect(again.status).toBe(409)
    release()
  })
})
