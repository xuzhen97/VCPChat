# Blueprint 节点状态模型与结项闭环设计（Spec v2 定稿）

> 工作区：`vcpchat`（`C:\VCPHub\VCPChat`）  
> 蓝图工作：`优化blueprint模块`（`work_1797647578554_5d3699ff`）  
> 负责节点：N5 节点状态考虑和设计（Nova）

---

## 1. 设计目标

解决当前 `projectStore.js`（10 态）、`nodeRunner.js` / UI（6 态）、顶栏统计（3 桶）三层割裂，以及 `waiting_reply` 一锅端、无法区分「普通待命 / 待人工确认 / 已完成」、节点缺少明确结项产物与交互闭环的问题。

核心原则：**用户看一眼画布，就能立刻知道哪些节点需要自己介入。**

---

## 2. 5 态主状态机

| 状态 | 中文 | 一句话边界 | 谁来触发 |
|---|---|---|---|
| `idle` | **空闲** | 没在跑（刚创建 / 跑完一轮待命 / 手动停止后） | 系统默认 / 自动回落 / 手动停止 |
| `running` | **运行中** | 正在生成回复、调用工具，或外部执行器排队/运行中 | 自动（发消息 / 启动 / 重试） |
| `waiting` | **待确认** | 存在该节点 `pending` 的提问（`AskUser`）、制品审批、分工提案（`ProposeNodes`）或交卷验收（`completion_review`） | 自动派生落盘 |
| `error` | **异常** | 接口调用失败、运行时异常或外部进程非零退出（附 `lastError`） | 自动 |
| `done` | **已完成** | 节点契约已交付并经用户确认的逻辑终态（追问可自动重开） | 用户手动标记 / 用户审批交卷通过 |

### 2.1 状态流转

```mermaid
stateDiagram-v2
    [*] --> idle: 创建节点
    idle --> running: 启动 / 发消息
    running --> waiting: 回合结束且有待确认项 / 提交交卷
    running --> idle: 正常结束且无挂起项 / 手动停止 / 宿主重启恢复
    running --> error: 运行异常 / 外部进程失败
    waiting --> running: 用户答复并续跑 / 打回交卷
    waiting --> idle: 用户答复不续跑且无剩余挂起项
    waiting --> done: 用户审批交卷通过 / 手动标记完成
    error --> running: 重试 / 发消息
    idle --> done: 手动标记完成
    done --> running: 追问重开
    done --> idle: 手动重开
```

### 2.2 派生角标（与主状态正交）

不污染主状态，继续由卡片独立角标展示：
- **上游变更（`stale`）**：上游节点返工更新了制品，当前节点 `staleReasons.length > 0`。
- **待回纸条（`notes`）**：有其他节点发给本节点且 `status === 'awaiting_reply'` 的纸条。
- **外部排队细节**：外部任务排队时主状态为 `running`，详情可显示 `external.lastJobStatus === 'queued'`。

### 2.3 旧状态静默迁移（向后兼容）

读取历史 `state.json` 时自动归一：
- `queued` → `running`
- `waiting_user` → `waiting`
- `waiting_reply` → 若该节点存在 `pending` 的 `inbox` 或 `proposals` 则为 `waiting`，否则为 `idle`
- `paused` / `stopped` / `blocked` → `idle`

---

## 3. 结项控制与产物闭环

### 3.1 什么时候结束
- **一轮对话结束**（`running` → `idle` / `waiting`）：仅表示本轮回复完成，不是节点结束。
- **节点结束**（→ `done`）：完成了节点契约，且产物与结论已确认。

### 3.2 两种结束方式（拍板权始终在用户）
1. **用户手动一键结束**：在节点抽屉/卡片点击「标记完成」，立即进入 `done`；随时可点「重开」回到 `idle`，或直接发消息重新进入 `running`。
2. **AI 主动交卷 + 用户审批**：
   - AI 认为工作完成，调用 `BlueprintController.SubmitCompletion`（或附带 `BLUEPRINT_SUBMIT_COMPLETION` 块），提交 `summary`（结项回执）与关联制品；
   - 系统在收件箱创建 `kind: 'completion_review'` 的待审批条目，节点状态进入 `waiting`；
   - 用户点「通过（`approved`）」→ 节点自动进入 `done`，写入 `completionSummary` / `completedAt`，名下 `draft` 制品自动升级为 `approved`；
   - 用户点「打回（`rejected`）」并附意见 → 节点自动进入 `running` 继续修改。

### 3.3 结束产生什么产物
1. **结项回执（`completionSummary`）**：精炼的最终结论，保存在节点元数据中。
2. **定稿制品（`approved` Artifacts）**：节点登记的制品在节点 `done` 时自动从 `draft` 升级为 `approved`，作为工作区事实源。

### 3.4 与其他节点的 3 条交互通道
1. **上下游接力（产物）**：上游 `done` 后，其定稿制品与结项回执自动注入下游提示词上下文；若上游返工修改制品，下游自动亮起 `stale` 角标。
2. **平级对齐（纸条 Note）**：并行节点通过 `SendNote` / `ReplyNote` 一问一答，不共享完整聊天历史。
3. **全局统筹（N0 总控）**：节点正式 `done` 时，自动向 N0 控制话题投递结构化结项回执（含结论与定稿制品路径）。

---

## 4. 改动清单

1. `modules/blueprint/projectStore.js`：收拢 5 态枚举、旧状态兼容、`completion_review` 收件箱类型、节点 `completionSummary` / `completedAt` 字段、`completeNode` / `reopenNode` 与 `hasPendingUserAction`。
2. `modules/blueprint/nodeRunner.js`：更新 `onTurnPersisted` / 外部任务 / 停止 / 恢复状态流转；支持 `SubmitCompletion` 工具命令与回退协议；`answerInboxItem` 处理 `completion_review` 审批与打回；节点 `done` 时向 N0 总控投递结项回执。
3. `modules/blueprint/promptInjector.js`：在上下文注入中展示上游已完成节点的 `completionSummary` 与 `SubmitCompletion` 使用说明。
4. `modules/blueprint/index.js` & `modules/blueprint/preloadApi.js`：暴露节点「标记完成 / 重开」IPC 通道。
5. `modules/blueprint/renderer/window.js`、`window.html`、`blueprint.css`：5 态标签与配色、顶栏统计对齐、节点抽屉「标记完成 / 重开」按钮、收件箱 `completion_review` 展示。
6. `tests/blueprint-*.test.mjs`：同步既有断言并补充 5 态流转、旧状态迁移、交卷审批闭环单测。
