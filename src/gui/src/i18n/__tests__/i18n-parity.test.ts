import { describe, expect, it } from 'vitest'
import { zhCN } from '../zh-CN.js'
import { en } from '../en.js'

/** 收集词典里所有叶子键的路径（如 `systemNotifications.update`）。 */
function leafKeys(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null) return [prefix]
  const out: string[] = []
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    out.push(...leafKeys(child, path))
  }
  return out
}

describe('i18n dictionaries', () => {
  it('keeps zh-CN and en in sync', () => {
    // 两端各自维护词典（刻意不合流），但键集合必须一致：
    // 少一个键就是运行时回落到 key 本身，用户看到的是 "agentRuntime.install" 这种原文。
    expect(leafKeys(en).sort()).toEqual(leafKeys(zhCN).sort())
  })

  it('covers the new system-notification and runtime-notice keys', () => {
    const zh = leafKeys(zhCN)
    expect(zh).toContain('systemNotifications.cancelUpdate')
    expect(zh).toContain('agentRuntime.install')
    expect(zh).toContain('agentRuntime.missingTitle')
    expect(zh).toContain('agentRuntime.installing')
  })
})
