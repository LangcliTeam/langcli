import type { ToolUseBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { z } from 'zod/v4'
import { AGENT_TOOL_NAME } from '../tools/AgentTool/constants.js'
import { BASH_TOOL_NAME } from '../tools/BashTool/toolName.js'
import { ENTER_PLAN_MODE_TOOL_NAME } from '../tools/EnterPlanModeTool/constants.js'
import { EXIT_PLAN_MODE_TOOL_NAME } from '../tools/ExitPlanModeTool/constants.js'
import { FILE_EDIT_TOOL_NAME } from '../tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from '../tools/FileWriteTool/prompt.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../tools/NotebookEditTool/constants.js'
import { SEND_MESSAGE_TOOL_NAME } from '../tools/SendMessageTool/constants.js'
import { buildTool, hasReadOnlyCheck, type Tool, type Tools } from '../Tool.js'
import type { AttachmentMessage, UserMessage } from '../types/message.js'
import { lazySchema } from './lazySchema.js'
import { expandPath } from './path.js'
import {
  canEscalateOrchestrator,
  ORCHESTRATOR_MAX_CONSECUTIVE_TOOL_ERRORS,
  ORCHESTRATOR_MAX_HANDOFFS,
  type OrchestratorPhase,
} from './orchestrator.js'

export const ORCHESTRATOR_HANDOFF_TOOL_NAME = 'handoff_to_executor'
export const ORCHESTRATOR_ESCALATE_TOOL_NAME = 'escalate_to_planner'

export function findOrchestratorBuiltInTool(name: string): Tool | undefined {
  if (name === ORCHESTRATOR_HANDOFF_TOOL_NAME) return OrchestratorHandoffTool
  if (name === ORCHESTRATOR_ESCALATE_TOOL_NAME) return OrchestratorEscalateTool
  return undefined
}

/** Failed attempts to change phase are not execution failures. */
export function isOrchestratorControlTool(name: string): boolean {
  return (
    name === ENTER_PLAN_MODE_TOOL_NAME ||
    name === ORCHESTRATOR_HANDOFF_TOOL_NAME ||
    name === ORCHESTRATOR_ESCALATE_TOOL_NAME
  )
}

const PLANNER_DISALLOWED_TOOLS = new Set<string>([
  AGENT_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  FILE_EDIT_TOOL_NAME,
  FILE_WRITE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
])

export const PLANNER_READ_ONLY_MESSAGE =
  'The Orchestrator Planner may only use read-only tools. Use handoff_to_executor for changes.'

function isNativePlanTool(tool: Tool): boolean {
  return (
    !tool.isMcp &&
    (tool.name === EXIT_PLAN_MODE_TOOL_NAME ||
      tool.name === FILE_WRITE_TOOL_NAME ||
      tool.name === FILE_EDIT_TOOL_NAME)
  )
}

export function isPlannerToolCallAllowed(
  tool: Tool,
  input: Record<string, unknown>,
  planFilePath?: string,
): boolean {
  if (tool === OrchestratorHandoffTool) return !planFilePath
  try {
    // Native plan mode has two exceptions to the read-only phase. Neither
    // exempts the call from the tool's own validation or user permissions.
    if (planFilePath && isNativePlanTool(tool)) {
      if (tool.name === EXIT_PLAN_MODE_TOOL_NAME) return true
      return (
        typeof input.file_path === 'string' &&
        expandPath(input.file_path) === expandPath(planFilePath)
      )
    }
    if (PLANNER_DISALLOWED_TOOLS.has(tool.name)) return false
    // The shell may execute an approved sed edit instead of the visible command.
    if (tool.name === BASH_TOOL_NAME && '_simulatedSedEdit' in input)
      return false
    return tool.isReadOnly(input) === true && !tool.isDestructive?.(input)
  } catch {
    // A hook may have supplied input the tool cannot classify.
    return false
  }
}

const handoffInputSchema = lazySchema(() =>
  z.strictObject({
    plan: z
      .string()
      .regex(/\S/, 'The execution plan must contain non-whitespace text')
      .describe('Concrete step-by-step execution plan for the Executor model'),
    summary: z
      .string()
      .optional()
      .describe('Brief one-line summary of the work being handed off'),
  }),
)
type HandoffInputSchema = ReturnType<typeof handoffInputSchema>

const handoffOutputSchema = lazySchema(() =>
  handoffInputSchema().extend({
    handedOff: z.literal(true),
    planReplaced: z.boolean().optional(),
  }),
)
type HandoffOutput = z.infer<ReturnType<typeof handoffOutputSchema>>

export const OrchestratorHandoffTool: Tool<HandoffInputSchema, HandoffOutput> =
  buildTool({
    name: ORCHESTRATOR_HANDOFF_TOOL_NAME,
    maxResultSizeChars: 100_000,
    async description() {
      return 'Hand off a concrete implementation plan from the Planner model to the Executor model automatically.'
    },
    async prompt() {
      return 'Use handoff_to_executor once you have explored enough to write a clear, actionable plan for modifying files or running implementation steps. Pure Q&A or read-only lookups can be answered directly without handing off.'
    },
    get inputSchema(): HandoffInputSchema {
      return handoffInputSchema()
    },
    get outputSchema() {
      return handoffOutputSchema()
    },
    userFacingName() {
      return 'Orchestrator Handoff'
    },
    isReadOnly() {
      return true
    },
    isConcurrencySafe() {
      return false
    },
    checkPermissions(input) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input })
    },
    renderToolUseMessage(input) {
      return input.summary
        ? `Handing off: ${input.summary}`
        : 'Handing off to executor'
    },
    renderToolResultMessage() {
      return null
    },
    renderToolUseRejectedMessage() {
      return null
    },
    async call(input, context, _canUseTool, parent) {
      // Hooks and approval handlers can replace input after initial validation.
      const approved = handoffInputSchema().parse(input)
      // Preserve the model's original tool_use for auditing. Record a changed
      // plan in its paired result so later roles and fallbacks see it too.
      const unchanged =
        Array.isArray(parent.message.content) &&
        parent.message.content.some(
          block =>
            block.type === 'tool_use' &&
            block.id === context.toolUseId &&
            handoffInputSchema().safeParse(block.input).data?.plan ===
              approved.plan,
        )
      return {
        data: {
          handedOff: true as const,
          ...approved,
          ...(!unchanged && { planReplaced: true }),
        },
      }
    },
    mapToolResultToToolResultBlockParam(output, toolUseID) {
      const label = output.summary ? ` (${output.summary})` : ''
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: output.planReplaced
          ? `Plan handed off to Executor${label}. The approved plan below supersedes the original tool input:\n${output.plan}`
          : `Plan handed off to Executor${label}. Proceed with executing the plan step by step.`,
      }
    },
  })

const escalateInputSchema = lazySchema(() =>
  z.strictObject({
    reason: z
      .string()
      .regex(/\S/, 'The escalation reason must contain non-whitespace text')
      .describe('Why execution is blocked or needs replanning'),
    attempted: z
      .string()
      .optional()
      .describe('Summary of what has already been tried and observed'),
  }),
)
type EscalateInputSchema = ReturnType<typeof escalateInputSchema>

const escalateOutputSchema = lazySchema(() =>
  escalateInputSchema().extend({ escalated: z.literal(true) }),
)
type EscalateOutput = z.infer<ReturnType<typeof escalateOutputSchema>>

export const OrchestratorEscalateTool: Tool<
  EscalateInputSchema,
  EscalateOutput
> = buildTool({
  name: ORCHESTRATOR_ESCALATE_TOOL_NAME,
  maxResultSizeChars: 100_000,
  async description() {
    return 'Escalate control back to the Planner model when blocked, encountering repeated failures, or hitting an architectural ambiguity.'
  },
  async prompt() {
    return 'Use escalate_to_planner if the plan cannot be executed as written, tests/commands fail unexpectedly without an obvious fix, or a design decision is missing.'
  },
  get inputSchema(): EscalateInputSchema {
    return escalateInputSchema()
  },
  get outputSchema() {
    return escalateOutputSchema()
  },
  userFacingName() {
    return 'Orchestrator Escalate'
  },
  isReadOnly() {
    return true
  },
  isConcurrencySafe() {
    return false
  },
  checkPermissions(input) {
    return Promise.resolve({ behavior: 'allow', updatedInput: input })
  },
  renderToolUseMessage(input) {
    return `Escalating to planner: ${input.reason}`
  },
  renderToolResultMessage() {
    return null
  },
  renderToolUseRejectedMessage() {
    return null
  },
  async call(input) {
    const approved = escalateInputSchema().parse(input)
    return {
      data: { escalated: true as const, ...approved },
      contextModifier: ctx => ({
        ...ctx,
        options: { ...ctx.options, orchestratorEscalation: 'pending' },
      }),
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content:
        `Escalated back to Planner: ${output.reason}` +
        (output.attempted ? `\nAttempted: ${output.attempted}` : ''),
    }
  },
})

export function withoutOrchestratorTools(tools: Tools): Tools {
  if (!tools.some(tool => findOrchestratorBuiltInTool(tool.name))) return tools
  return tools.filter(tool => !findOrchestratorBuiltInTool(tool.name))
}

export function buildOrchestratorTools(
  baseTools: Tools,
  phase: OrchestratorPhase,
  handoffCount: number,
  nativePlanMode = false,
): Tools {
  const available = withoutOrchestratorTools(baseTools)
  if (phase === 'planning' || nativePlanMode) {
    // MCP annotations are independent of the input. Exclude non-read-only
    // tools from both the request and the pool searched by ToolSearch.
    const plannerTools = available.filter(t => {
      if (nativePlanMode && isNativePlanTool(t)) return true
      return (
        !PLANNER_DISALLOWED_TOOLS.has(t.name) &&
        hasReadOnlyCheck(t) &&
        (!t.isMcp || isPlannerToolCallAllowed(t, {}))
      )
    })
    return nativePlanMode
      ? plannerTools
      : [...plannerTools, OrchestratorHandoffTool]
  }
  if (canEscalateOrchestrator(handoffCount)) {
    return [...available, OrchestratorEscalateTool]
  }
  return available.filter(t => t.name !== ENTER_PLAN_MODE_TOOL_NAME)
}

export function formatExecutorToolsSummary(
  baseTools: Tools,
  nextHandoffCount = 1,
): string[] {
  const tools = buildOrchestratorTools(baseTools, 'executing', nextHandoffCount)
  return Array.from(
    new Set(withoutOrchestratorTools(tools).map(tool => tool.name)),
  ).sort()
}

export function buildOrchestratorSystemPromptAddendum(params: {
  phase: OrchestratorPhase
  executorModelName: string
  plannerModelName: string
  activePlan?: string
  handoffCount: number
  executorToolNames?: string[]
  planFilePath?: string
}): string {
  const {
    phase,
    executorModelName,
    plannerModelName,
    activePlan,
    handoffCount,
    executorToolNames,
  } = params
  if (params.planFilePath) {
    return [
      '# Orchestrator Mode — Planner Phase',
      `You are the Planner model (${plannerModelName}). Native plan mode is active.`,
      `Only write or edit the plan file at ${params.planFilePath}. Follow the plan mode instructions and use ${EXIT_PLAN_MODE_TOOL_NAME} for approval before implementation.`,
    ].join('\n')
  }
  if (phase === 'planning') {
    const toolsContext =
      executorToolNames && executorToolNames.length > 0
        ? [
            '',
            '## Executor Tools Available',
            `After handoff, the Executor (${executorModelName}) will have access to: ${executorToolNames.join(', ')}.`,
            'Design the plan strictly around these tools (including any MCP tools listed above).',
          ]
        : []
    const replanNote =
      handoffCount > 0
        ? [
            '- This is a replan after escalation. Directly resolve the conflicting evidence or failure raised by the Executor instead of repeating the prior approach.',
          ]
        : []
    return [
      '# Orchestrator Mode — Planner Phase',
      `You are the Planner model (${plannerModelName}). Separate orientation from substantive work: inspect the codebase with read-only tools first until you have primary-source evidence for the exact files, symbols, and constraints.`,
      `- Do NOT modify files directly in this phase.`,
      `- Once orientation is complete and edits/implementation commands are needed, call \`${ORCHESTRATOR_HANDOFF_TOOL_NAME}\` with a concrete, verifiable \`plan\` — control transfers automatically to the Executor (${executorModelName}) with no user prompt.`,
      `- Pure Q&A or read-only lookups can be answered directly without calling the handoff tool.`,
      ...replanNote,
      ...toolsContext,
      ...(activePlan ? ['', '## Plan under review', activePlan] : []),
    ].join('\n')
  }
  const canEscalate = canEscalateOrchestrator(handoffCount)
  return [
    '# Orchestrator Mode — Executor Phase',
    `You are the Executor model (${executorModelName}). Execute the active plan directly using your editing and shell tools, make deliverables durable on disk before finishing or escalating, and verify against the real requirements (do not rely on a narrow self-test alone).`,
    canEscalate
      ? [
          `- If primary-source evidence contradicts the plan (the file says X while the plan assumes Y), do NOT silently override the plan or keep retrying — call \`${ORCHESTRATOR_ESCALATE_TOOL_NAME}\` with the exact conflicting evidence and what you tried to return control to the Planner (${plannerModelName}).`,
          `- Also escalate when errors recur, the approach stops converging, or a design decision is missing.`,
          '- Make escalation the last tool call in your response. Later calls will be skipped.',
        ].join('\n')
      : `- Handoff budget reached (${ORCHESTRATOR_MAX_HANDOFFS}). Finish the task if feasible or clearly report any remaining blockers.`,
    ...(activePlan ? ['', '## Active Plan', activePlan] : []),
  ].join('\n')
}

export type OrchestratorTransitionResult = {
  nextPhase: OrchestratorPhase
  nextHandoffCount: number
  nextConsecutiveErrors: number
  nextActivePlan?: string
  transitionEvent?: 'handoff' | 'escalate_explicit' | 'escalate_auto'
  reason?: string
}

function getToolResultStats(
  toolResults: (UserMessage | AttachmentMessage)[],
  ignoredToolUseIds: Set<string>,
): { total: number; errored: number } {
  let total = 0
  let errored = 0
  for (const msg of toolResults) {
    if (msg.type !== 'user') continue
    const content = msg.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type !== 'tool_result') continue
      if (ignoredToolUseIds.has(block.tool_use_id)) continue
      total++
      if (block.is_error) {
        errored++
      }
    }
  }
  return { total, errored }
}

// Match each result to its own call. Approval hooks may replace every input
// field, so the original assistant block is not authoritative for transitions.
function lastSuccessfulOutput(
  name: string,
  calls: ToolUseBlockParam[],
  results: (UserMessage | AttachmentMessage)[],
): unknown {
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i]!
    if (call.name !== name) continue
    for (const msg of results) {
      if (msg.type !== 'user' || !Array.isArray(msg.message.content)) continue
      const success = msg.message.content.some(
        block =>
          block.type === 'tool_result' &&
          block.tool_use_id === call.id &&
          !block.is_error,
      )
      if (success) return msg.toolUseResult
    }
  }
  return undefined
}

const approvedPlanSchema = z.object({
  plan: z.string().nullish(),
  awaitingLeaderApproval: z.boolean().optional(),
})

export function evaluateOrchestratorTransition(params: {
  phase: OrchestratorPhase
  handoffCount: number
  consecutiveErrors: number
  activePlan?: string
  toolUseBlocks: ToolUseBlockParam[]
  toolResults: (UserMessage | AttachmentMessage)[]
  repetitionTriggered: boolean
  nativePlanMode?: boolean
  enteredPlanMode?: boolean
  exitedPlanMode?: boolean
  maxHandoffs?: number
  maxConsecutiveErrors?: number
}): OrchestratorTransitionResult {
  const {
    phase,
    handoffCount,
    consecutiveErrors,
    activePlan,
    toolUseBlocks,
    toolResults,
    repetitionTriggered,
    maxHandoffs = ORCHESTRATOR_MAX_HANDOFFS,
    maxConsecutiveErrors = ORCHESTRATOR_MAX_CONSECUTIVE_TOOL_ERRORS,
  } = params

  const output = (name: string) =>
    lastSuccessfulOutput(name, toolUseBlocks, toolResults)

  if (params.nativePlanMode) {
    const approved = approvedPlanSchema.safeParse(
      output(EXIT_PLAN_MODE_TOOL_NAME),
    )
    if (
      params.exitedPlanMode &&
      approved.success &&
      !approved.data.awaitingLeaderApproval
    ) {
      return {
        nextPhase: 'executing',
        // A user can still enter and approve a native plan at the limit.
        nextHandoffCount: Math.min(handoffCount + 1, maxHandoffs),
        nextConsecutiveErrors: 0,
        nextActivePlan: approved.data.plan ?? undefined,
        transitionEvent: 'handoff',
      }
    }
    return {
      nextPhase: 'planning',
      nextHandoffCount: handoffCount,
      nextConsecutiveErrors: 0,
    }
  }

  if (phase === 'planning') {
    const handoff = handoffOutputSchema().safeParse(
      output(ORCHESTRATOR_HANDOFF_TOOL_NAME),
    )
    if (handoff.success) {
      return {
        nextPhase: 'executing',
        nextHandoffCount: Math.min(handoffCount + 1, maxHandoffs),
        nextConsecutiveErrors: 0,
        nextActivePlan: handoff.data.plan,
        transitionEvent: 'handoff',
        reason: handoff.data.summary,
      }
    }
  } else if (canEscalateOrchestrator(handoffCount, maxHandoffs)) {
    const escalation = escalateOutputSchema().safeParse(
      output(ORCHESTRATOR_ESCALATE_TOOL_NAME),
    )
    // Count only model-initiated entry. A user may have switched modes
    // independently while a tool was running.
    const enteredPlanMode =
      params.enteredPlanMode && output(ENTER_PLAN_MODE_TOOL_NAME) !== undefined
    if (escalation.success || enteredPlanMode) {
      return {
        nextPhase: 'planning',
        nextHandoffCount: handoffCount + 1,
        nextConsecutiveErrors: 0,
        nextActivePlan: activePlan,
        transitionEvent: 'escalate_explicit',
        reason: escalation.success
          ? escalation.data.reason
          : 'Entered plan mode',
      }
    }
  }

  if (phase === 'executing') {
    const ignoredIds = new Set<string>(
      toolUseBlocks
        .filter(b => isOrchestratorControlTool(b.name))
        .map(b => b.id),
    )
    const { total, errored } = getToolResultStats(toolResults, ignoredIds)
    const nextConsecutiveErrors =
      total === 0
        ? consecutiveErrors
        : errored === total
          ? consecutiveErrors + 1
          : 0

    // Invalid or denied control calls alone must not trigger auto-escalation.
    if (total > 0 && canEscalateOrchestrator(handoffCount, maxHandoffs)) {
      if (repetitionTriggered) {
        return {
          nextPhase: 'planning',
          nextHandoffCount: handoffCount + 1,
          nextConsecutiveErrors: 0,
          nextActivePlan: activePlan,
          transitionEvent: 'escalate_auto',
          reason: 'Repeated identical tool call/output loop detected',
        }
      }
      if (nextConsecutiveErrors >= maxConsecutiveErrors) {
        return {
          nextPhase: 'planning',
          nextHandoffCount: handoffCount + 1,
          nextConsecutiveErrors: 0,
          nextActivePlan: activePlan,
          transitionEvent: 'escalate_auto',
          reason: `${nextConsecutiveErrors} consecutive failed tool batches`,
        }
      }
    }

    return {
      nextPhase: phase,
      nextHandoffCount: handoffCount,
      nextConsecutiveErrors,
      nextActivePlan: activePlan,
    }
  }

  return {
    nextPhase: phase,
    nextHandoffCount: handoffCount,
    nextConsecutiveErrors: consecutiveErrors,
    nextActivePlan: activePlan,
  }
}
