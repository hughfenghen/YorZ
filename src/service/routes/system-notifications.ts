import { Hono } from 'hono'
import type { SystemNotificationCenter } from '../system-notifications.js'

export function createSystemNotificationsRoutes(center: SystemNotificationCenter): Hono {
  const app = new Hono()

  app.get('/system-notifications', (c) => c.json(center.list()))

  app.delete('/system-notifications/:id', (c) => {
    const ok = center.delete(c.req.param('id'))
    if (!ok) return c.json({ error: 'notification not found' }, 404)
    return c.json({ ok: true })
  })

  app.post('/system-notifications/:id/update', async (c) => {
    try {
      // 后台受理：安装可能耗时很久（要下载上百 MB 的原生二进制），
      // 请求不等它结束，终态经 SSE 推送。
      const notification = await center.update(c.req.param('id'))
      return c.json(notification)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message === 'notification not found' ? 404 : 400
      return c.json({ error: message }, status)
    }
  })

  app.post('/system-notifications/:id/cancel', async (c) => {
    try {
      const notification = await center.cancel(c.req.param('id'))
      return c.json(notification)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message === 'notification not found' ? 404 : 400
      return c.json({ error: message }, status)
    }
  })

  app.post('/system-notifications/:id/restart', async (c) => {
    try {
      const notification = await center.restart(c.req.param('id'))
      return c.json(notification)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message === 'notification not found' ? 404 : 400
      return c.json({ error: message }, status)
    }
  })

  return app
}
