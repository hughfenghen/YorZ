import type { OpencodeV2RuntimeStatus } from './api.js'

/** opencode v2 适配器的 Agent id。 */
export const OPENCODE_V2_AGENT_ID = 'opencode-v2'

/** 缺运行时时的提示内容（纯数据，渲染交给组件）。 */
export interface RuntimeNotice {
  /** 提示级别：`warning` 缺失、`info` 安装中、`error` 安装失败。 */
  tone: 'warning' | 'info' | 'error'
  /** 「一键安装」按钮是否可点（安装中要禁用，避免拉起第二个包管理器进程）。 */
  canInstall: boolean
  /** 可整行复制到终端的安装命令。 */
  command: string
  /** 最近的安装输出。 */
  log: string
  /** 失败原因。 */
  error?: string
}

/**
 * 判定要不要给用户「缺 opencode v2 运行时」的引导。
 *
 * 规则：
 * - 不是 opencode v2 适配器 → 不提示；
 * - 运行时可用 → 不提示（用户已有 PATH / 桌面版 / `OPENCODE_V2_CLI` 上的 v2）；
 * - 状态还没拿到 → 不提示（避免闪一下「缺运行时」）；
 * - 其余 → 提示，并按「安装中 / 安装失败 / 尚未安装」区分语气。
 *
 * @returns 需要提示时返回内容，不需要时返回 null。
 */
export function describeRuntimeNotice(
  agentId: string,
  status: OpencodeV2RuntimeStatus | null | undefined,
): RuntimeNotice | null {
  if (agentId !== OPENCODE_V2_AGENT_ID) return null
  if (!status) return null
  if (status.available) return null
  return {
    tone: status.installing ? 'info' : status.error ? 'error' : 'warning',
    canInstall: !status.installing,
    command: status.installCommand ?? '',
    log: status.log ?? '',
    ...(status.error ? { error: status.error } : {}),
  }
}
