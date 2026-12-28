import { describe, expect, test } from 'bun:test'
import { buildTool, type Tool, type Tools } from '../../Tool.js'
import type { UserMessage } from '../../types/message.js'
import { AGENT_TOOL_NAME } from '../../tools/AgentTool/constants.js'
import { ENTER_PLAN_MODE_TOOL_NAME } from '../../tools/EnterPlanModeTool/constants.js'
import { EXIT_PLAN_MODE_TOOL_NAME } from '../../tools/ExitPlanModeTool/constants.js'
import { FILE_EDIT_TOOL_NAME } from '../../tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../../tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from '../../tools/FileWriteTool/prompt.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../../tools/NotebookEditTool/constants.js'
import {
  buildOrchestratorSystemPromptAddendum,
  buildOrchestratorTools,
  evaluateOrchestratorTransition,
  findOrchestratorBuiltInTool,
  formatExecutorToolsSummary,
  isPlannerToolCallAllowed,
  ORCHESTRATOR_ESCALATE_TOOL_NAME,
  ORCHESTRATOR_HANDOFF_TOOL_NAME,
  OrchestratorHandoffTool,
} from '../orchestratorTools.js'

const stubTool = (name: string): Tool => ({ ...OrchestratorHandoffTool, name })

function toolResultMsg(
  toolUseId: string,
  isError = false,
  toolUseResult?: unknown,
): UserMessage {
  return {
    type: 'user',
    toolUseResult,
    uuid: `u-${toolUseId}`,
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: isError ? 'boom' : 'ok',
          is_error: isError,
        },
      ],
    },
  } as unknown as UserMessage
}

describe('buildOrchestratorTools', () => {
  const baseTools: Tools = [
    stubTool(FILE_READ_TOOL_NAME),
    stubTool('Bash'),
    stubTool(FILE_EDIT_TOOL_NAME),
    stubTool(FILE_WRITE_TOOL_NAME),
    stubTool(NOTEBOOK_EDIT_TOOL_NAME),
    stubTool(AGENT_TOOL_NAME),
    stubTool(ENTER_PLAN_MODE_TOOL_NAME),
    stubTool(EXIT_PLAN_MODE_TOOL_NAME),
  ]

  test('planning phase strips mutating/agent tools and adds handoff_to_executor', () => {
    const names = buildOrchestratorTools(baseTools, 'planning', 0).map(t => t.name)
    expect(names).toContain(FILE_READ_TOOL_NAME)
    expect(names).toContain('Bash')
    expect(names).toContain(ORCHESTRATOR_HANDOFF_TOOL_NAME)
    expect(names).not.toContain(FILE_EDIT_TOOL_NAME)
    expect(names).not.toContain(FILE_WRITE_TOOL_NAME)
    expect(names).not.toContain(NOTEBOOK_EDIT_TOOL_NAME)
    expect(names).not.toContain(AGENT_TOOL_NAME)
    expect(names).not.toContain(ENTER_PLAN_MODE_TOOL_NAME)
    expect(names).not.toContain(EXIT_PLAN_MODE_TOOL_NAME)
    expect(names).not.toContain(ORCHESTRATOR_ESCALATE_TOOL_NAME)
  })

  test('native plan mode grants access only to the built-in plan tools', () => {
    const path = '/tmp/plans/current.md'
    const write = stubTool(FILE_WRITE_TOOL_NAME)
    const edit = stubTool(FILE_EDIT_TOOL_NAME)
    const fakeWrite = { ...write, isMcp: true }
    const planner = buildOrchestratorTools([...baseTools, fakeWrite], 'planning', 0, true)
    expect(planner.map(t => t.name)).toEqual([
      FILE_READ_TOOL_NAME, 'Bash', FILE_EDIT_TOOL_NAME, FILE_WRITE_TOOL_NAME, EXIT_PLAN_MODE_TOOL_NAME,
    ])
    expect(isPlannerToolCallAllowed(OrchestratorHandoffTool, {}, path)).toBe(false)
    expect(isPlannerToolCallAllowed(fakeWrite, { file_path: path }, path)).toBe(false)
    for (const tool of [write, edit]) {
      expect(isPlannerToolCallAllowed(tool, { file_path: path }, path)).toBe(true)
      expect(isPlannerToolCallAllowed(tool, { file_path: path + '.other' }, path)).toBe(false)
      expect(isPlannerToolCallAllowed(tool, { file_path: path })).toBe(false)
    }
  })

  test('planning fails closed on default, destructive and unclassifiable tools', () => {
    const { isReadOnly: _, ...definition } = stubTool('NoClassifier')
    const defaultTool = buildTool(definition)
    const destructive = {
      ...stubTool('mcp__test__mutate'),
      isMcp: true,
      isDestructive: () => true,
    }
    const unclassifiable = {
      ...stubTool('mcp__test__unknown'),
      isMcp: true,
      isReadOnly() {
        throw new Error('bad input')
      },
    }
    const tools = [defaultTool, destructive, unclassifiable]
    expect(buildOrchestratorTools(tools, 'planning', 0).map(t => t.name))
      .toEqual([ORCHESTRATOR_HANDOFF_TOOL_NAME])
    for (const tool of tools) {
      expect(isPlannerToolCallAllowed(tool, {})).toBe(false)
    }
  })

  test('an approved simulated edit cannot hide behind a read-only command', () => {
    expect(isPlannerToolCallAllowed(stubTool('Bash'), {
      command: 'ls',
      _simulatedSedEdit: { filePath: 'marker.txt' },
    })).toBe(false)
  })

  test('executing phase keeps full tools and adds escalate_to_planner while under budget', () => {
    const under = buildOrchestratorTools(baseTools, 'executing', 1).map(t => t.name)
    expect(under).toContain(FILE_EDIT_TOOL_NAME)
    expect(under).toContain(FILE_WRITE_TOOL_NAME)
    expect(under).toContain(ORCHESTRATOR_ESCALATE_TOOL_NAME)
    expect(under).toContain(ENTER_PLAN_MODE_TOOL_NAME)
    expect(under).not.toContain(ORCHESTRATOR_HANDOFF_TOOL_NAME)

    const exhausted = buildOrchestratorTools(baseTools, 'executing', 3).map(t => t.name)
    expect(exhausted).toContain(FILE_EDIT_TOOL_NAME)
    expect(exhausted).not.toContain(ORCHESTRATOR_ESCALATE_TOOL_NAME)
    expect(exhausted).not.toContain(ENTER_PLAN_MODE_TOOL_NAME)
    expect(formatExecutorToolsSummary(baseTools, 3)).not.toContain(
      ENTER_PLAN_MODE_TOOL_NAME,
    )
  })
})

describe('buildOrchestratorSystemPromptAddendum', () => {
  test('includes planner handoff instructions, executor tool context, replan note, and conflict guardrails', () => {
    const toolsSummary = formatExecutorToolsSummary([
      stubTool('Read'),
      stubTool('Edit'),
      stubTool('mcp__db__query'),
      stubTool(ORCHESTRATOR_HANDOFF_TOOL_NAME),
      stubTool(ORCHESTRATOR_ESCALATE_TOOL_NAME),
      stubTool('Read'),
    ])
    expect(toolsSummary).toEqual(['Edit', 'Read', 'mcp__db__query'])

    const plannerPrompt = buildOrchestratorSystemPromptAddendum({
      phase: 'planning',
      plannerModelName: 'Claude Opus 5.5',
      executorModelName: 'DeepSeek flash',
      handoffCount: 0,
      executorToolNames: toolsSummary,
    })
    expect(plannerPrompt).toContain(ORCHESTRATOR_HANDOFF_TOOL_NAME)
    expect(plannerPrompt).toContain('## Executor Tools Available')
    expect(plannerPrompt).toContain('Edit, Read, mcp__db__query')
    expect(plannerPrompt).not.toContain('replan after escalation')

    const replanPrompt = buildOrchestratorSystemPromptAddendum({
      phase: 'planning',
      plannerModelName: 'Claude Opus 5.5',
      executorModelName: 'DeepSeek flash',
      handoffCount: 2,
      executorToolNames: toolsSummary,
    })
    expect(replanPrompt).toContain('replan after escalation')

    const executorPrompt = buildOrchestratorSystemPromptAddendum({
      phase: 'executing',
      plannerModelName: 'Claude Opus 5.5',
      executorModelName: 'DeepSeek flash',
      activePlan: '1. Edit foo.ts\n2. Run tests',
      handoffCount: 1,
    })
    expect(executorPrompt).toContain('## Active Plan')
    expect(executorPrompt).toContain('1. Edit foo.ts')
    expect(executorPrompt).toContain('contradicts the plan')
    expect(executorPrompt).toContain('durable on disk')
    expect(executorPrompt).toContain(ORCHESTRATOR_ESCALATE_TOOL_NAME)
  })
})

describe('evaluateOrchestratorTransition', () => {
  test('an exit request needs a matching result, a mode change and final approval', () => {
    const pending = {
      phase: 'planning' as const,
      nativePlanMode: true,
      handoffCount: 0,
      consecutiveErrors: 0,
      repetitionTriggered: false,
      toolUseBlocks: [{
        type: 'tool_use' as const,
        id: 'exit',
        name: EXIT_PLAN_MODE_TOOL_NAME,
        input: {},
      }],
    }
    for (const [id, exitedPlanMode, awaitingLeaderApproval] of [
      ['unrelated', true, false],
      ['exit', false, false],
      ['exit', true, true],
    ] as const) {
      const decision = evaluateOrchestratorTransition({
        ...pending,
        exitedPlanMode,
        toolResults: [toolResultMsg(id, false, { plan: 'Draft', awaitingLeaderApproval })],
      })
      expect(decision.nextPhase).toBe('planning')
      expect(decision.nextHandoffCount).toBe(0)
      expect(decision.nextActivePlan).toBeUndefined()
    }
  })

  test('transitions planning -> executing on successful handoff_to_executor', () => {
    const res = evaluateOrchestratorTransition({
      phase: 'planning',
      handoffCount: 0,
      consecutiveErrors: 0,
      toolUseBlocks: [
        {
          type: 'tool_use',
          id: 'tu-1',
          name: ORCHESTRATOR_HANDOFF_TOOL_NAME,
          input: { plan: 'Step 1: edit a.ts', summary: 'Update a.ts' },
        },
      ],
      toolResults: [toolResultMsg('tu-1', false, { handedOff: true, plan: 'Step 1: edit a.ts', summary: 'Update a.ts' })],
      repetitionTriggered: false,
    })
    expect(res.nextPhase).toBe('executing')
    expect(res.nextHandoffCount).toBe(1)
    expect(res.nextActivePlan).toBe('Step 1: edit a.ts')
    expect(res.transitionEvent).toBe('handoff')
    expect(res.reason).toBe('Update a.ts')
  })

  test('stays in planning when handoff_to_executor errors', () => {
    const res = evaluateOrchestratorTransition({
      phase: 'planning',
      handoffCount: 0,
      consecutiveErrors: 0,
      toolUseBlocks: [
        {
          type: 'tool_use',
          id: 'tu-1',
          name: ORCHESTRATOR_HANDOFF_TOOL_NAME,
          input: { plan: '' },
        },
      ],
      toolResults: [toolResultMsg('tu-1', true)],
      repetitionTriggered: false,
    })
    expect(res.nextPhase).toBe('planning')
    expect(res.nextHandoffCount).toBe(0)
    expect(res.transitionEvent).toBeUndefined()
  })

  test('explicitly escalates executing -> planning within handoff budget', () => {
    const res = evaluateOrchestratorTransition({
      phase: 'executing',
      handoffCount: 1,
      consecutiveErrors: 0,
      activePlan: 'old plan',
      toolUseBlocks: [
        {
          type: 'tool_use',
          id: 'tu-2',
          name: ORCHESTRATOR_ESCALATE_TOOL_NAME,
          input: { reason: 'API signature changed' },
        },
      ],
      toolResults: [toolResultMsg('tu-2', false, { escalated: true, reason: 'API signature changed' })],
      repetitionTriggered: false,
    })
    expect(res.nextPhase).toBe('planning')
    expect(res.nextHandoffCount).toBe(2)
    expect(res.transitionEvent).toBe('escalate_explicit')
    expect(res.reason).toBe('API signature changed')
  })

  test('auto-escalates after 3 consecutive failed tool batches and resets on success', () => {
    const r1 = evaluateOrchestratorTransition({
      phase: 'executing',
      handoffCount: 1,
      consecutiveErrors: 0,
      toolUseBlocks: [{ type: 'tool_use', id: 'e1', name: 'Bash', input: {} }],
      toolResults: [toolResultMsg('e1', true)],
      repetitionTriggered: false,
    })
    expect(r1.nextPhase).toBe('executing')
    expect(r1.nextConsecutiveErrors).toBe(1)

    const reset = evaluateOrchestratorTransition({
      phase: 'executing',
      handoffCount: 1,
      consecutiveErrors: r1.nextConsecutiveErrors,
      toolUseBlocks: [
        { type: 'tool_use', id: 'e2', name: 'Bash', input: {} },
        { type: 'tool_use', id: 'e3', name: 'Read', input: {} },
      ],
      toolResults: [toolResultMsg('e2', true), toolResultMsg('e3', false)],
      repetitionTriggered: false,
    })
    expect(reset.nextConsecutiveErrors).toBe(0)

    const r3 = evaluateOrchestratorTransition({
      phase: 'executing',
      handoffCount: 1,
      consecutiveErrors: 2,
      toolUseBlocks: [{ type: 'tool_use', id: 'e4', name: 'Bash', input: {} }],
      toolResults: [toolResultMsg('e4', true)],
      repetitionTriggered: false,
    })
    expect(r3.nextPhase).toBe('planning')
    expect(r3.nextHandoffCount).toBe(2)
    expect(r3.nextConsecutiveErrors).toBe(0)
    expect(r3.transitionEvent).toBe('escalate_auto')
  })

  test('repeated invalid or denied control calls keep the active plan and budget', () => {
    for (const name of [
      ORCHESTRATOR_ESCALATE_TOOL_NAME,
      ENTER_PLAN_MODE_TOOL_NAME,
    ]) {
      const decision = evaluateOrchestratorTransition({
        phase: 'executing',
        handoffCount: 1,
        consecutiveErrors: 2,
        activePlan: 'Original plan',
        toolUseBlocks: [{ type: 'tool_use', id: 'bad', name, input: {} }],
        toolResults: [toolResultMsg('bad', true)],
        repetitionTriggered: true,
      })
      expect(decision.nextPhase).toBe('executing')
      expect(decision.nextHandoffCount).toBe(1)
      expect(decision.nextConsecutiveErrors).toBe(2)
      expect(decision.nextActivePlan).toBe('Original plan')
      expect(decision.transitionEvent).toBeUndefined()
    }
  })

  test('auto-escalates on repetition trigger and stops escalating once maxHandoffs is reached', () => {
    const escalated = evaluateOrchestratorTransition({
      phase: 'executing',
      handoffCount: 2,
      consecutiveErrors: 0,
      toolUseBlocks: [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }],
      toolResults: [toolResultMsg('r1', false)],
      repetitionTriggered: true,
    })
    expect(escalated.nextPhase).toBe('planning')
    expect(escalated.transitionEvent).toBe('escalate_auto')

    const capped = evaluateOrchestratorTransition({
      phase: 'executing',
      handoffCount: 3,
      consecutiveErrors: 5,
      toolUseBlocks: [{ type: 'tool_use', id: 'r2', name: 'Bash', input: {} }],
      toolResults: [toolResultMsg('r2', true)],
      repetitionTriggered: true,
    })
    expect(capped.nextPhase).toBe('executing')
    expect(capped.transitionEvent).toBeUndefined()
  })

  test('transitions when first handoff or escalate fails and a second call succeeds', () => {
    const handoffRes = evaluateOrchestratorTransition({
      phase: 'planning',
      handoffCount: 0,
      consecutiveErrors: 0,
      toolUseBlocks: [
        { type: 'tool_use', id: 'h-bad', name: ORCHESTRATOR_HANDOFF_TOOL_NAME, input: { plan: '' } },
        { type: 'tool_use', id: 'h-ok', name: ORCHESTRATOR_HANDOFF_TOOL_NAME, input: { plan: 'real plan', summary: 'retry ok' } },
      ],
      toolResults: [toolResultMsg('h-bad', true), toolResultMsg('h-ok', false, { handedOff: true, plan: 'real plan', summary: 'retry ok' })],
      repetitionTriggered: false,
    })
    expect(handoffRes.nextPhase).toBe('executing')
    expect(handoffRes.nextActivePlan).toBe('real plan')
    expect(handoffRes.reason).toBe('retry ok')

    const escalateRes = evaluateOrchestratorTransition({
      phase: 'executing',
      handoffCount: 1,
      consecutiveErrors: 0,
      toolUseBlocks: [
        { type: 'tool_use', id: 'e-bad', name: ORCHESTRATOR_ESCALATE_TOOL_NAME, input: { reason: '' } },
        { type: 'tool_use', id: 'e-ok', name: ORCHESTRATOR_ESCALATE_TOOL_NAME, input: { reason: 'real blocker' } },
      ],
      toolResults: [toolResultMsg('e-bad', true), toolResultMsg('e-ok', false, { escalated: true, reason: 'real blocker' })],
      repetitionTriggered: false,
    })
    expect(escalateRes.nextPhase).toBe('planning')
    expect(escalateRes.reason).toBe('real blocker')
  })
})

describe('findOrchestratorBuiltInTool', () => {
  test('returns built-in handoff and escalate tools and undefined for unknown names', () => {
    expect(findOrchestratorBuiltInTool(ORCHESTRATOR_HANDOFF_TOOL_NAME)?.name).toBe(
      ORCHESTRATOR_HANDOFF_TOOL_NAME,
    )
    expect(findOrchestratorBuiltInTool(ORCHESTRATOR_ESCALATE_TOOL_NAME)?.name).toBe(
      ORCHESTRATOR_ESCALATE_TOOL_NAME,
    )
    expect(findOrchestratorBuiltInTool('nonexistent_tool')).toBeUndefined()
  })
})
