import { describe, expect, it } from 'vitest'
import { probeOpencodeGeneration } from '../agent-sdk/opencode-binary.js'

/** 造一个带 `code` 的 exec 错误，形状与 `child_process.execFile` 抛出的保持一致。 */
function execError(code: string): Error & { code: string } {
  return Object.assign(new Error(`spawn ${code}`), { code })
}

describe('probeOpencodeGeneration', () => {
  it('parses v2 and v1 version strings', async () => {
    expect(await probeOpencodeGeneration('/x', async () => 'opencode v2.4.2\n')).toBe('v2')
    expect(await probeOpencodeGeneration('/x', async () => '1.19.3\n')).toBe('v1')
  })

  it('reports a file that cannot be executed as broken', async () => {
    // @opencode/cli 的 postinstall 被跳过时，bin/opencode.exe 是一个无 shebang 的占位脚本。
    await expect(
      probeOpencodeGeneration('/x', async () => {
        throw execError('ENOEXEC')
      }),
    ).resolves.toBe('broken')
    await expect(
      probeOpencodeGeneration('/x', async () => {
        throw execError('EACCES')
      }),
    ).resolves.toBe('broken')
  })

  it('keeps runnable-but-unrecognizable binaries as unknown', async () => {
    // 超时/非零退出：文件本身能执行，只是版本串认不出来，不该被丢弃。
    await expect(
      probeOpencodeGeneration('/x', async () => {
        throw Object.assign(new Error('killed'), { killed: true, code: null })
      }),
    ).resolves.toBe('unknown')
    expect(await probeOpencodeGeneration('/x', async () => '')).toBe('unknown')
  })
})
