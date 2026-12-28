# Orchestrator 模式实现文档

> 本文档总结 `langcli` 引入类似 Google Antigravity CLI 的 **Orchestrator**（Planner / Executor 单循环动态交接）功能的实现方案、多轮 Review 修复沉淀、测试验证结果以及后续可优化项。
>
> 2026-12-28 更新 · 适用版本 `0.1.70 (langcli)`

---

## 1. 概述与设计决策

### 1.1 目标交互
在 `/model`（及 `Meta+P`、`/config` → `Model`）中选择 `Orchestrator` 后，可在列表下方内联配置 Planner 与 Executor 的模型及各自独立的 Effort 滑块：

```text
  Claude Opus 5.5
> Orchestrator      (current)
  other models

▸ Planner   ◂ [Claude Opus 5.5] ▸    1 of 3    Effort    ●━━━━━━━●━━━━━━━●━━━━━━━●━━━━━━━◉    xhigh
  Executor     DeepSeek V4.1 flash     1 of 3    Effort    ●━━━━━━━●━━━━━━━◉                    high

Keyboard: ↑/↓ Navigate  ←/→ Planner  tab Next Field  enter Select  esc Go Back
```

### 1.2 已确认的设计决策

| 决策项 | 结论 |
|---|---|
| Effort 档位策略 | 按目标模型实际支持的档位动态渲染滑块（不强制固定 4 档） |
| 默认配对 | Planner：`Claude Opus 5.5` (`claude-opus-5-5`, `xhigh`) · Executor：`DeepSeek V4.1 flash` (`deepseek-flash`, `high`，最高可选 `max`) |
| 执行架构 | **方案 A**：`queryLoop()` 单循环共享上下文，同 turn 内动态切换 Planner / Executor 模型、Effort、工具池与阶段 prompt |
| 交接粒度 | 默认由 Planner 自动交给 Executor。用户显式开启原生 Plan Mode 时，优先遵守原生计划审批流程 |
| 升级守卫阈值 | `ORCHESTRATOR_MAX_HANDOFFS = 4`、`ORCHESTRATOR_MAX_CONSECUTIVE_TOOL_ERRORS = 3`（升级门控 `handoffCount < maxHandoffs - 1`，避免陷入只读 Planner，默认序列最多 `Plan(0) → Exec(1) → Plan(2) → Exec(3)`） |

### 1.3 支持的 6 个模型与 Effort 矩阵

| 角色 | 展示名 | Canonical ID | 协议 | 支持的 Effort 档位 |
|---|---|---|---|---|
| Planner 1 | Claude Opus 5.5 | `claude-opus-5-5` | `anthropic` (`firstParty`) | `low`, `medium`, `high`, `xhigh`, `max` |
| Planner 2 | GPT 6.3 Astra | `gpt-6.3-astra` | `openai` | `low`, `medium`, `high`, `xhigh`, `max` |
| Planner 3 | Kimi K3.1 Pro | `kimi-k3.1-pro` | `openai` | `low`, `high`, `max`（不支持 `medium`/`xhigh`） |
| Executor 1 | DeepSeek V4.1 flash | `deepseek-flash` | `openai` | `low`, `high`, `max`（不支持 `medium`/`xhigh`） |
| Executor 2 | GLM 5.3 flash | `glm-5.3-flash` | `openai` | `low`, `medium`, `high`, `xhigh`, `max` |
| Executor 3 | GLM 5.3 | `glm-5.3` | `openai` | `low`, `medium`, `high`, `xhigh`, `max` |

> 注：未复用仓库原有的服务端 `Advisor`（1P Anthropic `advisor_20260301` beta，OpenAI 路径提前 return）或 `Coordinator Mode`（`feature('COORDINATOR_MODE')` 恒为 `false`、多子代理委派且屏蔽子 worker 模型覆盖），但吸收了二者的优秀设计思路（`ADVISOR_TOOL_INSTRUCTIONS` 提示词规范、`workerToolsContext` 可用工具清单注入、`AdvisorMessage` 风格的紧凑交接提示）。

---

## 2. 核心架构与实现清单

### 2.1 Effort 统一能力矩阵与配置模型
- **`src/utils/effort.ts`**：
  - 为 `kimi-k3.1-pro` 显式开启 `modelSupportsEffort()`；为 `orchestrator` 哨兵显式返回 `false`（即便设置了 `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1`）。
  - 新增 `modelSupportsMediumEffort()`（排除 `kimi-k3.1-pro` 与 `deepseek-flash`）、`getSupportedEffortLevels()`（全仓唯一档位来源）、`clampEffortToSupported()`。
  - 在 `resolveAppliedEffort()` 中统一将不支持的 `medium` 降级为 `high`。
- **`src/cli/print.ts`** / **`src/components/EffortIndicator.ts`** / **`src/commands/effort/effort.tsx`**：
  - `list_models` 改用 `getSupportedEffortLevels()` 过滤；`EffortIndicator` 补齐 `case 'xhigh'`。
  - `/effort`（无参及带参）在 Orchestrator 模式下统一提示前往 `/model` 配置，不再静默写入无效的全局 `effortLevel`。
- **`src/utils/orchestrator.ts`**（新增）：
  - 集中维护 `ORCHESTRATOR_MODEL_ID`、`ORCHESTRATOR_PLANNER_MODELS`、`ORCHESTRATOR_EXECUTOR_MODELS`、`DEFAULT_ORCHESTRATOR_CONFIG`、`ORCHESTRATOR_MAX_HANDOFFS`、`ORCHESTRATOR_MAX_CONSECUTIVE_TOOL_ERRORS`。
  - 工具函数：`isOrchestratorModel()`、`normalizeOrchestratorConfig()`、`getOrchestratorRoleConfig()`、`resolveConcreteModelForOrchestrator()`、`getOrchestratorEffectiveContextWindow()`、`orchestratorConfigEquals()`。
- **配置 Schema 与持久化**：
  - `src/utils/settings/types.ts`：新增可选 `orchestrator` 字段，且 `planner` / `executor` 及内部 `model` / `effort` 均为 `.optional()`，支持手改单边配置后由 `normalizeOrchestratorConfig()` 补齐默认。
  - `src/state/AppStateStore.ts` & `src/main.tsx`：新增必填 `orchestratorConfig` 与运行态 `orchestratorPhase?: OrchestratorPhase` 并在两处初始化路径保持一致。
  - `src/utils/settings/applySettingsChange.ts`：外部重载或删除 `settings.json` 中的 `orchestrator` 键时同步更新/重置内存状态。
  - **模型白名单**由 `src/utils/model/modelAllowlist.ts` 统一校验。主循环在预取、压缩和发送请求前检查当前模型及 OpenAI 覆盖目标。选择 `orchestrator` 时校验完整配对，即使只限制了 Executor，也会在第一条 Planner 请求前报错。普通会话通过内联或独立运行的 Skill、子代理和备用模型选用该模式时也要通过校验。配置重载后若配对不可用，请在 `/model` 选择允许的配对，或修正设置后重试。
  - `/model`、`Meta+P` 和 `/config` 共用 `src/utils/model/modelSelection.ts` 的 `saveModelSelection()`。确认时用最新设置合并用户编辑的字段，校验白名单与上下文窗口。未编辑的继承值、默认值和自动调整的 Effort 不写盘。
  - 已有字段写回其生效来源（用户、项目或本地设置），新增字段默认写到用户层。修改受 `--settings` 或托管策略控制的字段时，整次保存被拒绝。若多层写入中途失败，尝试恢复已写字段并报告错误。成功后重新读取合并结果更新会话。
  - 从 Orchestrator 切回单模型时，`model` 仍写回原配置层。`/model default` 通常删除该层的 `model`。若删除后会启用低优先级配置中的其他模型，则在当前层显式保存 `langrouter/auto`，使重启后的选择与当前会话一致，并保留其他项目的偏好。
  - `settings.json` 示例：
    ```json
    {
      "model": "orchestrator",
      "orchestrator": {
        "planner": { "model": "claude-opus-5-5", "effort": "xhigh" },
        "executor": { "model": "deepseek-flash", "effort": "high" }
      }
    }
    ```

### 2.2 跨协议历史与请求兼容层
- `src/query/toolUseIds.ts` 从已有对话收集工具 ID。新响应复用 ID 时，为每次调用分配唯一 ID，并让流式事件、工具调用和结果使用同一个 ID。原有的历史重放去重和 Anthropic 字符清洗仍然生效。
- **Anthropic 侧（`src/utils/messages.ts`、`src/services/api/claude.ts`）**：
  - `stripUnsignedThinkingBlocks()`：发往 Anthropic SDK 前仅剔除无签名/纯空白签名的 OpenAI `thinking` 块（保留 Claude 合法签名块），同时清除残留纯空白文本块，为空时回退非空占位 `'(continued)'`。
  - `hasTrailingUnthoughtToolUse()`：若末尾 `tool_use`/`tool_result` 轮次（即使 `normalizeMessagesForAPI` 将 `orchestratorTransitionNote` 合并进了同一 `user` 消息）缺少起始 `thinking`/`redacted_thinking` 块，则该次请求临时禁用 `thinking`，规避 Anthropic HTTP 400。
  - `sanitizeToolIdsForAnthropic()`：将 OpenAI/代理产出的非法 `tool_use.id` / `tool_result.tool_use_id`（如 `functions.Read:0`、`call:0`）确定性、无碰撞地清洗为符合 `^[a-zA-Z0-9_-]+$` 的 ID。
  - `RequestOutputConfig` 描述请求支持的 `xhigh` 与 `task_budget`，仅在 SDK 边界适配类型。`Options.skipEffortEnvOverride` 让角色 Effort 独立于 `CLAUDE_CODE_EFFORT_LEVEL`。
- **共享工具准备**。`src/services/api/prepareTools.ts` 统一计算 ToolSearch 开关、可见工具和请求 schema。完整工具池用于发现延迟工具，两种协议共用本轮选出的列表。未达到自动阈值，或既无延迟工具又无待连接的 MCP 服务时，隐藏 ToolSearch。
- **OpenAI 侧（`packages/@ant/model-provider/src/shared/openaiConvertMessages.ts`、`src/services/api/openai/index.ts`、`src/services/api/openai/requestBody.ts`）**：
  - 新增 `includeReasoningContent` 与 `padEmptyReasoningContent` 开关；对 `gpt-*` 严格端点同时传 `false`（彻底省略 `reasoning_content`），对 DeepSeek/Kimi/GLM 保留兼容行为。
  - 对 `gpt-*` 与 `kimi-k3.1-pro` 省略 DeepSeek 风格的 `thinking` / `chat_template_kwargs` 字段（保留顶层 `reasoning_effort`）。
  - `openai/index.ts` 按解析 `OPENAI_MODEL` 后的实际请求模型判断 Effort 能力并调整档位。禁用思考或目标不支持 Effort 时省略 `reasoning_effort`。发送该参数时省略 `temperature`。角色独立设置仍优先于 `CLAUDE_CODE_EFFORT_LEVEL`，凭据查找和配置编辑沿用原模型。
- **Provider 判断修复（`src/utils/thinking.ts`、`src/utils/betas.ts`）**：
  - 修复 `modelSupportsThinking()`、`modelSupportsStructuredOutputs()`、`shouldIncludeFirstPartyOnlyBetas()`、`shouldUseGlobalCacheScope()`、`getAllModelBetas()` 透传 `model` 参数，并补上 `canonical.includes('opus-5')`，避免全局 `modelType: 'openai'` / `CLAUDE_CODE_USE_OPENAI=1` 时误关 Claude Opus 5.5 的思考与 1P beta。

### 2.3 `queryLoop()` 单循环动态交接状态机
- **`src/utils/orchestratorTools.ts`**（新增）：
  - 定义两个仅在 Orchestrator 会话注入、免审批（`checkPermissions → allow`、`isConcurrencySafe → false`）的内置工具：`handoff_to_executor`（Planner 专用）和 `escalate_to_planner`（Executor 专用），并提供 `findOrchestratorBuiltInTool()` 供 UI 渲染兜底查找。
  - 默认 Planner 禁用 `Agent`（含旧别名 `Task`）、`SendMessage`、计划模式切换和编辑工具。工具池排除没有只读判定的工具，MCP 工具需要明确声明只读，且不能声明为破坏性操作。
  - `src/services/tools/toolExecution.ts` 在输入解析后和权限处理后检查工具与参数。Planner 可以运行通过只读检查的 Bash 命令。所有调用仍遵守用户权限。
  - 显式启用原生 Plan Mode 时，Planner 保留 `ExitPlanMode`，只能用 `Write` 和 `Edit` 修改当前计划文件，隐藏 `handoff_to_executor`。仅在审批成功并退出计划模式后进入 Executor。批准时如选择清空上下文，新查询从本次批准的计划开始执行，恢复旧历史不会重放审批。
  - 模型调用 `EnterPlanMode` 和 `escalate_to_planner` 共用交接次数限制。回到 Planner 前必须为交回 Executor 留出一次切换机会。额度不足时，两种入口都会从工具列表和 Planner 看到的执行工具摘要中移除。执行端也会拦截越限调用。用户仍可手动开启计划模式并审批。
  - Executor 成功升级或进入计划模式后，跳过同批中尚未开始的工具调用，逐个返回带原调用 ID 的错误结果并说明原因。流式和非流式执行均遵循这一顺序。升级被拒绝或参数无效时，后续调用继续按原权限处理。
  - `formatExecutorToolsSummary()` 按下一次交接后的可用工具生成 `## Executor Tools Available`，包含动态 MCP 工具。
  - `buildOrchestratorSystemPromptAddendum()` 强化阶段指引：区分勘探与实质性改动、重规划回应冲突证据、改动先落盘、不盲信狭窄自测、发现一手证据与计划冲突时显式调用 `escalate_to_planner`。
  - `evaluateOrchestratorTransition()` 按工具调用 ID 查找成功结果。工具在首次解析和 Hook、权限处理后均检查 `plan` 和 `reason`，拒绝纯空白并保留有效正文的缩进。被拒绝或无效的控制调用不消耗交接次数，也不计入执行失败。普通执行工具重复调用或连续 3 批全部失败仍可触发自动升级。
  - 原始 `tool_use` 保留模型提交的内容。若 Hook 或审批修改了计划，配对的 `tool_result` 会明确标出最终生效的正文。主动升级、自动重规划和切换备用模型时，系统提示也携带最后生效的计划，以便历史压缩后仍可核对范围。
- **`src/query.ts`**：
  - 每轮根据 `orchestratorPhase` 动态切换 `currentModel`、`effectiveEffortValue`、`effectiveTools`、`effectiveSystemPrompt`（每轮顶部复位基础工具池，结束后仅在 `orchestratorActive` 时还原，保留 `refreshTools()` 新连 MCP 工具）。
  - 通过 `getBaseToolUseContext(ctx, concreteModel?)` 将未污染的 `orchestratorBaseTools`（与具体 `currentModel`）传给 `handleStopHooks`、`tryReactiveCompact` 和 `maybeGenerateTaskSummary`。
  - 解析角色、别名、协议和 `OPENAI_MODEL` 覆盖后，如果备用模型与初始 Planner 指向同一请求目标，首条主请求前报错。若 Executor 本身已是备用模型，仅执行常规有限重试。
  - 捕获 `FallbackTriggeredError` 时重新校验目标白名单。一次查询最多切换一次备用模型，退出双角色流程并重建身份、工具池和提示词，后续工具批次沿用备用模型。
  - 阶段切换时调用 `toolRepetitionTracker.reset()`，已有交接说明时抑制重复警告。硬阻塞检查按双模型较小的窗口计算。
  - `finally` 中安全清理 `orchestratorPhase`（带 `!agentId` 守卫）。

### 2.4 全链路 `'orchestrator'` 哨兵解析与 UI
- **模型身份**。`src/constants/prompts.ts` 的共享环境信息不缓存模型身份。`src/utils/model/modelIdentity.ts` 按实际请求模型生成身份和知识截止日期。`query.ts` 在每轮选择角色后注入，切换配对或回退时同步更新。非交互命令和内联 Skill 改变模型时，仅替换自动生成的身份段，保留自定义提示词。
- **上下文窗口**。`src/utils/context.ts` 按候选配对中较小的实际窗口计算门限。当前用量达到该窗口的 90% 时，三个选择入口都会拦截保存并提示先运行 `/compact`。`src/hooks/useSyncContextTokens.ts` 在会话空闲时从最近一次压缩边界后的消息同步用量，覆盖恢复、回退、压缩与清空。
- **共享历史与子代理**。`FileReadTool` 对共享历史中的文件读取保留安全提醒，Planner 读过的内容也能供 Executor 安全使用。`forkedAgent.ts`、`runAgent.ts` 和 `query.ts` 在子代理继承、指定或刷新工具池时移除两个交接工具，包括 `context: fork` 的 Skill。
- **Skill 的模型与 Effort**。在 Orchestrator 主会话中，手动输入的 Skill 命令和模型调用的内联 Skill 均沿用当前角色的模型与 Effort。Skill 的正文和工具权限仍然生效。`context: fork` 使用独立的子代理上下文。普通会话执行工具时临时选用 `orchestrator` 或回退到该模式，仅解析为一个具体角色模型，不启用交接工具。
- **协议路由**。先识别 `[1m]`、`[2m]` 后缀并解析 `deepseek`、`moonshot`、`minimax` 等别名，再单独判断上下文窗口是否可用。`CLAUDE_CODE_DISABLE_1M_CONTEXT=1` 不改变协议、认证或请求模型 ID。`orchestrator` 是模式名，不能附加窗口后缀，也不能作为提供方的模型覆盖目标。压缩、旁路请求和 token 估算使用具体角色模型。
- **TUI 组件**：
  - `src/components/EffortSlider.tsx`（新增）：离散 Unicode 滑块（`●━━━━━━━◉`）。
  - `src/components/ModelPicker.tsx`：内联双行配置面板、`FocusZone` 焦点状态机、`useKeybindings` `isActive` 门控与 `undefined | false` 返回避免吞掉 `←/→`、`availableModels` 白名单过滤与不可用时禁止选死、大小写去重、80 列紧凑布局（`columns < 104`）、`onInlinePanelActiveChange` 通知父级隐藏重复底部提示。
  - `src/components/PromptInput/PromptInput.tsx`：在顶层 `useInput` 弹窗守卫加入 `showModelPicker`，避免 `Meta+P` 双按 `Esc` 误触发 Rewind/消息选择器。
  - 单模型的 Effort 显示和左右键操作共用 `getFocusedEffort()`。例如 DeepSeek Flash 读取到旧值 `medium` 时显示 `high`，按左键选中 `low`，按右键选中 `max`。连续按键逐次切换。直接确认或在选择器里按 `Esc` 取消都会保留原设置。
  - 在 `/config` 的模型选择器中按 `Enter` 只更新草稿，涵盖单模型、双角色配对和显式调整的 Effort。重新打开选择器和切换标签页都会保留草稿。返回配置列表后，按 `Enter` 校验并保存，按 `Esc` 丢弃。校验失败时保留草稿和原会话模型。`TeammateModel` 传 `allowOrchestrator={false}`。
  - `src/components/Spinner.tsx` 通过 `spinnerSuffix` 持续展示 `Planning · <Model>` / `Executing · <Model>`。阶段标签、切换通知和提示词身份都使用实际请求模型。`LogoV2.tsx` 和 `CondensedLogo.tsx` 隐藏全局 `effortSuffix`。
  - `src/components/messages/SystemTextMessage.tsx`：`OrchestratorTransitionNotice` 免 `verbose` 可见、支持跨行与括号模型名、单外层 `<Text wrap="wrap">` 行内换行、接入 `backgroundColor={bg}` 与 `width="100%"`。
  - `src/components/messages/{AssistantToolUseMessage.tsx,GroupedToolUseContent.tsx,UserToolResultMessage/utils.tsx}`：接入 `findOrchestratorBuiltInTool()` 兜底渲染。

### 2.5 顺带清理的既有问题
- `src/utils/model/model.ts`：补齐 `parseUserSpecifiedModel()` 中 `deepseek` (`deepseek-flash`)、`moonshot` (`kimi-k3.1-pro`)、`minimax` (`minimax-m3`) 别名 `switch` 分支（含 `[1m]` 后缀），并将 `deepseek-flash` 展示名统一为 `'DeepSeek V4.1 flash'`。
- `src/utils/model/modelAllowlist.ts` 在检查提供方覆盖前解析别名。白名单中单独的 `moonshot` 允许其对应的 `kimi-k3.1-pro`，指定更具体的 Kimi 型号时仍以具体限制为准。白名单仅包含 `deepseek[1m]` 时，允许 `deepseek-flash[1m]`，不会同时放开无后缀的型号或其他版本。
- `src/utils/model/modelStrings.ts`：修复 `getBuiltinModelStrings()` 残留的 `ALL_MODEL_CONFIGS[key][provider]` 运行时 bug（此前返回 `undefined`）。
- `src/services/api/openai/client.ts`：`OPENCODE_SESSION_MODELS` 中 `"MiniMax-M3"` 改为小写 `"minimax-m3"`。

---

## 3. 新增源码与测试文件

| 用途 | 文件 |
|---|---|
| 角色配置与状态转移 | `src/utils/orchestrator.ts`、`src/utils/orchestratorTools.ts` |
| 交互与配置写入 | `src/components/EffortSlider.tsx`、`src/hooks/useSyncContextTokens.ts`、`src/utils/model/modelSelection.ts` |
| 请求准备 | `src/query/toolUseIds.ts`、`src/utils/model/modelIdentity.ts`、`src/services/api/prepareTools.ts` |
| 角色与配置单元测试 | `src/utils/__tests__/orchestrator.test.ts`、`src/utils/__tests__/orchestratorTools.test.ts`、`src/utils/model/__tests__/modelSelection.test.ts` |
| 模型与协议单元测试 | `src/utils/model/__tests__/modelStrings.test.ts`、`src/services/api/__tests__/prepareTools.test.ts`、`src/services/api/openai/__tests__/orchestratorCompat.test.ts` |
| 查询循环与界面集成测试 | `tests/integration/orchestrator.test.ts`、`tests/integration/orchestratorConfig.test.tsx` |

---

## 4. 三轮代码 Review 沉淀的关键修复

| 轮次 | 级别 | 问题摘要 | 修复位置 |
|---|---|---|---|
| 第 1 轮 | Critical | `src/main.tsx` 手写 `initialState: AppState` 漏填 `orchestratorConfig` 导致首次 `setAppState` 必现崩溃 | `src/main.tsx`、`Spinner.tsx` |
| 第 1 轮 | High | `compact.ts` / `microCompact.ts` / `agent.ts` 泄漏字面量 `'orchestrator'`；`queryLoop` 覆盖 `refreshTools()` 更新 | `compact.ts`、`microCompact.ts`、`runAgent.ts`、`agent.ts`、`query.ts` |
| 第 1 轮 | Medium | `ModelPicker` 校验前提前持久化；`FallbackTriggeredError` 被下一轮覆盖；`MAX_HANDOFFS` 实际允许 5 次；`temperature` 与 `reasoning_effort` 冲突 | `ModelPicker.tsx`、`context.ts`、`query.ts`、`orchestratorTools.ts`、`requestBody.ts` |
| 第 2 轮 | Critical | `ModelPicker` `useKeybindings` 吞掉 `←/→`；`runForkedAgent` 与 `sideQuery`/`countTokens` 泄漏 `'orchestrator'`；回切 Claude 时缺 `thinking` 块与产生空文本块 400 | `ModelPicker.tsx`、`forkedAgent.ts`、`claude.ts`、`sideQuery.ts`、`tokenEstimation.ts`、`messages.ts` |
| 第 2 轮 | High | UI 缺交接工具查找；`CLAUDE_CODE_EFFORT_LEVEL` 在 API 层仍覆盖分角色 Effort；`REPL.tsx` 系统提示泄漏 `'orchestrator'`；`gpt-6.3-astra` 仍收到 `reasoning_content`；绕过 `availableModels` 白名单 | `orchestratorTools.ts`、message UI、`claude.ts`、`openai/index.ts`、`prompts.ts`、`openaiConvertMessages.ts`、`ModelPicker.tsx` |
| 第 3 轮 | Critical | `claude.ts` 向 `queryModelOpenAI` 传了已预过滤的 `filteredTools`，导致 OpenAI 侧无法发现 deferred/MCP 工具 | `src/services/api/claude.ts` |
| 第 3 轮 | High | `onChangeAppState` 无条件写盘破坏 `/config` `Esc` 回滚并泄漏项目配置；`PromptInput` 漏掉 `showModelPicker` 守卫；`!canShowOrchestrator` 时按 `Enter` 卡死；`handleStopHooks` 拿到 `effectiveTools`；OpenAI `tool_call.id` 未清洗；`modelSupportsThinking` 无参调 `getAPIProvider()` 漏 `opus-5`；未禁用 `EnterPlanMode` | `onChangeAppState.ts`、`PromptInput.tsx`、`ModelPicker.tsx`、`query.ts`、`messages.ts`、`thinking.ts`、`betas.ts`、`orchestratorTools.ts` |
| 第 3 轮 | Medium | `Spinner` 阶段标识仅思考期可见；`/effort <level>` 仍写盘；`FallbackTriggeredError` 边界 bug；`.find()` 漏判第 2 次交接/升级；子代理系统提示身份错位；`hasTrailingUnthoughtToolUse` 合并消息误判；硬阻塞窗口用错模型 | `Spinner.tsx`、`effort.tsx`、`query.ts`、`orchestratorTools.ts`、`AgentTool.tsx`、`resumeAgent.ts`、`messages.ts` |

---

## 5. 测试与验证结果

### 5.1 自动化测试（已通过）
在项目根目录执行以下命令。
```bash
bun test src/utils/__tests__/effort.test.ts \
  src/utils/__tests__/orchestrator.test.ts \
  src/utils/__tests__/orchestratorTools.test.ts \
  src/services/api/openai/__tests__/orchestratorCompat.test.ts \
  src/utils/model/__tests__/modelStrings.test.ts \
  src/services/api/openai/__tests__/joyshipErrorHandling.test.ts \
  tests/integration/orchestrator.test.ts \
  tests/integration/orchestratorConfig.test.tsx \
  src/services/api/__tests__/prepareTools.test.ts \
  src/utils/model/__tests__/modelSelection.test.ts

bun test ./src/services/api/openai/__tests__/queryModelOpenAI.isolated.ts
```
- **第一组 204 项通过，独立 OpenAI 测试 17 项通过，均无失败**。第二条命令单独运行，隔离模块模拟对其他用例的影响。
  - `orchestrator.test.ts` 通过 `deps.callModel` 提供模拟响应，验证非交互调用、白名单重载、备用模型、权限改写、原生计划审批、共享文件提醒、阶段身份和子代理工具隔离，并检查流式回退、历史重放与升级后的跨协议请求。
  - `orchestratorConfig.test.tsx` 向 Ink 发送按键，验证重新打开选择器和切换标签页都保留草稿，外层取消不写盘，保存前重新检查白名单和上下文用量，并覆盖压缩与清空后的再次保存。单模型用例覆盖旧值 `medium` 和 `xhigh`、首次按键、连续按键、直接确认和取消。
  - 复审新增 30 个用例，覆盖从普通会话切换模型、带后缀别名的白名单校验、重试期间重载配置、同一批或下一批工具调用中的 Skill 和文件读取、从双角色切回单模型后取消、按原来源保存及状态同步。
  - 后续新增 18 个专项用例和 2 个独立 OpenAI 用例，覆盖 Hook 改写后的重规划与回退、历史压缩、原生计划模式额度、同批工具的执行顺序和结果配对、纯空白参数、覆盖模型的 Effort 与名称、带后缀别名及白名单收窄。
- 单元测试覆盖以下行为。
  - 6 个模型的 `getSupportedEffortLevels()`、`clampEffortToSupported()`、`kimi-k3.1-pro` 与 `deepseek-flash` 无 `medium`/`xhigh`、`orchestrator` 返回 `false`、`CLAUDE_CODE_USE_OPENAI=1` 下 `modelSupportsThinking('claude-opus-5-5') === true`。
  - `normalizeOrchestratorConfig()`、`SettingsSchema` 部分配置解析、`resolveConcreteModelForOrchestrator()`、`getOrchestratorEffectiveContextWindow()`。
  - `buildOrchestratorTools()` 的默认只读限制与原生计划文件例外，阶段提示词、交接失败后重试、连续 3 批失败、重复检测及升级次数上限。
  - `stripUnsignedThinkingBlocks()`（含纯空白残留清洗）、`hasTrailingUnthoughtToolUse()`（含合并 `[tool_result, text]` 场景）、`sanitizeToolIdsForAnthropic()`（含碰撞与引用保持）、`includeReasoningContent` / `padEmptyReasoningContent`、`buildOpenAIRequestBody()`（含 `temperature` 与 `reasoning_effort` 互斥）。
  - 配置按字段写回来源、只读来源拦截、多层写入失败回滚、九种配对的切换阈值，以及 `[1m]` 别名的协议和请求模型 ID。
  - ToolSearch 在无延迟工具、存在连接中的 MCP 服务、未达自动阈值时的可见性，以及已发现工具的发送范围。

### 5.2 构建与本地端到端验证
- `bun run build` 成功，`node dist/cli.js --version` 输出 `0.1.70 (langcli)`。
- 使用本地模拟的 Anthropic 和 OpenAI 流式接口运行构建后的 CLI，覆盖全部 9 种配对。交接、升级、再次交接均复用 `call:0`，最后一次请求保留原计划、升级原因、已尝试的操作及修订计划。
- 使用本地 MCP 服务验证工具搜索开启和关闭时的只读限制。以模拟的 529 响应验证同模型回退在发请求前被拒绝，切换到不同模型后下一批工具调用继续使用该模型。
- 使用 80 列伪终端验证 `/model`、`Meta+P` 和 `/config` 的配置来源、取消与重载，检查后续请求中的实际模型和身份。模拟 190,000 token 的历史，验证切换被拦截，执行 `/compact` 或 `/clear` 后可切换。
- 复审时在本地模拟服务重放内联 Skill、独立 Skill、子代理和 529 备用模型四条路径，受限的 Planner 收到 0 次请求。另在 37 个伪终端场景中检查配置文件、当前会话和重启后的结果，包含下述 18 个单模型场景。
- 在 18 个单模型伪终端场景中核对初始档位、写盘结果和模拟接口收到的 `reasoning_effort`，覆盖 `/model`、`Meta+P` 和 `/config` 三个入口。
- 在 18 个非交互 CLI 场景中验证 `deepseek[1m]`、`moonshot[1m]` 和 `minimax[1m]` 与各自完整 ID 的双向匹配，并确认白名单能拦截未获准的版本和 `OPENAI_MODEL` 覆盖目标。
- 在原生 Plan Mode 中写入并编辑计划文件，分别选择保留上下文和清空上下文后批准，确认 Executor 收到最后一版计划。另检查非交互调用无法绕过审批。
- 使用本地接口重放 31 个复审场景和 20 个补充场景。Claude 和 GPT 担任 Planner 时，Executor 成功升级或进入原生计划模式都会跳过同批后续 Bash 写入。Hook 将升级原因改成空白时，升级失败，后续已获允许的写入仍可执行。
- 在伪终端中分别将 `OPENAI_MODEL` 指向 DeepSeek Flash 和 Kimi K3.1 Pro。Planner 和 Executor 的阶段标签与请求身份均显示实际模型，配置的 `xhigh` 和 `medium` 在请求中均调整为 `high`。禁用 1M 后，直接输入带后缀的三个内置别名仍走 Chat Completions，输入 `orchestrator[1m]` 时保留原选择。

### 5.3 全仓对照结果
在隔离的工作副本中使用 Bun 1.3.11。最后一列以复审 P1 修复后的 `9bd59db` 为对照。

| 检查方式 | P2 修复前 | P2 修复后 | P3 修复后 | 复审 P1 修复后 | 复审 P2、P3 修复后 |
|---|---|---|---|---|---|
| 全仓 `bun test` | 2,571 通过，41 失败 | 2,616 通过，39 失败 | 2,622 通过，39 失败 | 2,652 通过，39 失败 | 2,670 通过，39 失败 |
| 每个测试文件单独启动 Bun | 2,574 通过，38 失败 | 2,617 通过，38 失败 | 2,623 通过，38 失败 | 2,653 通过，38 失败 | 2,671 通过，38 失败 |
| `tsc --noEmit`，额外纳入两个集成测试文件 | 581 条诊断 | 570 条诊断 | 570 条诊断 | 570 条诊断 | 570 条诊断 |

- 复审 P2、P3 修复前后，全仓和按文件独立运行的失败用例名单均未变化。TypeScript 诊断按文件、错误码和内容比对无新增。对 21 个改动的源码和测试文件运行 `biome lint`，0 个错误，4 条警告和 10 条提示均已存在。
- P3 新增 6 个单模型按键用例。修复前，5 个涉及方向键的用例失败，直接确认的对照用例通过。修复后 6 个用例全部通过。
- 两种测试方式均未新增失败用例。移除 AgentTool 测试中影响其他模块的全局模拟后，两项 Joyship 测试在全仓运行时恢复通过。
- 按文件和 TypeScript 诊断编号对照，最初评审发现的 21 条新增类型错误已全部消除。当前诊断比 `ab584f4` 的 573 条少 3 条，仓库仍有既有类型错误。
- P2 阶段对 42 个文件运行 `biome lint`，0 个错误，22 条警告和 17 条提示均已存在。P3 改动的选择器和集成测试文件均通过 `biome lint`。

### 5.4 仍需人工或真实上游验证的场景
- 在实际终端检查焦点切换、连续按 `Esc` 与 Rewind 的交互、不同列宽和主题下的排版。
- 真实上游 API 跨协议端到端冒烟：
  - `Claude Opus 5.5 ↔ DeepSeek V4.1 flash`（含 MCP 工具发现、`escalate_explicit` / `escalate_auto`、Turn 2 续聊）
  - `GPT 6.3 Astra ↔ GLM 5.3 flash`
  - `Kimi K3.1 Pro ↔ GLM 5.3`（重点观察 `tool_call.id` 清洗与 `reasoning_content` 兼容）

---

## 6. 未来可优化的工作

1. **扩展跨轮集成测试**。当前已分别验证自动升级、受限备用模型和恢复历史。后续可在同一会话中串联自动升级、成功切换备用模型和下一轮对话。
2. **补齐剩余次要 `'orchestrator'` 哨兵路径**：
   - 如需允许内联 Skill 覆盖角色的 `model` 或 `effort`，需同步校验实际目标，并保证主请求、文件读取提醒和子代理继承使用一致的模型信息。
   - `src/utils/permissions/permissionSetup.ts`、`src/utils/permissions/yoloClassifier.ts`、`src/commands/advisor.ts`：将字面量 `'orchestrator'` 解析为具体角色模型。
   - `src/utils/analyzeContext.ts`（`/context` 统计）：计入 Orchestrator 阶段 prompt addendum 与合成交接工具 token。
3. **完善 `modelCost.ts` 定价表**：目前仅配置 5 个条目，其余模型回退 `$3/$15` 默认档；补齐 6 个目标模型的真实单价后，Orchestrator 分角色成本统计（`cost-tracker.ts` 已按真实模型分桶）才能准确反映节省比例。
4. **增强对话流可观测性**：
   - `src/components/MessageModel.tsx` 目前仅在 `transcript` 模式下展示每条回复的模型名，可考虑在 Orchestrator 模式下于主界面直接显示回复来源模型与阶段，方便对比 Planner 与 Executor 输出。
   - 在 `/cost` 中汇总展示 Planner vs Executor 的 token 与费用占比及交接次数。
5. **跨协议 Prompt Cache 与切换策略优化**：
   - 每次从 OpenAI 切回 Anthropic Claude 会导致 KV/Prompt Cache 失效；可统计实际缓存命中率，按任务类型调整升级阈值或支持“任务结束前可选 Planner Review”开关。
6. **可选的“并行 Executor”模式（参考 Coordinator Mode）**：
   - 若未来需要同时修改多个独立模块，可在现有方案 A 之外引入并行子 Executor 扇出模式（复用 `Agent` / `SendMessage` / `TaskStop` 编排模型），按需开启。
7. **清理既有陈旧代码与测试**：
   - `src/utils/model/__tests__/model.test.ts` 中 13 条过期用例与 `openaiConvertMessages.test.ts` 中 2 条过期断言。
   - `src/services/api/openai/client.ts` 中 `OPENCODE_SESSION_MODELS` 的历史旧模型项（如 `kimi-k2.7-code`、`glm-5.2`）。
   - `src/utils/effort.ts` 与 `src/commands/effort/effort.tsx` 中残留的旧文案（如 `GLM 5.2`、`Opus 4.6~4.7`）。
   - `src/utils/orchestrator.ts` 可选支持用户在 `settings.json` 中扩展自定义 `custom:` 模型进 Planner / Executor 候选池。
