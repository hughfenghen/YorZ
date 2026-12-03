import type { SystemNotification } from './api.js'

export interface WaitForNotificationResetOptions {
  id: string
  list: () => Promise<SystemNotification[]>
  intervalMs?: number
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
}

const DEFAULT_INTERVAL_MS = 200
const DEFAULT_TIMEOUT_MS = 8000

/** 更新进行中时界面要展示的进度摘要。 */
export interface UpdatingSummary {
  /** 已经过的秒数；没有起始时间时为 0。 */
  elapsedSeconds: number
  /** 最近一条安装输出；没有输出时为空串。 */
  lastLine: string
  /** 正在执行的安装命令；没有时为空串。 */
  command: string
}

/**
 * 更新已用时（秒）。服务端把起始时间写进 `metadata.updateStartedAt`，
 * 由前端按本地时钟算，避免服务端每秒推一次。
 */
export function updateElapsedSeconds(
  metadata: Record<string, string> | undefined,
  now: number,
): number {
  const started = Number(metadata?.updateStartedAt)
  if (!Number.isFinite(started) || started <= 0) return 0
  return Math.max(0, Math.floor((now - started) / 1000))
}

/** 归纳更新中的进度信息：已用时 + 最近一条安装输出 + 安装命令。 */
export function summarizeUpdating(
  metadata: Record<string, string> | undefined,
  now: number,
): UpdatingSummary {
  const lines = (metadata?.updateLog ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return {
    elapsedSeconds: updateElapsedSeconds(metadata, now),
    lastLine: lines[lines.length - 1] ?? '',
    command: metadata?.updateCommand ?? '',
  }
}

/** 把秒数格式化成「1 分 05 秒」这样的短文案。 */
export function formatElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0 秒'
  const total = Math.floor(seconds)
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  if (minutes < 60) return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`
}

export async function waitForNotificationReset({
  id,
  list,
  intervalMs = DEFAULT_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleep = delay,
}: WaitForNotificationResetOptions): Promise<boolean> {
  const step = Math.max(1, intervalMs)
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / step) + 1)

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const items = await list()
      if (!items.some((item) => item.id === id)) return true
    } catch {
      // The service may be between stop and start during restart.
    }
    if (attempt < maxAttempts - 1) await sleep(step)
  }

  return false
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}
