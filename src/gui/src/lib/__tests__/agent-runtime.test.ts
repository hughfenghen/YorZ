import { describe, expect, it } from 'vitest'
import { describeRuntimeNotice, OPENCODE_V2_AGENT_ID } from '../agent-runtime.js'
import type { OpencodeV2RuntimeStatus } from '../api.js'

function status(overrides: Partial<OpencodeV2RuntimeStatus> = {}): OpencodeV2RuntimeStatus {
  return {
    available: false,
    source: 'none',
    installCommand: 'pnpm add -g @opencode/cli@~2.4.2',
    installing: false,
    log: '',
    ...overrides,
  }
}

describe('agent runtime notice', () => {
  it('stays quiet for agents that do not need an external runtime', () => {
    expect(describeRuntimeNotice('claude', status())).toBeNull()
    expect(describeRuntimeNotice('opencode', status())).toBeNull()
    expect(describeRuntimeNotice('codex', status())).toBeNull()
  })

  it('stays quiet when the runtime is already available', () => {
    expect(
      describeRuntimeNotice(OPENCODE_V2_AGENT_ID, status({ available: true, source: 'path' })),
    ).toBeNull()
  })

  it('stays quiet before the runtime status is known', () => {
    expect(describeRuntimeNotice(OPENCODE_V2_AGENT_ID, null)).toBeNull()
    expect(describeRuntimeNotice(OPENCODE_V2_AGENT_ID, undefined)).toBeNull()
  })

  it('warns with the install command when the runtime is missing', () => {
    const notice = describeRuntimeNotice(OPENCODE_V2_AGENT_ID, status())
    expect(notice?.tone).toBe('warning')
    expect(notice?.canInstall).toBe(true)
    expect(notice?.command).toBe('pnpm add -g @opencode/cli@~2.4.2')
  })

  it('shows progress while the runtime is being installed', () => {
    const notice = describeRuntimeNotice(
      OPENCODE_V2_AGENT_ID,
      status({ installing: true, log: 'Progress: resolved 12' }),
    )
    expect(notice?.tone).toBe('info')
    // 安装中必须禁用按钮：再点一次会拉起第二个包管理器进程。
    expect(notice?.canInstall).toBe(false)
    expect(notice?.log).toBe('Progress: resolved 12')
  })

  it('surfaces the install failure reason', () => {
    const notice = describeRuntimeNotice(
      OPENCODE_V2_AGENT_ID,
      status({ error: 'pnpm exited with 1' }),
    )
    expect(notice?.tone).toBe('error')
    expect(notice?.canInstall).toBe(true)
    expect(notice?.error).toBe('pnpm exited with 1')
  })
})
