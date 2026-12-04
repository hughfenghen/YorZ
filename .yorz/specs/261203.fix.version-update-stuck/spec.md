---
stage: done
last_action: 复核推翻「store 不可复用」结论，回改方案、代码与文档
updated_at: '2026-12-04 15:06:20'
summary: 修复 YorZ 版本更新永久卡在「更新中」（超时/取消/后台受理/并发守卫/进度可见）；opencode v2 运行时改按需安装（-526MB）、版本区间收紧到 ~2.4.2；复核实测推翻「pnpm store 不可复用」并回改了建立在该前提上的方案与代码。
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

### 3.4 现场处置（已在 §7.1 执行）

1. 终止悬挂的 `pnpm add -g`（pid 1078742）→ 通知自动从 `updating` 回到「更新失败」并给出原因，store 锁释放。
2. 在终端手动执行升级（可见进度、可随时 Ctrl-C）：
   `pnpm add -g @yorz/cli@0.14.6 --config.minimum-release-age=0`
   —— `0.14.6` 发布于 `2026-12-03T11:20:39Z`（本地 19:20），距点击更新仅 1 小时，落在 pnpm 的 `minimumReleaseAge`（默认 1440 分钟 = 24 小时）保护窗口内，**不显式放行会被 pnpm 拦下**。
3. 注意：本机到 registry.npmjs.org 只有约 2 KB/s ~ 50 KB/s，拉取 130 MB 的 `@opencode/cli-linux-x64@2.4.4` 在 GUI 内不现实；手动命令至少能实时看到进度。

### 3.5 追加调查：为什么「每次更新都要下大二进制」

第一轮只解释了「为什么卡住」。用户追问「如何避免每次都下载这么大的二进制包 / 符合兼容条件是否可以跳过」，于是把 pnpm 侧查到底，得到三个**互相独立**的结论。

#### 3.5.1 依赖树里塞了约 1.35 GB 的平台原生二进制

`@yorz/cli` 的直接依赖 `@opencode/cli`、`@openai/codex-sdk`、`@anthropic-ai/claude-agent-sdk` 各自带一组平台专属的 optionalDependencies，里面是**真二进制**：

| 平台包                                     | store 里的实测体积 |
| ------------------------------------------ | ------------------ |
| `@opencode/cli-linux-x64`                  | 263 MB             |
| `@opencode/cli-linux-x64-baseline`         | 263 MB             |
| `@openai/codex`（codex-sdk 的平台包）      | 438 MB             |
| `@anthropic-ai/claude-agent-sdk-linux-x64` | 384 MB             |

合计约 **1.35 GB**（未压缩）——这是**首次安装**要落地的体积，不是每次更新的下载量。真正会「重下」的只有 opencode 那两个变体：跨小版本漂移一次才重下 263~526 MB（见 §3.5.4 与 §4.13）。

#### 3.5.2 兼容判据是「协议」，不是「包版本」——所以确实可以跳过

YorZ 的 opencode v2 适配器判定「这个 opencode 能不能用」的依据是 **v2 服务端协议**（`/api/*`）加上一次 `--version` 代际探测，而不是 npm 包版本：

- `resolveOpenCodeV2Cli()` 已有**五级候选链**：`OPENCODE_V2_CLI` 环境变量 → 打包的 launcher（`bin/opencode.exe`）→ **平台包里的真二进制** → 桌面版内置 CLI → PATH 上的 `opencode2` / `opencode`；
- 每个自动发现的候选都用 `probeOpencodeGeneration()` 验一次身：判为 `v2` 直接用，判为 `broken`（存在但 exec 失败）直接丢弃，其余留作兜底。

结论：**只要用户已经有可用的 opencode v2，打包进依赖树的那 263 MB（×2 个变体）就是纯冗余**，跳过它在功能上是成立的。

#### 3.5.3 ~~但真正让它「每次都重下」的是本机的 pnpm store 不可复用~~（2026-12-04 实测推翻，见 §3.5.4）

> **本节结论已被推翻，保留原文仅为留痕。** 2026-12-04 复核时，下面两个实验都复现不出来；实测证明 store 复用正常（详见 §3.5.4）。真正的原因是「**那个版本当时根本不在 store 里**」，不是「store 读不了」。

这一条比依赖树更底层，而且是**本机特有**的：

| 实验                                                            | 结果                                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 同一 store 连续两次 `pnpm add -g hono@4.13.23`                  | 两次都是 `downloaded 1` —— 连几十 KB 的小包都每次重下                           |
| 在线装 store 里**已有**的 `@opencode/cli@2.4.2`（索引条目齐全） | 仍然重下 130 MB 平台包                                                          |
| 用**同一个 pnpm 12.21.0** 新建的 store 装两次                   | 第二次 `reused 1, downloaded 0`，**22 ms 完成**（hono 与 chalk 两个包交叉验证） |

即：**pnpm 12.21.0 读不了这台机器上那个 3 GB 的旧 store**（旧 store 有 2154 条索引、79377 个 blob，文件都在，但 pnpm 找不到「包 → 文件」的映射），于是每个 tarball 都得从 registry 重新拉。**一次 YorZ 更新实际要重下的是整棵依赖树，不只是那 130 MB。**

还有一个连带的坑：**pnpm 12 的 store 路径随当前工作目录变化**——

```text
cwd = /home/fenghen            → /home/fenghen/.local/share/pnpm/store/v11   （真 store）
cwd = /home/fenghen/my-space/…  → /home/fenghen/.local/share/pnpm/store/v11   （真 store）
cwd = /tmp/opencode            → /tmp/.pnpm-store/v11                          （空的新 store）
cwd = /tmp                     → /tmp/node_modules/.pnpm-store/v11            （空的新 store）
```

YorZ 服务启动后 `pnpm add -g` 继承服务的 cwd，**服务从哪儿启动就可能用上哪个 store**——在 `$HOME` 之外启动就会用一个空 store，于是「全量重下」变成必然。

#### 3.5.4 复核：store 复用正常，130 MB 是「新版本本来就不在 store 里」

2026-12-04 用户追问「为什么无法复用 store」，于是把 store 拆开实测，得到三条与 §3.5.3 相反的事实。

**① store 的结构与复用条件**（`~/.local/share/pnpm/store/v11/`）：

| 组成       | 内容                                                          | 实测    |
| ---------- | ------------------------------------------------------------- | ------- |
| `files/`   | 内容寻址 blob（每个文件按 hash 存）                           | 80302   |
| `index.db` | **SQLite** 索引（表 `package_index` / `package_index_alias`） | 2181 条 |
| `links/`   | 虚拟 store（node_modules 的硬链接源）                         | 35649   |

索引 key 的形状是 `<tarball integrity>\t<包 id>`，例如：

```text
sha512-OS90dj7dcsftEEWCOef8jRbnHE5lbrOq0hNRqjSyPsOnaGZvvfof1KS05hQNb4kUOCfDq1mG3PmHoX37DMnHQg==	hono@4.13.23
```

取这条 key 与 registry 实时返回的 `dist.integrity` 逐字比对，**完全一致**。复用条件就两条：索引里有这条 + 它引用的 blob 都还在。

**② 复用是正常的**——用 `--offline`（完全禁止联网）验证：

| 命令                                                  | 结果                                                 |
| ----------------------------------------------------- | ---------------------------------------------------- |
| `pnpm add -g --offline @opencode/cli-linux-x64@2.4.2` | `reused 1, downloaded 0`（**就是那个 130 MB 的包**） |
| `pnpm add -g --offline @opencode/cli@2.4.2`           | `reused 3, downloaded 0`                             |
| `pnpm add -g hono@4.13.23`（连续两次）                | 两次都是 `reused N, downloaded 0`，28~42 ms          |

**③ 那 130 MB 是「新版本本来就不在 store 里」**：

- `@yorz/cli@0.14.6` 的 `^2.3.0` 解析到 `@opencode/cli@2.4.4`，它的平台包 `@opencode/cli-linux-x64@2.4.4` **从没下过** → 必须下。
- 铁证是 §3.1 的现场记录：pnpm 当时正在往 `files/stream10787422` **写新 blob**（`stream` 是下载中的临时文件）；而 `@opencode/cli-linux-x64@2.4.4` 的索引条目是 2026-12-04 这次安装才进 `index.db` 的。
- 叠加本机 2~50 KB/s 的链路 → 130 MB 要 18 小时。**「卡死」与「下大包」是同一件事的两面。**

**④ 「store 路径随 cwd 变化」对全局安装不成立**：

- `pnpm store path` 确实随 cwd 变（`/tmp` 下报 `/tmp/.pnpm-store/v11`），但那是**项目内安装**的 store；
- `pnpm add -g` 始终用全局 store：从 `/tmp/opencode` 执行仍是 `reused 6, downloaded 0`；
- 决定性实验：在 cwd 放一个 `.npmrc` 写 `store-dir=/tmp/…/local-store`，再跑 `pnpm add -g` —— **本地 store 根本没被创建**，全局安装连 cwd 的 `.npmrc` 都不采纳。

**⑤ 由此纠正的两条**：§3.5.3 的「store 不可复用」「每次全量重下整棵依赖树」不成立；「一次更新要重下 1.35 GB」也不准确 —— 准确的说法是「**opencode 跨小版本发布时，会重下 263~526 MB**」，而这一条已被 §4.13 的区间收紧彻底关掉。

**⑥ 顺带发现的一个真实事实**：`spawn` 到一个已被删除的 cwd 会直接 `ENOENT`（实测：`spawn(node, …, { cwd: '/tmp/this-dir-was-deleted' })` → `ENOENT`）。服务启动目录若被删掉/改名，自更新就再也跑不起来 —— 这是 §4.10 保留「cwd 固定 `$HOME`」的**真实**理由（与 store 无关）。

### 3.6 追加调查小结

```mermaid
flowchart TB
    User[用户点更新] --> Update[pnpm add -g @yorz/cli@版本]
    Update --> Store{store 里有这个版本?}
    Store -->|有| Relink[硬链接复用 0 字节下载]
    Store -->|没有 新版本首次出现| Redl[只下这一个包]
    Redl --> Big[平台二进制 263~526MB]
    Big --> Slow[本机 2KB/s → 数小时到数十小时]
    Relink --> Fast[秒级完成]
    classDef bad fill:#ffdddd,stroke:#e03131,color:#c92a2a
    classDef good fill:#d3f9d8,stroke:#2f9e44,color:#2b8a3e
    class Redl bad
    class Slow bad
    class Fast good
```

| 层次                     | 归属                 | 收益                                   | 代价                       |
| ------------------------ | -------------------- | -------------------------------------- | -------------------------- |
| ① store 不可复用         | ~~本机环境~~         | **已推翻**：store 复用正常（§3.5.4）   | —                          |
| ② store 路径随 cwd 变    | ~~YorZ 代码~~        | **对全局安装不成立**（§3.5.4 ④）       | —                          |
| ③ 依赖树带 1.35GB 运行时 | YorZ 代码 + 产品决策 | 首次安装与更新体积大降                 | 新用户需自备运行时         |
| ④ 版本区间漂移           | YorZ 代码            | **真正的病根**：跨小版本才重下 263 MB+ | 牺牲 opencode 上游自动更新 |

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

### 4.10 让自更新命令的 cwd 确定（YorZ 侧可立即修）

- 把自更新 spawn 的 `cwd` 固定到 `$HOME`。
- 理由（已按 §3.5.4 复核改正）：**与 store 无关**——实测 `pnpm add -g` 始终用全局 store，连 cwd 下的 `.npmrc` 都不采纳。真实理由是确定性：服务启动目录若被删掉或改名，`spawn` 到那个已消失的 cwd 会直接 `ENOENT`，自更新就再也跑不起来（实测复现）。
- **不做**的事：不再往命令里塞 `--config.store-dir=<路径>`。那既没必要（全局安装本来就用全局 store），又会**覆盖用户自己在 `~/.npmrc` 里配的 store**。相应地，通知里也不再展示 store 路径。

### 4.11 ~~store 复用修复（本机环境动作，零代码）~~（已推翻：不需要，且有害）

> **本节行动项作废。** §3.5.4 实测证明 store 复用完全正常（`--offline` 都能复用那个 130 MB 的平台包）。

- ~~换到一个新的 store 目录（`pnpm config set store-dir <新路径> --global`），让 pnpm 12 建立它自己读得懂的索引~~ —— **不要做**：换 store 会让旧 store 里 80302 个 blob 全部作废，需要一次性重下约 1.35 GB，在本机 2 KB/s 的网络下要跑几十小时，而换完之后复用本来就正常，收益为零。
- 旧 store 清理 `pnpm store prune` 仍然可以做（可回收约 3 GB），但那是「省磁盘」，与「更新卡死」无关。

### 4.12 依赖树瘦身（依赖 §5.1 的决策）

- 把 opencode（以及可能的话 codex / claude）运行时从「默认安装」改成「按需安装」：适配器优先用用户已有的运行时（PATH / 桌面版 / `OPENCODE_V2_CLI`），没有时再引导安装。
- 兼容判据已经是协议级探测（§3.5.2），所以「跳过」在功能上成立；需要补的是**缺运行时时的可操作引导**（GUI 提示 + 一键安装入口），否则新用户会撞到「opencode 适配器不可用」而不知为何。
- 与 §4.13 叠加后，一次 YorZ 更新的稳态成本 ≈ `@yorz/cli` 自身的 2.66 MB（其余依赖全部从 store 硬链接复用，见 §3.5.4）。

### 4.13 版本区间（依赖 §5.2 的决策）

- 收紧 `@opencode/cli` 的区间后，opencode 上游发新版不再触发平台二进制重下；代价是拿不到上游的自动修复。

### 4.14 决策落地：opencode v2 运行时改为「按需安装」（§5.1 决策 1）

> 决策记录：§5.1 opencode v2 运行时是否改为「按需安装」 —— 用户选择「只把 `@opencode/cli` 改为按需安装：opencode v2 用户可从 PATH / 桌面版 / `OPENCODE_V2_CLI` 直接用，不再装那 526 MB 平台二进制；codex 与 claude 的原生运行时保持默认安装」。

- **依赖形态**：`package.json` 里 `@opencode/cli` 从 `optionalDependencies` 移到 `devDependencies`。
  - npm / pnpm 安装**消费者**的包时只装 `dependencies` + `optionalDependencies`；`devDependencies` 不落到用户机器上 → 一次 YorZ 更新不再拖 `@opencode/cli-linux-x64`（263 MB）与 `-baseline`（263 MB）。
  - 仓库自身的开发与测试照常安装（devDependencies 在仓库里照装），`findPackagedCli()` / `findPackagedPlatformBinaries()` 的运行时解析路径一字不改。
- **按需安装入口**：服务侧新增 opencode v2 运行时探测 + 一键安装 API；GUI 在选 Agent 的地方提示「未检测到 opencode v2 运行时」，给出一键安装按钮与可复制的安装命令。
- **兼容判据不变**（协议级探测，见 §3.5.2）：用户已有 opencode v2（`OPENCODE_V2_CLI` / PATH / 桌面版）时直接用，一个字节都不下载。
- **codex / claude 的原生运行时保持默认安装**（决策明确不动），一次更新仍要带上那 822 MB。

```mermaid
flowchart TB
    User[用户在 GUI 里选 opencode v2] --> Detect[服务探测运行时来源]
    Detect --> Found{找到可用的 v2?}
    Found -->|是 用户已有 PATH/桌面版/环境变量| Use[直接用 不下载任何东西]
    Found -->|否| Hint[GUI 提示缺运行时 + 给出安装命令]
    Hint --> OneClick[一键安装 @opencode/cli@~2.4.2]
    OneClick --> Install[后台安装 约 263MB 平台二进制]
    Install --> Refresh[装完刷新探测结果]
    classDef good fill:#d3f9d8,stroke:#2f9e44,color:#2b8a3e
    classDef warn fill:#fff3bf,stroke:#f08c00,color:#e67700
    class Use good
    class Hint warn
```

### 4.15 决策落地：`@opencode/cli` 版本区间收紧为 `~2.4.2`（§5.2 决策 1）

> 决策记录：§5.2 `@opencode/cli` 的版本区间是否收紧 —— 用户选择「收紧为 `~2.4.2`：同一小版本内自动跟随补丁修复，不再跨小版本漂移」。

- `package.json` 与按需安装命令共用同一区间 `@opencode/cli@~2.4.2`。
- 效果：opencode 上游发 2.5 不会触发平台二进制重下；2.4.x 的补丁修复照常跟随。
- 代价：跨小版本的上游更新要手动 `pnpm add -g @opencode/cli@latest` 跟进（用户自选，不阻塞）。

### 4.16 ~~store 目录固定与可见（细化 §4.10）~~（已按 §3.5.4 回退）

> **本节方案整体作废。** 它的前提是「store 路径随 cwd 变化 → 服务从别处启动就全量重下」，而 §3.5.4 ④ 实测证明这**对全局安装不成立**。

- ~~解析 store 根目录（`pnpm store path` + 去尾 `/v\d+`）~~ —— 去掉：不再需要知道 store 路径。
- ~~安装命令追加 `--config.store-dir=<root>`~~ —— 去掉：全局安装本来就用全局 store，写死只会**覆盖用户在 `~/.npmrc` 里配的 store**。
- ~~把 store 路径写进 `metadata.updateStoreDir` 并在 GUI 展示~~ —— 去掉：随上一个动作一并撤回（`metadata` 因此少一个键，§4.8 的「新增 3 个可选字符串键」保持准确）。
- **保留**：spawn 的 `cwd` 固定为 `$HOME`，但理由换成 §4.10 的那条（启动目录被删 → `spawn` ENOENT）。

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
- [x] 在 `src/service/system-notifications.ts` 增加 `RunProcessOptions.cwd`，自更新子进程的 `cwd` 固定为 `$HOME`（验收：单测断言 `runProcess` 的 `cwd` 生效且等于 `homedir()`）
- [x] ~~把本次更新实际使用的 store 路径写入通知 `metadata.updateStoreDir` 并在 GUI 展示~~ **已按 §3.5.4 回退**（前提被推翻，见 §4.16 与 §7.11）
- [x] 按 §4.14 / §4.15 调整 `package.json`：`@opencode/cli` 从 `optionalDependencies` 移到 `devDependencies`、区间收紧为 `~2.4.2`，并重新生成 `pnpm-lock.yaml`（验收：`package.json` 形态与区间与决策一致；lockfile 中该依赖不再挂在 optionalDependencies）
- [x] 新增 `src/service/agent-sdk/opencode-v2-runtime.ts`：探测 opencode v2 运行时（来源分级：环境变量 / 打包 / 桌面版 / PATH）与按需安装命令 `@opencode/cli@~2.4.2`（验收：单测断言探测结果与安装命令）
- [x] 新增 `src/service/routes/agent-runtime.ts` 路由：`GET /api/agent-runtime/opencode-v2` 返回运行时状态、`POST /api/agent-runtime/opencode-v2/install` 后台安装（验收：新增单测断言两条路由）
- [x] 新增 `src/gui/src/lib/agent-runtime.ts` 纯函数（缺运行时的提示文案与引导入口判定）与 `src/gui/src/components/AgentRuntimeNotice.tsx`（提示 + 一键安装按钮 + 可复制命令），挂到 `GlobalConfigDialog` 与 `ProjectConfigDialog` 的 Agent 选择处（验收：新增 GUI 单测断言纯函数输出与文案键）
- [x] 更新 `src/service/agent-sdk/opencode-v2-adapter.ts` 的「找不到 CLI」报错文案：说明运行时不再随包安装，并给出安装命令（验收：单测断言文案含安装命令）
- [x] 在 `src/gui/src/i18n/zh-CN.ts` 与 `src/gui/src/i18n/en.ts` 补齐新增文案键（验收：两语言 `systemNotifications` / `agentRuntime` 键集合完全一致）
- [x] 跑通 `pnpm vitest run` 与 `pnpm typecheck`（验收：两条命令退出码均为 0）
- [x] 端到端冒烟：用仓库构建产物触发一次真实更新，验证子进程 cwd 为 `$HOME`（验收：服务日志出现 install output 且子进程 cwd 等于 home 目录）
- [x] 按 §3.5.4 的实测结论回改：撤掉 `--config.store-dir` 与 `metadata.updateStoreDir`、清掉所有基于「store 不可复用」的注释与断言、修正 `opencode-v2-{runtime,adapter}.ts` 与 `vite.config.ts` 里把 `@opencode/cli` 说成「可选依赖」的表述（验收：`grep -r "store-dir\|updateStoreDir" src` 只剩「刻意不做」的说明与对应断言；全量单测与 typecheck 退出码 0）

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

### 7.6 追加调查：把「每次都下大二进制」查到底

用户追问「如何避免每次都下载这么大的二进制包 / 符合兼容条件是否可以跳过」，于是把 pnpm 侧查到底，得到三个互相独立的结论（详见 §3.5）。

- **依赖树里约 1.35 GB 是平台原生二进制**：`@opencode/cli-linux-x64` 263 MB + `-baseline` 263 MB + `@openai/codex` 438 MB + `@anthropic-ai/claude-agent-sdk-linux-x64` 384 MB（均为 store 内实测）。
- **兼容判据是协议不是包版本**：`resolveOpenCodeV2Cli()` 的五级候选链（环境变量 → 打包 launcher → 平台包真二进制 → 桌面版 → PATH）+ `probeOpencodeGeneration()` 代际探测已经保证「用户有可用 opencode v2 时，打包二进制可跳过」在功能上成立。
- **但真正的元凶是本机 pnpm store 对 pnpm 12.21.0 不可复用**：同一 store 连续两次装 `hono@4.13.23` 都是 `downloaded 1`；在线装 store 里已有的 `@opencode/cli@2.4.2` 仍重下 130 MB；而用**同一个 pnpm** 新建的 store，第二次装立刻 `reused 1, downloaded 0`（hono 与 chalk 交叉验证，22 ms 完成）。即：**一次 YorZ 更新实际重下的是整棵依赖树**，不止那 130 MB。**（→ 2026-12-04 复核推翻，见 §3.5.4 与 §7.11）**
- **附带发现**：pnpm 12 的 store 路径随 cwd 变化（`$HOME` 内 → 全局 store；`/tmp` 下 → 空的本地 store），而 YorZ 服务启动后 `pnpm add -g` 继承服务 cwd → 从 `$HOME` 之外启动服务就会用上空 store。已列入 §4.10。**（→ 复核推翻：对全局安装不成立，见 §3.5.4 ④）**
- **已排除的方案**：`--no-optional` 虽能跳过全部平台二进制，但会连带干掉 codex（438 MB）与 claude（384 MB）的原生运行时，等于把三个适配器一起哑火；且它并不解决 store 不可复用的问题。
- 本轮未改动任何源码（只做了只读调查与隔离环境实验），spec 按「变更重开流程」切回 `plan`，并就 §5.1 / §5.2 两个产品取舍征询。

### 7.7 消费用户批注：两项产品决策已定

- 用户对 §5.1 / §5.2 两个 `[choice]` 各给出一个选择，均为批注里点名的推荐项：**只把 `@opencode/cli` 改为按需安装**（codex / claude 的原生运行时保持默认安装）、**版本区间收紧为 `~2.4.2`**。
- 批注消费规则：两条 `！！！选择` 均已并入 §4.14 / §4.15 的方案与决策记录，`## 待确认项` 随之清空（`_暂无_`），`## 用户批注` 整章删除。
- 落地方案的三个关键判定（均在本机实测过，不靠推断）：
  - `devDependencies` 不会被装到**消费者**机器上——把 `@opencode/cli` 从 `optionalDependencies` 挪过去，就能让「不装那 526 MB」成立，同时仓库自身开发照旧能拿到 opencode v2。
  - pnpm 的 `store-dir` 要的是**根目录**：实测 `pnpm store path --config.store-dir=/tmp/x` → `/tmp/x/v11`，所以必须先去掉 `pnpm store path` 输出末尾的 `/v\d+`。
  - 区间 `~2.4.2` 与按需安装命令共用同一个来源（`package.json` 的 devDependency 声明），避免两处漂移。

### 7.8 store 目录固定与可见（**已按 §7.11 回退**）

> 本节记录的是当时按 §3.5.3（现已推翻）落地的实现，**其 store 相关部分已整体撤回**，仅保留 `cwd` 固定 `$HOME`。回退细节见 §7.11。

- **命令拼装**（`src/service/system-notifications.ts`）：
  - 新增 `resolveGlobalPackageInstall()`（按包管理器拼「全局安装某包」）与 `resolveGlobalInstallCommand()`（YorZ 自更新的薄封装）；`planInstallCommand()` 把命令与包管理器固化成一份「计划」。
  - `resolveGlobalInstallCommand()` 新增第 4 个参数 `opts`（**现在只剩 `manager`**），旧调用点不受影响。
  - ~~新增 `stripStoreVersionSuffix()`~~ / ~~`resolvePnpmStoreRoot()`~~：**已删除**（前提推翻后不再需要知道 store 路径）。
  - `RunProcessOptions` 新增 `cwd`；`defaultRunUpdate()` 把子进程 cwd 固定为 `$HOME`（保留，理由见 §4.10）。
- ~~**通知与界面**：`update()` 写入 `metadata.updateStoreDir`，GUI 多一行「store 目录：…」~~：**已撤回**。
- **一致性**（保留）：通知里展示的 `updateCommand` 与真正 spawn 的命令来自同一份 `plan`（单测断言 `ctx.command.text === metadata.updateCommand`）；错误文案里的「可在终端手动执行：…」也用同一份命令，用户照抄的行为与自动更新一致。
- **验证**（现只剩 cwd 与一致性两项）：单测断言 `runProcess` 的 cwd 生效（用 `node -e 'process.stdout.write(process.cwd())'` 断言等于 `homedir()`）；端到端冒烟（假 `pnpm` 替身隔离真实网络）显示子进程 cwd = `$HOME`。

### 7.9 运行时按需安装（§5.1 / §5.2 决策落地）

- **依赖形态**：`package.json` 里 `@opencode/cli` 从 `optionalDependencies` 移到 `devDependencies`，区间 `^2.3.0` → `~2.4.2`；`pnpm-lock.yaml` 重新生成。
  - 实测安装输出直接印证了形态变化：`optionalDependencies: - @opencode/cli 2.3.0` / `devDependencies: + @opencode/cli 2.4.2`——**消费者**（`pnpm add -g @yorz/cli`）不再被装上这 526 MB，仓库自身开发照旧拿得到。
  - lockfile 里把 `@opencode/cli` 钉在 **2.4.2**（而不是重新解析出的 2.4.4）：本机 store 里已有 2.4.2，`pnpm install` 因此 `downloaded 0 / reused 116`；否则每次 re-resolve 都要在本机 2 KB/s 的网络上下 130 MB——正是本 spec 要治的病。
- **按需安装通路**：
  - 新增 `src/service/agent-sdk/opencode-v2-install.ts`（包名、区间、安装命令）与 `src/service/agent-sdk/opencode-v2-runtime.ts`（探测 + 安装管理器）。
  - `resolveOpenCodeV2Cli()` 拆出 `resolveOpenCodeV2CliWithSource()`：候选链不变，但**带上来源分级**（`env` / `packaged` / `packaged-platform` / `desktop` / `path`），界面能告诉用户「你这份 opencode v2 是从哪来的」。
  - 新增路由 `GET /api/agent-runtime/opencode-v2`（状态）与 `POST /api/agent-runtime/opencode-v2/install`（后台安装；已在装时返回 409，绝不拉起第二个包管理器进程）。服务退出时 `dispose()` 终止未完成的安装子进程。
  - 探测结果缓存 30 秒：探测要真的把候选跑一遍 `--version`，不能每次轮询都做；安装开始/结束都会让缓存作废。
- **GUI 引导**：
  - 新增 `src/gui/src/lib/agent-runtime.ts` 纯函数 `describeRuntimeNotice()`：不是 opencode v2 → 不提示；已有运行时 → 不提示；否则按「缺运行时 / 安装中 / 安装失败」给不同语气，安装中禁用按钮（再点一次会拉起第二个包管理器进程）。
  - 新增 `src/gui/src/components/AgentRuntimeNotice.tsx`：提示 + 「一键安装」+「复制命令」+ 可复制的命令文本；挂在全局设置与项目设置的 Agent 选择处，**只在弹窗打开时**才探测。
  - 适配器的「找不到 CLI」报错同步改写：说明运行时不再随包安装，并给出 `pnpm add -g @opencode/cli@~2.4.2`。
  - i18n：zh-CN / en 各补 `agentRuntime` 8 个键；新增 `src/gui/src/i18n/__tests__/i18n-parity.test.ts` 锁住两端词典键集合一致（当前各 440 个叶子键）。
- **验证**：服务侧 `opencode-v2-runtime.test.ts` 6 条（探测命中/缺失、安装只启动一次、失败原因、两条路由 200/409）、`opencode-v2-adapter.test.ts` 新增 3 条（来源分级、env 来源、报错文案含安装命令）、GUI 侧 `agent-runtime.test.ts` 6 条；`npx tsc -b` 无错误；`npx vitest run` → **114 个文件 / 1157 条用例（1149 通过 / 8 跳过）全绿**。

### 7.10 收尾（部分已被 §7.11 修正）

- 本轮改动文件 15 个：服务侧 `system-notifications.ts`、`agent-sdk/{opencode-v2-runtime,opencode-v2-install,opencode-v2-adapter}.ts`、`routes/agent-runtime.ts`、`server.ts`、`index.ts`；GUI 侧 `lib/agent-runtime.ts`、`lib/system-notifications.ts`、`components/AgentRuntimeNotice.tsx`、`components/SystemNotifications.tsx`、`components/GlobalConfigDialog.tsx`、`components/ProjectConfigDialog.tsx`、`i18n/{zh-CN,en}.ts`、`gui-shared/api/index.ts`；加 `package.json`、`pnpm-lock.yaml` 与 4 个测试文件。
- 对外协议：`SystemNotification.metadata` 新增 1 个可选字符串键 `updateStoreDir`（**→ 已按 §7.11 撤回，最终为 0 个新增键**）；新增 2 条只读/触发型路由（`GET/POST /api/agent-runtime/opencode-v2`）；`SystemNotificationAction` 取值集合不变；**无字段删除、无枚举变更**。
- ~~仍然遗留（本机，未做）：`pnpm store` 对 pnpm 12.21.0 不可复用这件事本身要靠「换新 store」解决（§4.11）~~ **→ §3.5.4 实测推翻，「换 store」这个行动项作废**（换 store 反而要重下 1.35 GB，而复用本来就正常）。
- 未做（超出本 spec 范围）：codex / claude 的原生运行时仍随包安装（用户决策明确保留），一次更新仍要带上那 822 MB。

### 7.11 复核推翻「store 不可复用」，回改方案与代码

用户追问「为什么无法复用 pnpm store / 为什么 optional 依赖要下载」，于是把 store 拆开实测，**推翻了 §3.5.3 的结论**（证据全文见 §3.5.4），并据此回改。

**被推翻的结论与对应处置：**

| 原结论                                              | 实测                                                                                | 处置                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| store 对 pnpm 12 不可复用（连小包都重下）           | `--offline` 装 130 MB 平台包也是 `reused 1, downloaded 0`                           | §3.5.3 标注推翻；§4.11「换新 store」行动项**作废**                  |
| store 路径随 cwd 变化 → 从 `$HOME` 外启动就全量重下 | 只对**项目内安装**成立；`pnpm add -g` 始终用全局 store，连 cwd 的 `.npmrc` 都不采纳 | 撤掉 `--config.store-dir` 强制；`cwd` 固定 `$HOME` 保留但**换理由** |
| 一次更新要重下整棵依赖树 / 1.35 GB                  | 稳态只下 `@yorz/cli` 自身；漂移时才重下 263~526 MB                                  | §3.5.1 / §3.6 / §3.5.4 ⑤ 改正口径                                   |

**代码回改：**

- `src/service/system-notifications.ts`：
  - 删除 `stripStoreVersionSuffix()` / `resolvePnpmStoreRoot()` / `resolvePnpmStoreRootCached()` / `resetStoreRootCache()` / `STORE_PATH_TIMEOUT_MS`。
  - `GlobalInstallCommandOptions` 去掉 `storeDir`（只留 `manager`）；`resolveGlobalPackageInstall()` 不再追加 `--config.store-dir`，并留下「**刻意不做** + 实测理由」的注释。
  - `UpdateCommandPlan` 去掉 `storeDir`；`SystemNotificationCenterOptions` 去掉 `resolveStoreDir`；`update()` 不再解析 store、不再写 `metadata.updateStoreDir`（少一次子进程 spawn）。
  - `describeInstallCommand()` / `releaseAgeGuidance()` / `describeUpdateError()` 去掉 `storeDir` 形参。
  - `defaultRunUpdate()` 的 `cwd: homedir()` **保留**，注释换成真实理由：启动目录被删 → `spawn` 直接 `ENOENT`（实测复现）。
- GUI：`lib/system-notifications.ts` 的 `UpdatingSummary` 去掉 `storeDir`；`SystemNotifications.tsx` 去掉「store 目录」那一行；zh-CN / en 各删 `systemNotifications.storeDir` 键。
- 注释与表述纠错：`opencode-v2-runtime.ts` 头部说明（原写「每次更新都可能重下 500+ MB」→ 改为「跨小版本才重下 263~526 MB」并说明 optional 依赖是**默认要装**且**传递**）；`opencode-v2-adapter.ts` 里把 `@opencode/cli` 说成「可选依赖」的两处；`vite.config.ts` 的 external 注释。
- 测试：`system-notifications.test.ts` 把「命令必须写死 store」改成**反向断言**——命令**不得**含 `store-dir`、metadata **不得**有 `updateStoreDir`（否则会覆盖用户自己配的 store）；GUI 测试与 i18n parity 测试同步回退。

**验证**：`grep -r "store-dir\|updateStoreDir" src` 只剩「刻意不做」的注释与对应断言；`npx tsc -b` 无错误；`npx vitest run` → **114 个文件 / 1155 条用例（1147 通过 / 8 跳过）全绿**（比回退前少 2 条用例，即被删掉的 store 相关断言）。

**由此产生的净效果变化：** 本轮回退**没有削弱**第一轮的修复 —— 看门狗 / 后台受理 / 并发守卫 / 取消 / 进度可见 / 按需安装运行时全部原样保留；去掉的只是一个建立在错误前提上、且会覆盖用户 pnpm 配置的强制参数。真正让「更新不再拖 526 MB」的是依赖形态与版本区间（§4.14 / §4.15），那部分未动。
