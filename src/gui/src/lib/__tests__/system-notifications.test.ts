import { describe, expect, it } from 'vitest'
import {
  formatElapsed,
  summarizeUpdating,
  updateElapsedSeconds,
  waitForNotificationReset,
} from '../system-notifications.js'
import type { SystemNotification } from '../api.js'

describe('waitForNotificationReset', () => {
  it('resolves immediately when the notification is already gone', async () => {
    const calls: string[] = []
    const ok = await waitForNotificationReset({
      id: 'version-update',
      list: async () => {
        calls.push('list')
        return []
      },
      sleep: async () => {
        calls.push('sleep')
      },
    })

    expect(ok).toBe(true)
    expect(calls).toEqual(['list'])
  })

  it('waits through restart connection errors until the notification disappears', async () => {
    const versionUpdate = notification('version-update')
    const responses: Array<SystemNotification[] | Error> = [
      [versionUpdate],
      new Error('service restarting'),
      [],
    ]
    const sleeps: number[] = []

    const ok = await waitForNotificationReset({
      id: 'version-update',
      intervalMs: 25,
      timeoutMs: 100,
      list: async () => {
        const next = responses.shift()
        if (next instanceof Error) throw next
        return next ?? []
      },
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    expect(ok).toBe(true)
    expect(sleeps).toEqual([25, 25])
  })

  it('returns false after the timeout budget is exhausted', async () => {
    const sleeps: number[] = []
    const ok = await waitForNotificationReset({
      id: 'version-update',
      intervalMs: 50,
      timeoutMs: 100,
      list: async () => [notification('version-update')],
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    expect(ok).toBe(false)
    expect(sleeps).toEqual([50, 50])
  })
})

function notification(id: string): SystemNotification {
  return {
    id,
    kind: 'version-update',
    title: 'YorZ update available',
    message: 'YorZ update available',
    createdAt: 1,
    updatedAt: 1,
    action: 'restart-ready',
  }
}

describe('update progress summary', () => {
  it('reports zero elapsed time without a start timestamp', () => {
    expect(updateElapsedSeconds(undefined, 1_000)).toBe(0)
    expect(updateElapsedSeconds({ updateStartedAt: 'nope' }, 1_000)).toBe(0)
  })

  it('computes the elapsed seconds from the start timestamp', () => {
    expect(updateElapsedSeconds({ updateStartedAt: '1000' }, 61_500)).toBe(60)
    // 时钟回拨时不得出现负数。
    expect(updateElapsedSeconds({ updateStartedAt: '1000' }, 500)).toBe(0)
  })

  it('summarises the last install output line and the running command', () => {
    const summary = summarizeUpdating(
      {
        updateStartedAt: '1000',
        updateCommand: 'pnpm add -g @yorz/cli@0.14.6',
        updateLog: 'first line\nsecond line\n',
      },
      121_000,
    )

    expect(summary.elapsedSeconds).toBe(120)
    expect(summary.lastLine).toBe('second line')
    expect(summary.command).toBe('pnpm add -g @yorz/cli@0.14.6')
  })

  it('returns an empty summary when the update has no progress yet', () => {
    const summary = summarizeUpdating(undefined, 1_000)
    expect(summary).toEqual({ elapsedSeconds: 0, lastLine: '', command: '' })
  })

  it('formats the elapsed time for the user', () => {
    expect(formatElapsed(0)).toBe('0 秒')
    expect(formatElapsed(45)).toBe('45 秒')
    expect(formatElapsed(65)).toBe('1 分 5 秒')
    expect(formatElapsed(120)).toBe('2 分钟')
    expect(formatElapsed(3700)).toBe('1 小时 1 分')
  })
})
