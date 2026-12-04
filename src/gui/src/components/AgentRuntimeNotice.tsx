import { Show, createEffect, createSignal, onCleanup, type Component } from 'solid-js'
import { Download, Loader2 } from 'lucide-solid'
import { api, type OpencodeV2RuntimeStatus } from '../lib/api.js'
import { describeRuntimeNotice, OPENCODE_V2_AGENT_ID } from '../lib/agent-runtime.js'
import { Button } from './ui/button.jsx'
import { toast } from './ui/toast.jsx'
import { t } from '../i18n/index.js'

/** 安装状态的轮询间隔（毫秒）：安装期间靠它刷新进度。 */
const POLL_INTERVAL_MS = 1500

/**
 * opencode v2 运行时缺失时的引导。
 *
 * opencode v2 的运行时不再随 YorZ 一起安装（平台二进制 263 MB 起），
 * 缺运行时时适配器会不可用——这里给出「一键安装」与可复制的终端命令，
 * 免得用户只看到一句「未找到 opencode v2」而不知道怎么办。
 */
export const AgentRuntimeNotice: Component<{ agentId: string; active?: boolean }> = (props) => {
  const [status, setStatus] = createSignal<OpencodeV2RuntimeStatus | null>(null)
  const [busy, setBusy] = createSignal(false)

  createEffect(() => {
    const agentId = props.agentId
    // 只在弹窗打开时才探测：探测要真的把候选跑一遍 `--version`，
    // 不该在应用启动时无条件付这个成本。
    if (agentId !== OPENCODE_V2_AGENT_ID || props.active === false) {
      setStatus(null)
      return
    }
    let cancelled = false
    let timer: number | undefined
    const load = async (): Promise<void> => {
      try {
        const next = await api.getOpencodeV2Runtime()
        if (cancelled) return
        setStatus(next)
        // 安装期间持续轮询，装完即停。
        if (next.installing) timer = window.setTimeout(() => void load(), POLL_INTERVAL_MS)
      } catch {
        // 服务不可用时静默：设置弹窗不该因为一次探测失败而报错。
        if (!cancelled) setStatus(null)
      }
    }
    void load()
    onCleanup(() => {
      cancelled = true
      if (timer) window.clearTimeout(timer)
    })
  })

  const notice = () => describeRuntimeNotice(props.agentId, status())

  async function install(): Promise<void> {
    setBusy(true)
    try {
      await api.installOpencodeV2Runtime()
      setStatus(await api.getOpencodeV2Runtime())
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function copyCommand(): Promise<void> {
    const command = notice()?.command
    if (!command) return
    try {
      await navigator.clipboard.writeText(command)
      toast.success(t('agentRuntime.commandCopied'))
    } catch {
      toast.error(t('agentRuntime.commandCopyFailed'))
    }
  }

  return (
    <Show when={notice()}>
      {(current) => (
        <div class="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-sm">
          <p class="m-0 font-medium">
            <Show when={current().tone === 'error'} fallback={t('agentRuntime.missingTitle')}>
              {t('agentRuntime.installFailedTitle')}
            </Show>
          </p>
          <p class="mt-1 text-xs leading-5 text-muted-foreground">
            <Show
              when={current().tone === 'error'}
              fallback={t('agentRuntime.missingMessage', { command: current().command })}
            >
              {t('agentRuntime.installFailedMessage', { error: current().error ?? '' })}
            </Show>
          </p>
          <Show when={current().log}>
            <p class="mt-1 truncate font-mono text-xs text-muted-foreground" title={current().log}>
              {current().log}
            </p>
          </Show>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              class="h-7"
              disabled={!current().canInstall || busy()}
              onClick={() => void install()}
            >
              <Show
                when={current().canInstall}
                fallback={<Loader2 class="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              >
                <Download class="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              </Show>
              {current().canInstall ? t('agentRuntime.install') : t('agentRuntime.installing')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              class="h-7"
              onClick={() => void copyCommand()}
            >
              {t('agentRuntime.copyCommand')}
            </Button>
          </div>
          <p class="mt-1 font-mono text-xs text-muted-foreground">{current().command}</p>
        </div>
      )}
    </Show>
  )
}
