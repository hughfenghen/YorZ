---
stage: done
last_action: '任务全部完成，标记 done'
updated_at: '2026-12-03 17:48:00'
summary: '修复 opencode-v2 适配器两处缺陷：Agent 用 question 工具发起的交互式选择经由 form 服务交互、适配器未处理导致 turn 永不终止；会话历史接口默认只回 50 条导致刷新后丢失部分历史。'
---

# opencode-v2：会话卡死在「方案选择」永不终止 + 刷新后历史丢失

## 1. 背景

用户原始需求（原文）：

> 类型：fix
>
> 最近使用 opencode-v2 Agent发现两个问题：
>
> 1. 会话可能卡在某个阶段，永不终止；如观察到的现象，卡在方案选择上，在 TUI 终端中会弹出选择交互，在 YorZ 中会话卡住，内容折叠在工具调用中，会话永不终结
> 2. 会话内容丢失；刷新 YorZ 页面后，会话只包含 Agent 最近几条输出的消息，丢失部分历史消息； `~/my-space/wechat-wangba-analyze` 项目中 opencode-v2 最新一条会话就是这个现象

两个现象都发生在 `opencode-v2`（opencode 2.x 的 HTTP/SSE 协议适配器）上，其它适配器（claude / codex / pi / opencode v1）不受影响。

## 2. 需求

1. **不卡死**：当 Agent 通过交互式提问（`question` 工具 → 「方案选择」）或权限请求把控制权交回用户时，opencode-v2 的这一轮**必须**以成功 / 失败 / 中断三种终态之一结束，不得无限等待。
2. **不丢历史**：刷新 YorZ 页面后重读一个 opencode-v2 会话，必须拿到该会话的**完整**消息序列，而不是只有最近若干条。

## 3. 现状分析

### 3.1 opencode-v2 的取数与事件通路

```mermaid
flowchart LR
    subgraph Svc[Service 进程]
        Adapter[opencode-v2 适配器]
        Manager[会话管理器]
    end
    subgraph OC[opencode 2.x 本地服务端]
        HTTP[HTTP 路由]
        Event[全局事件流]
    end
    subgraph FE[前端]
        Chat[聊天面板]
    end
    Adapter -->|创建会话 / 提交提示 / 读消息| HTTP
    Adapter -->|订阅全局事件流| Event
    Event -->|按会话号分发| Adapter
    Adapter -->|归一化事件| Manager
    Manager -->|SSE| Chat
```

- 适配器把「推送式事件」翻译成归一化的 `AgentEvent` 流，`SessionManager` 逐条广播给 GUI。
- 一轮 turn 的**结束**只有一个来源：适配器收到 `session.execution.succeeded / failed / interrupted` 之一并关闭事件队列。

### 3.2 现象一：卡在「方案选择」，会话永不终止

opencode 2.x 里，Agent 的 `question` 工具**不再直接弹窗**，而是走服务端的 **form 服务**；而且它有**两个**阻塞点：

```mermaid
sequenceDiagram
    participant Agent as Agent 模型
    participant Tool as question 工具
    participant Server as opencode 服务端
    participant TUI as 客户端（TUI / YorZ）
    Agent->>Tool: 调用 question 工具
    Tool->>Server: ① 申请权限（action=question, resources=[*]）
    Server-->>TUI: 事件 permission.asked
    TUI->>Server: 答复权限
    Tool->>Server: ② 建一张 form（字段 q0 q1…，metadata.kind=question）
    Server-->>TUI: 事件 form.created
    Note over TUI: TUI 弹出可交互的选择组件
    TUI->>Server: 提交答案 / 取消
    Server-->>Tool: 工具返回，Agent 继续
```

**两个阻塞点必须都处理**：只处理 form 会卡在权限那一步；只处理权限会卡在表单那一步。

YorZ 侧断链的**四个环节**（按发生顺序）：

1. **适配器不认 permission / form 事件**：`OpenCodeV2Session.send()` 的事件 switch 只处理文本增量、工具调用、工具结果、step、execution 这几类，**没有** `permission.asked` / `form.created` 分支，落到 `default: break` 被静默丢弃。
2. **事件在派发前就被丢掉**：`V2EventBus.dispatch()` 按 `data.sessionID` 过滤，而 `form.created` 的会话号嵌套在 `data.form.sessionID` 里 —— 即使补上 case，事件也到不了订阅者。
3. **工具永远不返回**：没人回答 form，`question` 工具就一直停在 `running`，于是 `session.tool.success / failed` 不来，`session.execution.succeeded / failed` 也不来。
4. **队列永不关闭**：`send()` 的事件队列没有终态事件就不会 `close()` → `SessionManager` 的 `for await` 永不退出 → 会话状态永远 `running` → 工具块永远停在「有调用、无结果」。

于是用户看到的就是：**内容折叠在工具调用里，会话永不终结**。

YorZ 的其它适配器都不存在这个问题，因为它们**根本不产生交互式请求**：claude 走 `permissionMode: 'bypassPermissions'` + `allowDangerouslySkipPermissions: true`，opencode v1 把 `edit / bash / webfetch / external_directory` 等权限全部设成 `allow` —— 只有 opencode-v2 适配器既没有配权限规则，也没有接 form / permission 协议。

form 还是**易失**的（只存在于 opencode 服务端内存，不落库）——YorZ 或 opencode 服务端一重启，form 直接蒸发，工具却仍留在 `running`，问题不可恢复。

<details>
<summary>精确层：现象一的证据与协议细节</summary>

- opencode 官方 issue [#42541](https://github.com/anomalyco/opencode/issues/42541) 确认了 V2 的语义变化：`question` 工具已由 form 服务承载，客户端**应消费 form API**；官方给出的口径是「服务端发出 `form.created`，form 带 `metadata.kind === "question"`、工具归属信息 `metadata.tool`，字段名为 `q0`、`q1`……；pending 请求可从 `GET /api/form/request`（按 location）与 `GET /api/session/{sessionID}/form`（按会话）恢复；用 `POST /api/session/{sessionID}/form/{formID}/reply` 回答，body 形如 `{ "answer": { "q0": " Yes ", "q1": [" A ", " B "] } }`」。
- 上游 `packages/cli/src/run/noninteractive.ts`（opencode v2.4.4）是**非交互客户端的官方参照实现**：收到 `form.created` → `cancelForm(form)`，且仅当 `form.metadata?.kind === "question"` 时附带文案 `This non-interactive run cannot ask the user questions, so the question was cancelled. Continue without an answer; make reasonable assumptions and state them.`；收到 `permission.asked` → `replyPermission(request)`，自动模式下 `decision: "once"`，否则 `decision: "reject"` 并附 `PERMISSION_REJECTED_FEEDBACK`。它在 prompt 入场后还会**额外 list 一次** pending form / permission（`session.form.list` / `permission.list`）来补事件流的竞态窗口。
- 本机 opencode v2.3.0 服务端实测（`opencode serve` + Basic 鉴权 + `x-opencode-directory` 头）：
  - `POST /api/session/{sid}/form` → `200 {data:{id,sessionID,title,fields[]}}`，随后事件流出现 `form.created`，其 `data` 为 `{form:{id,sessionID,title,fields[]}}`（**会话号嵌套**）。
  - `POST /api/session/{sid}/form/{fid}/reply` body `{answer:{choice:"a"}}` → `204`，随后事件 `form.replied`（`data={id,sessionID,answer}`，会话号在顶层）。
  - `DELETE /api/session/{sid}/form/{fid}?message=...` → `204`，随后事件 `form.cancelled`；重复结算 → `409 FormAlreadySettledError`（幂等保护）。
  - `POST /api/session/{sid}/form/{fid}/cancel` → `404`（不存在，别名不可用）。
  - `GET /api/session/{sid}/form` 只返回**仍未结算**的 form。
  - 协议包 `@opencode/protocol@2.3.0` 与 `@2.4.4` 的端点形状一致（`session.form.list/create/get/reply/cancel`）。
  - 权限端点：`GET /api/session/{sid}/permission`、`POST /api/session/{sid}/permission/{rid}/reply` body `{decision:"once"|"always"|"reject", message?}`。
- 本机 `~/.local/share/opencode/opencode.db` 的 `session_message` 统计：全库 `question` 工具调用 62 次，其中 12 次落在 `error` 状态，错误文案是 `The user dismissed this question` / `Tool execution interrupted` —— 说明这些会话最终都是被**人为中断**才收尾的，而不是正常终止。
- YorZ 侧相关代码位置：`src/service/agent-sdk/opencode-v2-adapter.ts:685-783`（事件 switch）、`:532-544`（`V2EventBus.dispatch` 按 `data.sessionID` 过滤）、`:641-804`（`send()` 的队列与终止条件）、`:806-817`（`abort`）。
</details>

### 3.3 现象二：刷新后只剩最近几条消息

`GET /api/session/{id}/message` 是**分页**接口，但适配器只发了一次**无参**请求：

- 协议（`@opencode/protocol` 的 `SessionMessagesQuery`）：`limit` 可选（1..200，**缺省时返回默认页大小**）、`order` 可选（`asc` / `desc`）、`cursor` 可选（不透明串）、`type` 可选。
- 响应体为 `{ data: Message[], cursor: { previous?, next? } }`。
- 实测：无参请求返回**恰好 50 条**、`desc`（newest-first）；`limit=200` 返回 200 条；`limit=1000` 被服务端以 `400 Expected a value less than or equal to 200` 拒绝。
- 实测游标翻页：`order=asc` + `cursor.next` 可以**无缝、无重叠**地走完整条时间线（page1 首条 = 全局最早消息，page3 末条 = 全局最后一条）。

而适配器的 `getMessages()` 直接把这一页（50 条 newest-first）`reverse()` 后交给 GUI —— 于是**每一条超过 50 条消息的会话，刷新后都会丢掉除最近 50 条以外的全部历史**。

现场样本完全吻合：`wechat-wangba-analyze` 项目里 opencode-v2 最新会话 `ses_dc514c975ffeSXG9qc4L3bn7o0`，数据库里共 **222** 条消息，接口只回 **50** 条 → **172 条历史丢失**，丢掉的正是「Agent 较早的那些输出」，与用户描述的「只包含 Agent 最近几条输出的消息」一致。

<details>
<summary>精确层：现象二的证据</summary>

- 适配器取数点：`src/service/agent-sdk/opencode-v2-adapter.ts:975-1009`（`getMessages`），`:977` 发出 `GET /api/session/${id}/message`（**无 query**）。
- 调用链：GUI 读历史 → `SessionManager.getMessages()`（`src/service/session-manager.ts:392-397`）→ `adapter.getMessages(sid)`；spec 聚合读走 `getSpecMessages` / `getSessionGroupMessages`（`:409-431`），每个会话各调一次 —— 所以**每个**超长会话都各自丢一次。
- 现场计数（`~/.local/share/opencode/opencode.db`）：`select count(*) from session_message where session_id='ses_dc514c975ffeSXG9qc4L3bn7o0'` → `222`；而接口无参返回 50 条。
- 接口实测（opencode v2.3.0）：`?limit=50&order=asc` 首条 `msg_23aeb36bb001S7Ry4zLshAfnYB`（全局最早）、末条 `msg_23af2d0a9001Xjq9UJE0wNau2g`；带 `cursor.next` 的第二页首条 `msg_23af2f96f001WoRcp13F7BI3Zc` 紧接上一页末条，第三页首条 `msg_23afc3439001OqZEa2aZXvtRU` 紧接第二页末条 —— 三页连续、无重叠、无缺口。
- 消息 `type` 取值实测：`idle` / `assistant` / `user` / `system` / `synthetic`（`user` 消息的正文平铺在 `text` 上，`assistant` 的正文在 `content[]` 里，分片类型有 `text` / `reasoning` / `tool`）。适配器现有过滤逻辑（只取 `user` / `assistant`）保持不变。
</details>

## 4. 技术实现方案

### 4.1 修复一：消息历史游标分页

改 `OpenCodeV2Adapter.getMessages(id)`，把「一次无参请求」换成「游标全量翻页」：

```mermaid
flowchart TD
    Start[读取某会话历史] --> P1["首屏：order=asc + limit=200"]
    P1 --> Acc[按页拼接，保持最旧在前]
    Acc --> Has{响应里还有 cursor.next?}
    Has -->|有| P2["续页：仅带 cursor + limit=200<br/>不再带 order"]
    P2 --> Acc
    Has -->|没有| Done[归一化成 NormalizedMessage 列表]
    Acc --> Cap{页数超过上限?}
    Cap -->|是| Cut[截断 + 记 warn 日志]
    Cap -->|否| Has
    Cut --> Done
```

要点：

- **首屏用 `order=asc`**：直接拿到最旧在前，后续页只带 `cursor`（协议明确「不要与 order 组合」），顺序由游标保持 —— 实测三页连续无缝。
- **`limit=200`**：协议上限（超过会被 400 拒绝），把往返次数压到最低。
- **上限保护**：默认最多 50 页（≈10000 条），超出即截断并记 warn —— 防止异常数据把一次读取拖成无界循环。
- **容错**：`cursor` 非法（`400 InvalidCursorError`）→ 停止翻页、保留已取内容、记 warn，**不抛错**（部分历史远好过整个读取失败）。
- **形状不变**：仍然返回 `NormalizedMessage[]`，Service / GUI 其它层零改动。

### 4.2 修复二：form / permission 事件通路与兜底结算

全部改动收敛在 `src/service/agent-sdk/opencode-v2-adapter.ts`，**不动** `AgentEvent` 联合类型、SSE 线格式与任何 GUI 代码。

```mermaid
flowchart TD
    Ev[全局事件流] --> Sess["提取会话号<br/>data.sessionID 或 data.form.sessionID"]
    Sess --> Kind{事件类型}
    Kind -->|form.created| FC["识别 metadata.kind<br/>question = Agent 提问"]
    Kind -->|permission.asked| PA["权限请求"]
    FC --> Cancel["DELETE 表单 → 带反馈文案"]
    PA --> Allow["POST 回复 decision=once"]
    Cancel --> ToolRet["工具返回 → turn 继续 → 终态事件"]
    Allow --> ToolRet
    ToolRet --> End[session.execution.* → turn 结束]
```

四件事：

1. **事件派发兼容嵌套会话号**：`V2EventBus.dispatch()` 的会话号提取改为「先看 `data.sessionID`，再看 `data.form.sessionID`」，否则 `form.created` 会在派发前被丢掉。
2. **新增两个事件分支**：
   - `form.created` → 解析 `data.form`（`id` / `sessionID` / `title` / `metadata.kind` / `fields[]`），记一条 agent 日志（只记 id/title/kind/字段数，不记正文），随后 `DELETE /api/session/{sid}/form/{fid}?message=<文案>` 结算掉它。
     - `metadata.kind === "question"`（Agent 的 `question` 工具）沿用上游语义给模型一句可执行的反馈：无法呈现交互式提问、问题已取消、请自行拿主意继续并说明假设。
     - 其它 kind（`websearch.provider` / `mcp-elicitation`）同样结算掉（否则必然卡死），但文案不同 —— 它们不是 Agent 的提问，取消意味着那一类能力本轮不可用。
   - `permission.asked` → `POST /api/session/{sid}/permission/{rid}/reply`，body `{decision: "once"}`。
3. **prompt 之后的补偿扫描**：`sendPrompt()` 成功后立刻拉一次 `GET /api/session/{sid}/form` 与 `GET /api/session/{sid}/permission`，结算事件流竞态窗口内漏收的 pending 请求（上游 noninteractive 也是这么做的）。
4. **turn 期间的周期性兜底扫描**：事件流是**易失**的（断线即丢），所以在 turn 进行中每 15 秒扫一次上面两个端点，结算新出现的 pending —— 这是「永不终止」的最终保险。结算失败则下一轮重试；连续失败 3 次即记 error 日志并 `POST /api/session/{sid}/interrupt` 强制中断本轮（`session.execution.interrupted` 会让 turn 结束），确保 YorZ 侧这一轮**一定**有终态。

### 4.3 决策说明与被否决的备选

| 决策点                       | 结论                                 | 理由                                                                                                                                                                                                                                       | 被否决的备选                                                                                                                                                                 |
| ---------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 交互式提问在 YorZ 怎么处置   | 立即自动取消 + 给模型一句可执行反馈  | 本 spec 是 `fix`：目标是「不卡死」。上游非交互客户端亦如此；不引入 GUI / 线协议变更 → 零 breaking                                                                                                                                          | ① 在 GUI 渲染可交互选择卡片（跨桌面 + 移动端 + service 路由 + i18n，约 10 个文件，属 `feat` 范畴）；② 让用户在聊天框手打答案再转发（答案 → form 字段的映射不确定，容易误答） |
| 权限请求自动答复             | `decision: "once"` 放行              | 与 YorZ 既有立场一致（claude 适配器 `permissionMode: 'bypassPermissions'` + `allowDangerouslySkipPermissions: true`；opencode v1 把各权限项设成 `allow`；本机 opencode `permission` 表为空）；自动拒绝会让 Agent 的写文件 / 跑命令全部失败 | `decision: "reject"`：turn 仍会结束，但 Agent 的工作全废                                                                                                                     |
| 历史分页策略                 | `order=asc` + `cursor.next` 全量翻页 | 协议原生支持，单页上限 200，翻页即可拿全量                                                                                                                                                                                                 | ① 只把 `limit` 提到 200（超过 200 条的会话仍丢历史）；② 直接读本地 `opencode.db`（绕过适配器抽象，且 v1/v2 存储结构不同）                                                    |
| 要不要加 turn 硬超时         | 不加                                 | 合法的长任务可以很久没有终态事件，硬超时会把正常长任务误杀                                                                                                                                                                                 | 固定 N 分钟无终态即 `interrupt`（误杀风险）                                                                                                                                  |
| 要不要新增 `AgentEvent` 变体 | 不新增                               | 结算逻辑完全在适配器内部闭环；新增变体会牵动 SSE 线格式与两端 GUI                                                                                                                                                                          | 新增 `{type:'question'}` 事件 + 聊天流里的问题卡片                                                                                                                           |

**已知边界**：上述「不卡死」的保证覆盖的是**已知的待答请求**（事件送达，或待答列表接口可用）。若服务端整体不可达（待答列表也查不到），适配器无从得知本轮正在等谁回答，此时仍依赖 YorZ 既有的「中止」按钮兜底 —— 这类场景属于服务端故障，不在本 spec 的修复范围内。

**后续方向（不在本 spec 范围）**：把 `form.created` 透传成新的 AgentEvent，在桌面端与移动端渲染可交互的选择卡片并支持提交答案；届时 4.2 的「自动取消」降级为「超时兜底」。需要时可在 `## 追加任务` 里以 `[open]` 条目追加。

### 4.4 影响范围与兼容性

```mermaid
flowchart TB
    subgraph Changed[本次改动的模块]
      A[opencode-v2 适配器<br/>事件派发 + form/permission 结算]
      B[opencode-v2 适配器<br/>消息历史游标分页]
      C[适配器单元测试<br/>新增断言]
    end
    subgraph Untouched[完全不受影响的模块]
      D[归一化事件类型与 SSE 线格式]
      E[桌面端 GUI]
      F[移动端 GUI]
      G[claude / codex / pi / opencode v1 适配器]
    end
    A --> D
    B --> D
    classDef breaking fill:#ffdddd,stroke:#e03131,color:#c92a2a
    classDef affected fill:#fff3bf,stroke:#f08c00,color:#e67700
    class A affected
    class B affected
    class C affected
```

- **改动文件**：`src/service/agent-sdk/opencode-v2-adapter.ts`、`src/service/__tests__/opencode-v2-adapter.test.ts`。
- **协议 / 类型 / UI**：零改动 —— `AgentEvent` 联合类型、SSE 线格式、桌面端与移动端组件、i18n 均不变。
- **兼容性**：🟡 无 breaking。`getMessages()` 的返回形状不变（只是变全了）；`send()` 的事件序列不变（只是不再无限等待）。
- **其它适配器**：完全不受影响。

## 5. 待确认项

_暂无_

## 6. 任务清单

- [x] 改造 `OpenCodeV2Adapter.getMessages()` 为游标分页：首屏 `order=asc&limit=200`，按响应 `cursor.next` 续页拼接，页数上限 50，cursor 非法时保留已取内容并停止（验收：新增单测断言两页拼接后按时间最旧在前、条数完整，且请求 limit ≤ 200）
- [x] 修正 `V2EventBus.dispatch()` 的会话号提取，兼容 `data.form.sessionID` 嵌套结构（验收：新增单测断言 `form.created` 能送达对应会话的订阅者）
- [x] 在 `OpenCodeV2Session.send()` 增加 `form.created` 分支：按 `metadata.kind` 生成取消文案并调用 `DELETE /api/session/{sid}/form/{fid}?message=...` 结算（验收：新增单测断言 DELETE 路径、query 与文案）
- [x] 在 `OpenCodeV2Session.send()` 增加 `permission.asked` 分支：调用 `POST /api/session/{sid}/permission/{rid}/reply`，body `{decision:"once"}`（验收：新增单测断言请求路径与 body）
- [x] 在 prompt 提交成功后立即补偿扫描一次 `GET /api/session/{sid}/form` 与 `GET /api/session/{sid}/permission`，结算事件流竞态漏收的 pending（验收：新增单测断言扫描请求发出且 pending 被结算）
- [x] 在 turn 进行期间每 15 秒周期性扫描 pending form/permission 并结算，作为事件流断线丢失的兜底（验收：新增单测断言周期扫描发生）
- [x] 结算连续失败达 3 次时调用 `interrupt` 强制结束本轮，保证 YorZ 侧 turn 一定有终态（验收：新增单测断言发出 interrupt 且 turn 以 error 事件收尾）
- [x] 更新既有 `normalizes v2 messages into role/parts, oldest first` 用例以匹配新的分页请求与返回顺序（验收：该用例通过）
- [x] 跑通 `pnpm vitest run src/service/__tests__/opencode-v2-adapter.test.ts` 与 `pnpm typecheck`（验收：两条命令退出码均为 0）

## 7. 执行记录

### 7.1 消息历史游标分页

- 改动：`src/service/agent-sdk/opencode-v2-adapter.ts` 的 `getMessages()` 由「一次无参请求」改为游标翻页 —— 首屏 `order=asc&limit=200`，后续页只带 `cursor`（协议明确 cursor 不能与 order 组合），页数上限 50；首页失败如实报错，翻页失败则保留已取内容并记 warn，不让半截历史变成整份读取失败。
- 补充一处防御：服务端若忽略 `order` 仍按 newest-first 返回，整段时间戳会严格递减，据此把它翻回来（`ensureOldestFirst`），避免历史在界面上倒着显示。
- 验证（真实服务端 + 真实会话 `ses_dc514c975ffeSXG9qc4L3bn7o0`，共 222 条原始消息）：修复前接口只回 50 条，**修复后读回 212 条**（其余 10 条是 idle/system/synthetic，适配器按设计过滤），首条正是此前丢失的那条 `/yorz-spec` 提示词，末条是会话的最后一次回复，时间戳严格递增。

### 7.2 form / permission 结算通路

- 事件派发：`V2EventBus.dispatch()` 的会话号提取改为「先看 `data.sessionID`，再看 `data.form.sessionID`」——`form.created` 此前就是在这一步被丢掉的。
- 新增 `form.created` 分支：按 `metadata.kind` 区分文案（`question` 类沿用上游非交互客户端的语义，让模型自行拿主意继续并说明假设），调用 `DELETE /api/session/{sid}/form/{fid}?message=...`。
- 新增 `permission.asked` 分支：调用 `POST /api/session/{sid}/permission/{rid}/reply`，body `{decision:"once"}`。
- 新增 prompt 提交后的补偿扫描 + turn 期间每 15 秒的周期扫描（`GET /api/session/{sid}/form` 与 `GET /api/session/{sid}/permission`），覆盖事件流竞态与断线丢失。
- 结算连续失败达 3 次 → `POST /api/session/{sid}/interrupt` 强制中断本轮；**中断也失败**（服务端整体不可达）→ 本地强制收尾并发出一条 error 事件，保证 YorZ 侧这一轮一定有终态。
- 实现中修掉一个自造的坑：周期扫描原先用 `Promise.all` 并发两个列表接口，其中一个失败会让整体放弃 —— 另一个接口的待答项就永远结算不掉。改为 `Promise.allSettled`，两个列表各自独立结算。
- 协议核对（真实 opencode 2.3.0 服务端）：适配器发出的 `DELETE …/form/{fid}?message=…` → `204`；重复结算 → `409 FormAlreadySettledError`（适配器把 409 当成功，`V2Http.json` 新增 `allow` 参数）；`GET …/form` / `GET …/permission` → `200`。

### 7.3 测试与验证

- 新增单测 8 条（`src/service/__tests__/opencode-v2-adapter.test.ts`，16 → 24 条）：游标翻页、翻页失败保留已取内容、`form.created` 结算（路径 + query + 文案）、`permission.asked` 答复（路径 + body）、prompt 后补偿扫描、周期扫描、结算失败 → interrupt、结算与中断皆失败 → 本地收尾。
- 既有 `normalizes v2 messages into role/parts, oldest first` 用例无需改动即通过（服务端返回 newest-first 时由防御逻辑翻正），并补上了分页请求形状的断言。
- live 回归：`src/service/__tests__/opencode-v2-smoke.live.test.ts` 新增一条「question 工具必须自己收尾」的用例（`OPENCODE_V2_LIVE=1` 打开）。
- **真实模型端到端验证（决定性证据）**：同一个 live 用例，让真实模型调用 opencode 的 `question` 工具 ——
  - 修复**前**：事件序列停在 `tool-use`，**240 秒不终止**，用例超时失败；
  - 修复**后**：事件序列 `tool-use → tool-result → text → text → turn-completed`，约 10 秒完成。
- 全量校验：`npx vitest run` → 1116 项（1109 通过 / 7 跳过）全绿；`npx tsc -b` 无错误；改动文件 prettier 检查通过。

### 7.4 收尾

- 改动文件仅 3 个：`src/service/agent-sdk/opencode-v2-adapter.ts`、`src/service/__tests__/opencode-v2-adapter.test.ts`、`src/service/__tests__/opencode-v2-smoke.live.test.ts`。
- `AgentEvent` 联合类型、SSE 线格式、桌面端与移动端组件、i18n 均未改动 → 零 breaking，其它适配器不受影响。
- 后续方向（GUI 内可交互的选择卡片）已记入 §4.3，可用 `## 追加任务` 的 `[open]` 条目追加。
