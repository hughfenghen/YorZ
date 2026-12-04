import { Hono } from 'hono'
import type { OpencodeV2RuntimeManager } from '../agent-sdk/opencode-v2-runtime.js'

/**
 * Agent 运行时（外部 CLI）的状态与按需安装入口。
 *
 * opencode v2 的运行时不再随 YorZ 一起安装（平台二进制 263 MB 起），
 * 缺运行时时用户需要知道「怎么补上」——这个路由就是那条通路。
 */
export function createAgentRuntimeRoutes(manager: OpencodeV2RuntimeManager): Hono {
  const app = new Hono()

  app.get('/agent-runtime/opencode-v2', async (c) => {
    try {
      return c.json(await manager.status())
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return c.json({ error: message }, 500)
    }
  })

  app.post('/agent-runtime/opencode-v2/install', (c) => {
    const result = manager.startInstall()
    if (!result.started) {
      // 已经在装：再点一次不能再拉起第二个包管理器进程（会阻塞在 store 锁上）。
      return c.json({ error: result.error ?? 'install not started' }, 409)
    }
    return c.json({ started: true })
  })

  return app
}
