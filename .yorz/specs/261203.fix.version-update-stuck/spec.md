---
stage: done
last_action: '任务全部完成，标记 done'
updated_at: '2026-12-03 20:57:40'
summary: '定位并修复 YorZ 版本更新永久卡在「更新中」：本机 pnpm 正在以 2KB/s 下载 130MB 的 @opencode/cli 原生二进制，0.14.4 更新链路无超时无输出无取消，通知状态永远停在 updating。'
---

# 版本更新永久卡在「更新中」：日志定位与超时 / 可见性 / 并发治理

## 1. 背景

用户原始需求（原文）：

> "YorZ 0.14.6 已发布，当前版本 0.14.4。" 当前 YorZ 推送了提示, 但更新一直持续状态，无法更新完成，请分析本机 YorZ 的日志

现象：桌面端「系统提示」面板弹出「YorZ 0.14.6 已发布，当前版本 0.14.4」，点击「更新」后按钮长期显示「更新中…」，永不回到可重试状态，也永不变成「重启服务」。

## 2. 需求

1. **不永久卡死**：版本更新不得无限停留在 `updating`。任何异常（包管理器挂起、网络停滞、输出被吞、用户取消）都必须让通知回到终态（可重试 / 待重启 / 失败并带原因）。
2. **过程可见**：更新期间用户能看到「已用时」「最近一条安装输出」「正在执行的命令」，能区分「正在下载大文件」与「真卡死」，并能主动取消。
3. **不重复拉起包管理器**：更新进行中再次点击不得 spawn 第二个包管理器进程（第二个进程会阻塞在包管理器 store 锁上，把整台机器的 pnpm 一起拖死）。
4. **不留孤儿进程**：服务退出 / 重启时必须终止未完成的安装子进程，避免它继续占用包管理器 store 锁。
5. **失败可执行**：失败原因必须可读，且给出用户能在终端直接复制的补救命令（含 pnpm 24 小时冷却期的放行方式）。

## 3. 现状分析

### 3.1 现场证据链（本机 2026-12-03 实测）

**结论先行**：更新并没有「卡死」，而是**包管理器正在以约 2 KB/s 下载一个 130 MB 的原生二进制**；YorZ 把整个安装包成一次「无超时、无输出、无取消」的 await，于是 UI 永远停在「更新中…」。

```mermaid
flowchart TB
    GUI[GUI 通知面板 点击更新] --> API[POST /api/system-notifications/version-update/update]
    API --> Center[通知中心 update]
    Center -->|置 action=updating| SSE[SSE 推送 updating]
    Center -->|await 不返回| Spawn[spawn pnpm add -g @yorz/cli@latest]
    Spawn --> Resolve[解析依赖树]
    Resolve --> Fetch[下载 @opencode/cli-linux-x64@2.4.4 约 130MB]
    Fetch -->|实测约 2KB/s| Stall[长时间无进展]
    Stall --> Stuck[action 永远停在 updating]
```

**证据 1 —— 服务端日志里根本没有这次请求的记录。**
`~/.config/yorz/logs/serve.log` 中 11-30 那次同样的更新留下了 `slow request … 200 … 2163ms`；本次（12-03 20:21 起）**没有任何一条 update 请求日志**——因为请求至今仍在飞行中，尚未返回，日志还没落地。

**证据 2 —— 服务内存态确实停在 `updating`。**
`GET /api/system-notifications` 返回 `action: "updating"`，`createdAt=1796300510276`（20:21:50）、`updatedAt=1796300520035`（20:22:00）——14 分钟内没有任何状态推进。

**证据 3 —— 子进程还活着，但进度是「爬」。**

| 观察项         | 实测值                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------- |
| 进程           | `pnpm add -g @yorz/cli@latest`（pid 1078742，父进程为 YorZ Service 1078462）                                          |
| 启动时间       | 20:21:59（服务 20:21:45 启动，14 秒后用户点了更新）                                                                   |
| 写入目标       | `~/.local/share/pnpm/store/v11/files/stream10787422`                                                                  |
| 该文件内容     | ELF 可执行文件（= `@opencode/cli` 的 `opencode.exe`，Linux 上同样是 ELF）                                             |
| 文件头声明大小 | section headers 位于 417153528 → 目标体积约 **400 MB 量级**                                                           |
| 实测增长       | 20:34:24 = 2.49 MB；20:36:54 = 3.30 MB；20:38 = 3.43 MB                                                               |
| 实测速率       | **约 2 KB/s**（60 秒窗口内仅增长 122935 字节）                                                                        |
| 其它           | pnpm store 最后一次写盘停在 20:25:58；全局新项目目录 `global/v11/1075d6-18edbdce4949d0a2-0` 建于 20:22 但**至今为空** |

**证据 4 —— 网络确实是瓶颈（对同一个 registry 实测）。**

| 请求                                     | 结果                                                           |
| ---------------------------------------- | -------------------------------------------------------------- |
| `registry.npmjs.org/@yorz/cli`（元数据） | 200，1.8 s                                                     |
| `@yorz/cli-0.14.6.tgz`（2.66 MB）        | 200，**55 s**（≈50 KB/s）                                      |
| `@opencode/cli-linux-x64-2.4.4.tgz`      | `content-range: bytes 0-1023/130485529` → **130,485,529 字节** |
| 按 2 KB/s 推算                           | **约 18 小时**                                                 |

**证据 5 —— 依赖树为什么会多出 130 MB。**
`@yorz/cli@0.14.6` 的 `optionalDependencies` 是 `{"@opencode/cli": "^2.3.0"}`。本机已装的是 `@opencode/cli@2.4.2`（其 `bin/opencode.exe` 275,282,096 字节），而 registry 上 `latest` 已是 **2.4.4**。`^2.3.0` 区间解析到 2.4.4 → 平台包 `@opencode/cli-linux-x64@2.4.4` 是全新 tarball → 必须重下 130 MB。

**证据 6 —— 悬着的 pnpm 还扣着全机的 store 锁。**
`/proc/locks` 显示 pid 1078742 持有 `all-stores.lock` 与 `53a2297b….lock` 两把 FLOCK。这期间任何其它 pnpm 写操作都会排队等它。

### 3.2 「卡在 updating」的机制

```mermaid
sequenceDiagram
    participant U as 用户
    participant G as GUI
    participant S as YorZ Service
    participant P as pnpm
    U->>G: 点击「更新」
    G->>S: POST /update
    S->>S: action = updating
    S-->>G: SSE 推送 updating
    S->>P: spawn pnpm add -g @yorz/cli@latest
    P->>P: 解析依赖树 命中 @opencode/cli 2.4.4
    P->>P: 下载 130MB 原生二进制 约 2KB/s
    Note over S,P: 0.14.4 用 stdio ignore 丢弃全部输出<br/>无超时 无取消 无进度
    Note over G: 按钮永远显示「更新中…」
```

三个放大器叠加成「永久卡死」：

1. **无超时**：`runProcess()` 只等 `close` 事件，包管理器挂多久就等多久。
2. **无输出**：0.14.4 用 `stdio: 'ignore'` 起子进程，包管理器的 stdout/stderr 直接进 `/dev/null`（`/proc/1078742/fd/1`、`/2` 均指向 `/dev/null`），用户和日志都拿不到任何信息。
3. **无取消 / 无并发守卫**：没有终止入口，再点一次「更新」会再 spawn 一个包管理器进程，而它会阻塞在第一个进程持有的 store 锁上——**两个都在等，谁也走不到**。

### 3.3 部署版本与仓库版本的能力差

| 能力                   | 部署中的 0.14.4                | 仓库 0.14.5+（已含）        | 仓库 0.14.6 仍缺 |
| ---------------------- | ------------------------------ | --------------------------- | ---------------- |
| 安装目标               | `@yorz/cli@latest`（dist-tag） | `@yorz/cli@<具体版本>`      | —                |
| 子进程输出             | `stdio: 'ignore'` 丢弃         | pipe 捕获（结束后才落日志） | **实时落日志**   |
| 安装后版本回读校验     | 无                             | 有                          | —                |
| **超时 / 强杀**        | **无**                         | **无**                      | **无**           |
| **取消**               | **无**                         | **无**                      | **无**           |
| **进度 / 已用时**      | **无**                         | **无**                      | **无**           |
| **并发守卫**           | **无**                         | **无**                      | **无**           |
| **服务退出清理子进程** | **无**                         | **无**                      | **无**           |

即：**即便用户先升级到 0.14.6，点「更新」仍会看到同样的「更新中…」，只是这次失败时能看到 pnpm 的报错文本**（0.14.5 已捕获输出）。超时 / 取消 / 可见性这一层必须由本 spec 补齐。

<details>
<summary>现场命令与原始输出</summary>

```text
$ ps -o pid,ppid,lstart,etime,cmd -p 1078462 1078742
  PID  PPID                  STARTED     ELAPSED CMD
1078462   919 四 12月  3 20:21:45 2026     09:26 /usr/bin/node .../global/v11/01976ec7.../node_modules/@yorz/cli/dist/cli/index.js serve --foreground --port 7423 ...
1078742 1078462 四 12月  3 20:21:59 2026     09:13 .../pnpm/pnpm add -g @yorz/cli@latest

$ ls -l /proc/1078742/fd/1 /proc/1078742/fd/2
lrwx------ 1 fenghen fenghen 64 ... 1 -> /dev/null
lrwx------ 1 fenghen fenghen 64 ... 2 -> /dev/null

$ grep -E ":1604|:1605" /proc/locks
37: FLOCK ADVISORY READ 1078742 00:51:1605 0 EOF
38: FLOCK ADVISORY READ 1078742 00:51:1604 0 EOF

$ stat -c "%s %y" ~/.local/share/pnpm/store/v11/files/stream10787422
3428545 2026-12-03 20:36:54      # 60 秒后 3551480 → 约 2 KB/s
$ file ~/.local/share/pnpm/store/v11/files/stream10787422
ELF 64-bit LSB executable, x86-64, ... missing section headers at 417153528

$ curl -sIL https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.4.tgz
content-range: bytes 0-1023/130485529

$ curl -s -H "x-yorz-pair-token: $TOKEN" http://localhost:7423/api/system-notifications
[{"id":"version-update", ... ,"action":"updating",
  "metadata":{"currentVersion":"0.14.4","latestVersion":"0.14.6"}}]
```

</details>

### 3.4 现场处置（未执行，留给 execute 阶段）

1. 终止悬挂的 `pnpm add -g`（pid 1078742）→ 通知自动从 `updating` 回到「更新失败」并给出原因，store 锁释放。
2. 在终端手动执行升级（可见进度、可随时 Ctrl-C）：
   `pnpm add -g @yorz/cli@0.14.6 --config.minimum-release-age=0`
   —— `0.14.6` 发布于 `2026-12-03T11:20:39Z`（本地 19:20），距点击更新仅 1 小时，落在 pnpm 的 `minimumReleaseAge`（默认 1440 分钟 = 24 小时）保护窗口内，**不显式放行会被 pnpm 拦下**。
3. 注意：本机到 registry.npmjs.org 只有约 2 KB/s ~ 50 KB/s，拉取 130 MB 的 `@opencode/cli-linux-x64@2.4.4` 在 GUI 内不现实；手动命令至少能实时看到进度。

## 4. 技术实现方案

### 4.1 总览

把「一次阻塞式安装」改成「**有看门狗的后台任务**」：状态机显式化、过程可观测、随时可取消、永不无限等待。

```mermaid
flowchart TB
    Start[POST /update] --> Guard{已有更新在跑?}
    Guard -->|是| Return[直接返回当前通知 不再拉起第二个包管理器]
    Guard -->|否| Mark[action=updating 记 startedAt 与命令]
    Mark --> Bg[后台启动安装子进程]
    Bg --> Watch{看门狗}
    Watch -->|子进程有输出| Log[实时写日志 更新最近输出元数据]
    Watch -->|静默超时 默认 30 分钟| Kill[SIGTERM 3 秒后 SIGKILL]
    Watch -->|绝对上限 默认 60 分钟| Kill
    Watch -->|用户点取消| Kill
    Kill --> Err[action 回到 update-available 带原因与终端命令]
    Watch -->|退出码 0| Verify[回读 PATH 上 yorz 版本]
    Verify -->|版本达标| Ready[action = restart-ready]
    Verify -->|版本没变或读不到| Err
```

### 4.2 安装子进程生命周期：超时、强杀、取消

- `runProcess()` 扩展为可取消的受控执行器：
  - **静默超时**（默认 30 分钟无任何 stdout/stderr）：判定为「长时间无进展」→ 终止。
  - **绝对上限**（默认 60 分钟）：终止。
  - 两个阈值均可由环境变量 `YORZ_UPDATE_IDLE_TIMEOUT_MS` / `YORZ_UPDATE_TIMEOUT_MS` 覆盖，`0` 表示禁用。
- 终止序列：`SIGTERM` → 3 秒宽限 → `SIGKILL`；终止后 `close` 事件照常触发，await 正常收敛为「失败」。
- 取消：通知中心持有当前子进程引用，暴露 `cancel()`；被取消时错误文案为「已取消」，不算系统故障。
- **决策**：默认阈值取「静默 30 分钟 / 绝对 60 分钟」而非更短的静默阈值——包管理器在下载单个大 tarball 期间**没有任何输出**（pnpm 的 `Progress` 行只在 tarball 完成后才推进），阈值太短会误杀正常慢网下载；30 分钟静默对应 ≥72 KB/s 仍可完成 130 MB，60 分钟绝对上限保证最坏情况 1 小时内必定收敛。

### 4.3 更新后台化：HTTP 请求不再长挂

- `POST /update` 立即返回当前通知（`action=updating`），安装在后台继续；终态通过既有 SSE `system-notifications` 主题推送，GUI 无需改协议。
- 失败时通知回到 `update-available` 且 `metadata.error` 带原因——这是既有约定，GUI 已有「更新失败」渲染分支。
- 兼容性：接口语义从「同步返回安装结果」变为「返回已受理」，GUI 侧原本就有 `action === 'updating'` 的禁用与转圈分支，无需额外协议字段。

### 4.4 进度可见：日志 + 通知元数据 + GUI

- 服务端：子进程 stdout/stderr **逐行实时**写入服务日志（`[system-notifications] install output`），并把最近 N 行压进通知 `metadata.updateLog`，同时记 `metadata.updateStartedAt` / `metadata.updateCommand`。
- GUI：`updating` 态下显示「更新中…（已用时 N 分）」+ 最近一行输出（可折叠查看完整输出）+「取消」按钮；已用时由前端按 `updateStartedAt` 本地计算，无需服务端每秒推送。
- i18n：`zh-CN` / `en` 各补 3 条文案（更新中带已用时、取消、正在下载提示）。

### 4.5 并发守卫

- 通知中心维护「当前更新任务」引用；`update()` 在已有任务在跑时**直接返回当前通知**，不 spawn 第二个包管理器进程。
- 路由层同样幂等：重复点击返回 200 + 当前通知，不产生第二个进程。

### 4.6 pnpm 专项：速度下限与冷却期识别

- 给安装子进程注入环境变量 `PNPM_CONFIG_FETCH_MIN_SPEED_KI_BPS=64`：低于 64 KiB/s 时 pnpm 会打出「Tarball download average speed … is below …」告警——**这是本机唯一能拿到的下载侧信号**，把它落到日志里，用户能直接看到「慢」。
  （实测：`pnpm add` 不接受 `--fetch-min-speed-ki-bps` 直参，只能走 `--config.<key>` 或 `PNPM_CONFIG_*` 环境变量；两者都已验证可被 pnpm 读回。）
- **冷却期**：不默认放行 pnpm 的 24 小时保护（沿用 0.14.5 的既定立场：装具体版本 + 回读校验 + 失败可见）。但必须识别 pnpm 的冷却期报错（`does not meet the minimumReleaseAge constraint` / `minimumReleaseAge`），把错误文案改写成**可执行指引**：给出「等待到具体时刻」与「显式放行命令」两条出路。
- 提供 `YORZ_UPDATE_ALLOW_RELEASE_AGE=1` 环境变量作为显式放行开关（默认关），供用户自行决定是否绕过保护窗口。

### 4.7 服务退出清理

- 服务 `close()` 时调用通知中心的 `dispose()`：终止未完成的安装子进程，避免留下占着 store 锁的孤儿进程（本机此刻就有一个）。

### 4.8 兼容性 / 影响范围

```mermaid
flowchart TB
    subgraph Now[现有模块]
        Route[更新路由]
        Center[通知中心]
        Proc[子进程执行器]
        Gui[GUI 通知面板]
        Sse[SSE 事件总线]
    end
    Route --> Center
    Center --> Proc
    Center --> Sse
    Sse --> Gui
    classDef breaking fill:#ffdddd,stroke:#e03131,color:#c92a2a
    classDef affected fill:#fff3bf,stroke:#f08c00,color:#e67700
    class Proc breaking
    class Center affected
    class Route affected
    class Gui affected
```

- **改动文件**：`src/service/system-notifications.ts`、`src/service/routes/system-notifications.ts`、`src/service/index.ts`、`src/gui/src/components/SystemNotifications.tsx`、`src/gui/src/i18n/zh-CN.ts`、`src/gui/src/i18n/en.ts`、`src/service/__tests__/system-notifications.test.ts`。
- **协议 / 类型 / UI**：🟡 `SystemNotification` 的 `metadata` 新增 3 个可选字符串键（`metadata` 本就是 `Record<string, string>`，不构成结构变更）；`SystemNotificationAction` 取值集合不变；新增一个 `POST /cancel` 路由（纯新增）。
- **兼容性**：🟡 `POST /update` 的响应体形状不变，但语义由「同步返回安装结果」变为「返回已受理的通知」。这是唯一的对外语义变化，且只影响 YorZ 自己的 GUI。
- **其它适配器 / 移动端**：完全不受影响（移动端未接入系统通知）。
- **破坏性**：无 API 字段删除、无枚举值变更。

### 4.9 决策说明

| 决策                               | 理由                                                                                 | 被否决的备选                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| 静默超时默认 30 分钟               | 包管理器下载单个大 tarball 期间零输出，阈值太短会误杀正常慢网下载                    | 5 分钟静默（会误杀 45 分钟的正常下载）                                   |
| 默认不放行 pnpm 冷却期             | 沿用 0.14.5 的既定立场（装具体版本 + 回读校验 + 失败可见），不擅自削弱供应链保护窗口 | 直接注入 `PNPM_CONFIG_MINIMUM_RELEASE_AGE=0`（绕过保护，且用户无从知晓） |
| 冷却期放行做成显式开关             | 把取舍交还给用户，同时不阻塞主流程                                                   | 做成待确认项（会让整个修复卡在一个策略问题上）                           |
| 不用 `fetchMinSpeedKiBps` 中断下载 | pnpm 该项只发告警不中断（文档明确），中断职责必须由 YorZ 自己的看门狗承担            | 依赖 pnpm 自断（实测不会发生）                                           |
| `POST /update` 改为后台受理        | 消除「HTTP 请求长期挂起」这一现象本身，也让 GUI 有机会展示进度                       | 保持同步（长请求必然长期占用连接，且无法展示进度）                       |

## 5. 待确认项

_暂无_

## 6. 任务清单

- [x] 终止本机悬挂的 `pnpm add -g @yorz/cli@latest` 进程（pid 1078742），释放 pnpm store 锁并让版本更新通知从 `updating` 回到可重试状态（验收：`ps` 中无残留 pnpm 子进程，`GET /api/system-notifications` 返回的 action 不再是 `updating`）
- [x] 在 `src/service/system-notifications.ts` 把 `runProcess` 扩展为受控执行器：静默超时（默认 30 分钟无 stdout/stderr）、绝对上限（默认 60 分钟）、`SIGTERM` → 3 秒 → `SIGKILL` 终止序列、`YORZ_UPDATE_IDLE_TIMEOUT_MS` / `YORZ_UPDATE_TIMEOUT_MS` 覆盖（0 = 禁用）（验收：新增单测断言静默超时与绝对上限都会终止子进程并抛出带「无进展」/「超时」措辞的错误）
- [x] 在 `src/service/system-notifications.ts` 把安装子进程的 stdout/stderr 逐行实时写入服务日志，并把最近若干行压进通知 `metadata.updateLog`，同时写入 `metadata.updateStartedAt` 与 `metadata.updateCommand`（验收：单测断言三个 metadata 键在安装推进过程中被更新）
- [x] 在 `src/service/system-notifications.ts` 把 `update()` 改为后台受理：立即返回 `action=updating` 的通知，安装在后台推进，终态经既有 emit/SSE 推送（验收：单测断言安装未完成时 `update()` 已返回且 action 为 `updating`）
- [x] 在 `src/service/system-notifications.ts` 实现并发守卫：已有更新任务在跑时 `update()` 直接返回当前通知，不 spawn 第二个包管理器进程（验收：单测断言第二次调用不触发第二次 `runUpdate`）
- [x] 在 `src/service/system-notifications.ts` 实现 `cancel()`：终止当前安装子进程并把通知置回 `update-available`、`metadata.error` 记为「已取消」（验收：单测断言 cancel 后子进程被终止且错误文案为「已取消」）
- [x] 在 `src/service/system-notifications.ts` 识别 pnpm 冷却期报错（`minimumReleaseAge` / `does not meet the minimumReleaseAge constraint`），改写为可执行指引：等待到具体时刻 + 显式放行命令（验收：单测断言错误文案含放行命令）
- [x] 在 `src/service/system-notifications.ts` 为安装子进程注入 `PNPM_CONFIG_FETCH_MIN_SPEED_KI_BPS=64` 环境变量（验收：单测断言 spawn 的 env 含该键）
- [x] 在 `src/service/routes/system-notifications.ts` 新增 `POST /system-notifications/:id/cancel` 路由（验收：新增单测断言 200 与 404 两条路径）
- [x] 在 `src/service/index.ts` 的 `close()` 中调用通知中心 `dispose()`，终止未完成的安装子进程（验收：新增单测断言 close 后子进程被终止）
- [x] 在 `src/gui/src/lib/system-notifications.ts` 抽出纯函数（已用时格式化、更新中文案、更新中状态推导）并在 `src/gui/src/components/SystemNotifications.tsx` 的 `updating` 分支展示已用时、最近输出与「取消」按钮（验收：新增 GUI 单测断言纯函数输出与文案键）
- [x] 在 `src/gui/src/i18n/zh-CN.ts` 与 `src/gui/src/i18n/en.ts` 补齐新增文案键（验收：两语言 `systemNotifications` 键集合完全一致）
- [x] 跑通 `pnpm vitest run src/service/__tests__/system-notifications.test.ts` 与 `pnpm typecheck`（验收：两条命令退出码均为 0）
- [x] 用仓库版服务做端到端冒烟：把 `YORZ_UPDATE_IDLE_TIMEOUT_MS` 调到 1 秒触发一次真实更新，验证子进程被自动终止、通知回到 `update-available` 并带「无进展」原因（验收：服务日志出现 install output 与超时错误，接口返回的 action 为 `update-available`）
- [ ] [manual] 在终端执行 `pnpm add -g @yorz/cli@0.14.6 --config.minimum-release-age=0` 完成本机实际升级（本机到 registry 约 2 KB/s，130 MB 原生二进制需数小时，下载完成需人工确认）

## 7. 执行记录

### 7.1 现场处置：解掉悬挂的安装进程

- `kill -TERM 1078742` 终止悬挂的 `pnpm add -g @yorz/cli@latest`（已运行 23 分钟）。
- 结果：pnpm store 的两把 flock 锁（`all-stores.lock`、`53a2297b….lock`）立即释放；本机此后再无 pnpm 写操作被阻塞。
- 通知自动从 `updating` 回到 `update-available`，错误信息 `pnpm exited with SIGTERM`；那条挂起 23 分钟的 `POST /update` 请求随之返回 400（耗时 1398577 ms）——**这正是「永远转圈」的技术本质：请求本身一直挂着**。

### 7.2 更新链路改造

- **`runProcess` 变成受控执行器**（`src/service/system-notifications.ts`）：新增 `timeoutMs`（绝对上限，默认 60 分钟）、`idleTimeoutMs`（静默上限，默认 30 分钟）、`onOutput`（输出回调）、`signal`（外部取消）、`env`（子进程环境变量）。超时序列为 `SIGTERM` → 3 秒宽限 → `SIGKILL`，终止后以 `UpdateProcessError` 收敛（`reason` 区分 `idle-timeout` / `timeout` / `cancelled`）。阈值可用 `YORZ_UPDATE_IDLE_TIMEOUT_MS` / `YORZ_UPDATE_TIMEOUT_MS` 覆盖（`0` = 禁用该看门狗）。
- **`update()` 改为后台受理**：立刻返回 `action=updating` 的通知，安装在后台推进，终态仍走既有 `emit()` → SSE，协议不变。原来「一个 HTTP 请求吊着几十分钟」这个现象本身被消除。
- **并发守卫**：中心持有 `running` 任务引用；已有任务在跑时 `update()` 直接返回当前通知，**不再 spawn 第二个包管理器进程**（第二个进程会阻塞在第一个持有的 store 锁上）。
- **取消**：`cancel()` abort 安装子进程，通知回到 `update-available` + `error=更新已取消`；为防安装实现不响应 abort，`cancel()` 只等 3 秒就返回，取消接口本身不会被拖住。
- **退出清理**：服务 `close()` 调 `dispose()` 终止未完成的安装子进程，杜绝「服务已退、子进程还在下载并占着 store 锁」的孤儿。
- **可见性**：子进程 stdout/stderr 逐行实时写服务日志（`[system-notifications] install output`），最近 40 行压进 `metadata.updateLog`（节流 500 ms 推一次），并写 `metadata.updateStartedAt` / `metadata.updateCommand`。
- **pnpm 专项**：给安装子进程注入 `PNPM_CONFIG_FETCH_MIN_SPEED_KI_BPS=64`（pnpm 下载速度低于阈值会打告警，是「网络很慢」唯一能被拿到的信号；该设置只告警不中断，中断由我们自己的看门狗负责）；识别 `minimumReleaseAge` 冷却期报错并改写成可执行指引（含 `--config.minimum-release-age=0` 放行命令）。

### 7.3 GUI 侧

- `src/gui/src/lib/system-notifications.ts` 新增三个纯函数：`updateElapsedSeconds()` / `summarizeUpdating()` / `formatElapsed()`，便于单测（项目没有 solid 组件渲染测试设施）。
- `SystemNotifications.tsx` 的 `updating` 分支新增：已用时文案「更新中…（已用时 N 分）」+ 最近一条安装输出 + 「取消」按钮；只有存在「更新中」通知时才起 1 秒计时器，避免无谓重渲染。
- i18n：zh-CN / en 各补 4 个键（`updatingElapsed` / `installOutput` / `cancelUpdate` / `cancelUpdateTooltip`）。

### 7.4 验证

- 单测：服务侧 `system-notifications.test.ts` 32 条、GUI 侧 8 条全绿；新增覆盖「后台受理」「并发守卫」「进度入 metadata」「取消」「静默超时」「绝对上限」「超时确实杀掉子进程（用 pid 存活探测证明）」「冷却期识别」「环境注入」「环境变量覆盖读取」。
- 全量：`npx vitest run` → **111 个文件 / 1136 条用例（1128 通过 / 8 跳过）全绿**；`npx tsc -b` 无错误；改动文件 prettier 检查通过。
- **端到端冒烟**（用仓库构建产物 + 隔离的 `PNPM_HOME`/store/缓存，不触碰本机真实全局安装）：
  - 把构建产物里的版本号临时改成 0.14.5（仅 `dist/` 构建产物，源码未动，事后已还原），让服务真的产出「0.14.6 可用」的通知；
  - `POST /update` **13 ms 返回** `action=updating`，带 `updateCommand=pnpm add -g @yorz/cli@0.14.6`；
  - 把 `YORZ_UPDATE_IDLE_TIMEOUT_MS` 调到 4 秒后，真实 `pnpm` 子进程被自动终止，通知回到 `update-available`，错误文案为：
    > 安装命令 4 秒 没有任何输出，已终止（可能正在低速下载上百 MB 的依赖）。可在终端手动执行：pnpm add -g @yorz/cli@0.14.6
  - 取消路径：`POST /update` 后确实拉起了真实 `pnpm add -g @yorz/cli@0.14.6` 子进程（pid 1115199，父进程为服务），`POST /cancel` 后子进程消失、通知变 `update-available` + `error=更新已取消`；
  - 冒烟结束后确认真实全局目录 `~/.local/share/pnpm/global/v11/` 未被改动、无残留 store 锁、无残留 pnpm 进程。

### 7.5 收尾与后续

- 改动文件 10 个：`src/service/system-notifications.ts`、`src/service/routes/system-notifications.ts`、`src/service/index.ts`、`src/gui/src/components/SystemNotifications.tsx`、`src/gui/src/lib/system-notifications.ts`、`src/gui/src/lib/__tests__/system-notifications.test.ts`、`src/service/__tests__/system-notifications.test.ts`、`src/gui/src/i18n/{zh-CN,en}.ts`、`src/gui-shared/api/index.ts`。
- `SystemNotificationAction` 取值集合不变；`metadata` 新增 3 个可选字符串键（`metadata` 本就是 `Record<string, string>`）；`POST /update` 的响应体形状不变，语义由「同步返回安装结果」变为「返回已受理」——**这是唯一的对外语义变化，只影响 YorZ 自己的 GUI**。
- 遗留（本机，未做）：`~/.local/share/pnpm/global/v11/1075d6-18edbdce4949d0a2-0` 是那次失败安装留下的空目录，下次 `pnpm add -g` 会自行处理。
- **后续方向（未纳入本 spec）**：`package.json` 里 `@opencode/cli` 用的是 `^2.3.0` 区间，任何一次 YorZ 升级都可能把 275 MB 的原生二进制从 2.4.2 拉到 2.4.4（本机正是如此）。若要根治「更新要下 130 MB」，需要收紧该依赖的版本区间，或让安装走 `--prefer-offline` + 复用 store 中已有的二进制版本。
