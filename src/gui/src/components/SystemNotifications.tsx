import { For, Show, createEffect, createSignal, onCleanup, type JSX } from 'solid-js'
import { Bell, RotateCw, Trash2, X } from 'lucide-solid'
import { api, type SystemNotification } from '../lib/api.js'
import { subscribeSystemNotifications } from '../lib/sse.js'
import { connected, watchConnection } from '../lib/connection.js'
import {
  formatElapsed,
  summarizeUpdating,
  waitForNotificationReset,
} from '../lib/system-notifications.js'
import { t } from '../i18n/index.js'
import { Button } from './ui/button.jsx'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from './ui/popover.jsx'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.jsx'

export function SystemNotifications(): JSX.Element {
  const [items, setItems] = createSignal<SystemNotification[]>([])
  const [busyId, setBusyId] = createSignal<string | null>(null)
  // 更新进行中时用来算「已用时」的本地时钟。
  const [now, setNow] = createSignal(Date.now())

  // 订阅实时通道健康：服务意外中断时拉不到服务端通知列表，断连提示只能由前端
  // 连接信号驱动。
  watchConnection()

  async function load(): Promise<void> {
    try {
      setItems(await api.listSystemNotifications())
    } catch {
      // Header notifications are non-critical; keep the shell usable.
    }
  }

  createEffect(() => {
    void load()
    const unsubscribe = subscribeSystemNotifications(() => void load())
    onCleanup(unsubscribe)
  })

  // 只有存在「更新中」的通知时才需要走秒，避免无谓的重渲染。
  createEffect(() => {
    const updating = items().some((item) => item.action === 'updating')
    if (!updating) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => window.clearInterval(timer))
  })

  async function remove(id: string): Promise<void> {
    setBusyId(id)
    try {
      await api.deleteSystemNotification(id)
      await load()
    } finally {
      setBusyId(null)
    }
  }

  async function update(id: string): Promise<void> {
    setBusyId(id)
    try {
      await api.updateSystemNotification(id)
      await load()
    } finally {
      setBusyId(null)
    }
  }

  async function cancelUpdate(id: string): Promise<void> {
    setBusyId(id)
    try {
      await api.cancelSystemNotification(id)
      await load()
    } finally {
      setBusyId(null)
    }
  }

  async function restart(id: string): Promise<void> {
    setBusyId(id)
    try {
      await api.restartSystemNotification(id)
      setItems((current) => current.filter((item) => item.id !== id))
      await waitForNotificationReset({ id, list: api.listSystemNotifications })
      window.location.reload()
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Show when={items().length > 0 || !connected()}>
      <Popover placement="bottom-start">
        <PopoverTrigger
          as={Button}
          variant="ghost"
          size="icon"
          class="relative h-8 w-8"
          title={t('systemNotifications.title')}
        >
          <Bell class="h-4 w-4" />
          <span class="absolute right-2 top-2 h-2 w-2 rounded-full bg-destructive" />
        </PopoverTrigger>
        <PopoverContent class="w-[26rem] max-w-[calc(100vw-2rem)] p-0">
          <div class="border-b px-3 py-2">
            <PopoverTitle class="text-sm font-semibold">
              {t('systemNotifications.title')}
            </PopoverTitle>
          </div>
          <div class="max-h-96 overflow-auto p-2">
            {/* 断连提示：前端合成，置顶于服务端通知之上，无操作按钮。服务重新上线后
                connected() 翻回 true，本行随之消失。 */}
            <Show when={!connected()}>
              <div class="rounded-md px-2 py-2 text-sm">
                <div class="flex items-center gap-3">
                  <div class="min-w-0 flex-1">
                    <div class="font-medium text-destructive">
                      {t('systemNotifications.disconnectedTitle')}
                    </div>
                    <p class="mt-1 text-xs leading-5 text-muted-foreground">
                      {t('systemNotifications.disconnectedMessage')}{' '}
                      <code class="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
                        yorz serve start
                      </code>
                    </p>
                  </div>
                </div>
              </div>
            </Show>
            <For each={items()}>
              {(item) => {
                const summary = () => summarizeUpdating(item.metadata, now())
                return (
                  <div class="rounded-md px-2 py-2 text-sm">
                    <div class="flex items-center gap-3">
                      <div class="min-w-0 flex-1">
                        <div class="font-medium">{notificationTitle(item)}</div>
                        <p class="mt-1 text-xs leading-5 text-muted-foreground">
                          {notificationMessage(item)}
                        </p>
                        {/* 更新进行中：显示已用时与最近一条安装输出，
                            避免「更新中…」看起来像卡死。 */}
                        <Show when={item.action === 'updating'}>
                          <p
                            class="mt-1 truncate text-xs leading-5 text-muted-foreground"
                            title={summary().command || summary().lastLine}
                          >
                            {t('systemNotifications.updatingElapsed', {
                              elapsed: formatElapsed(summary().elapsedSeconds),
                            })}
                            <Show when={summary().lastLine}>
                              {' · '}
                              {t('systemNotifications.installOutput', {
                                output: summary().lastLine,
                              })}
                            </Show>
                          </p>
                        </Show>
                      </div>
                      <div class="flex shrink-0 items-center gap-1 self-center">
                        <Show when={item.kind === 'version-update'}>
                          <Show
                            when={item.action === 'restart-ready'}
                            fallback={
                              <Button
                                variant="ghost"
                                size="sm"
                                class="h-7 px-2 hover:bg-primary hover:bg-primary-foreground"
                                disabled={busyId() === item.id || item.action === 'updating'}
                                onClick={() => void update(item.id)}
                              >
                                <Show
                                  when={busyId() === item.id || item.action === 'updating'}
                                  fallback={t('systemNotifications.update')}
                                >
                                  <RotateCw class="mr-1 h-3.5 w-3.5 animate-spin" />
                                  {t('systemNotifications.updating')}
                                </Show>
                              </Button>
                            }
                          >
                            <Tooltip openDelay={150} closeDelay={0}>
                              <TooltipTrigger
                                as={Button}
                                variant="ghost"
                                size="sm"
                                class="h-7 px-2 hover:bg-primary hover:bg-primary-foreground"
                                disabled={busyId() === item.id}
                                onClick={() => void restart(item.id)}
                              >
                                {t('systemNotifications.restart')}
                              </TooltipTrigger>
                              <TooltipContent>
                                {t('systemNotifications.restartTooltip')}
                              </TooltipContent>
                            </Tooltip>
                          </Show>
                          {/* 更新进行中才给「取消」：安装可能卡在几百 MB 的下载上，
                              用户需要一条退路。 */}
                          <Show when={item.action === 'updating'}>
                            <Tooltip openDelay={150} closeDelay={0}>
                              <TooltipTrigger
                                as={Button}
                                variant="ghost"
                                size="sm"
                                class="h-7 px-2 hover:bg-primary hover:bg-primary-foreground"
                                disabled={busyId() === item.id}
                                onClick={() => void cancelUpdate(item.id)}
                              >
                                <X class="mr-1 h-3.5 w-3.5" />
                                {t('systemNotifications.cancelUpdate')}
                              </TooltipTrigger>
                              <TooltipContent>
                                {t('systemNotifications.cancelUpdateTooltip')}
                              </TooltipContent>
                            </Tooltip>
                          </Show>
                        </Show>
                        <Button
                          variant="ghost"
                          size="icon"
                          class="h-7 w-7 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                          title={t('systemNotifications.delete')}
                          disabled={busyId() === item.id}
                          onClick={() => void remove(item.id)}
                        >
                          <Trash2 class="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  </div>
                )
              }}
            </For>
          </div>
        </PopoverContent>
      </Popover>
    </Show>
  )
}

function notificationTitle(item: SystemNotification): string {
  if (item.kind === 'version-update') {
    return item.metadata?.error
      ? t('systemNotifications.updateFailedTitle')
      : t('systemNotifications.versionTitle')
  }
  return item.title
}

function notificationMessage(item: SystemNotification): string {
  if (item.kind !== 'version-update') return item.message
  const error = item.metadata?.error
  if (error) return t('systemNotifications.updateFailedMessage', { error })
  return t('systemNotifications.versionMessage', {
    current: item.metadata?.currentVersion ?? '',
    latest: item.metadata?.latestVersion ?? '',
  })
}
