import { anthropicMessagesToOpenAI } from '@ant/model-provider'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod/v4'
import type { Tool, Tools, ToolUseContext } from '../../src/Tool.js'
import * as commands from '../../src/commands.js'
import * as bootstrap from '../../src/bootstrap/state.js'
import type { CanUseToolFn } from '../../src/hooks/useCanUseTool.js'
import { query } from '../../src/query.js'
import * as queryConfig from '../../src/query/config.js'
import type { QueryDeps } from '../../src/query/deps.js'
import { FallbackTriggeredError } from '../../src/services/api/withRetry.js'
import { isOrchestratorBatchPaused } from '../../src/services/tools/toolExecution.js'
import {
  type AppState,
  getDefaultAppState,
} from '../../src/state/AppStateStore.js'
import { createStore } from '../../src/state/store.js'
import { BashTool } from '../../src/tools/BashTool/BashTool.js'
import { EnterPlanModeTool } from '../../src/tools/EnterPlanModeTool/EnterPlanModeTool.js'
import { ExitPlanModeV2Tool } from '../../src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { FileEditTool } from '../../src/tools/FileEditTool/FileEditTool.js'
import { FileReadTool } from '../../src/tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from '../../src/tools/FileWriteTool/FileWriteTool.js'
import { SkillTool } from '../../src/tools/SkillTool/SkillTool.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../../src/types/message.js'
import { createFileStateCacheWithSizeLimit } from '../../src/utils/fileStateCache.js'
import { createSubagentContext } from '../../src/utils/forkedAgent.js'
import { getAgentModel } from '../../src/utils/model/agent.js'
import * as modelConfig from '../../src/utils/model/model.js'
import {
  getBlockedModelTarget,
  isModelAllowed,
  resolveAllowedOrchestratorModel,
} from '../../src/utils/model/modelAllowlist.js'
import {
  getModelIdentitySection,
  replaceModelIdentitySection,
} from '../../src/utils/model/modelIdentity.js'
import { validateModel } from '../../src/utils/model/validateModel.js'
import {
  OrchestratorEscalateTool,
  OrchestratorHandoffTool,
} from '../../src/utils/orchestratorTools.js'
import {
  createAssistantMessage,
  createUserMessage,
  ensureToolResultPairing,
  normalizeMessagesForAPI,
  sanitizeToolIdsForAnthropic,
} from '../../src/utils/messages.js'
import {
  normalizeOrchestratorConfig,
  type OrchestratorConfig,
} from '../../src/utils/orchestrator.js'
import { applySettingsChange } from '../../src/utils/settings/applySettingsChange.js'
import * as plans from '../../src/utils/plans.js'
import * as planMode from '../../src/utils/planModeV2.js'
import * as settings from '../../src/utils/settings/settings.js'
import type { SettingsJson } from '../../src/utils/settings/types.js'
import * as sideQueries from '../../src/utils/sideQuery.js'
import * as skillUsage from '../../src/utils/suggestions/skillUsageTracking.js'
import { asSystemPrompt } from '../../src/utils/systemPromptType.js'

const pair = normalizeOrchestratorConfig({
  planner: { model: 'gpt-6.3-astra' },
  executor: { model: 'glm-5.3' },
})
const allowed = [pair.planner.model, pair.executor.model]
const handoff = {
  name: 'handoff_to_executor',
  input: { plan: 'Read the file' },
}
const escalate = {
  name: 'escalate_to_planner',
  input: { reason: 'Missing resource', attempted: 'Checked the input file' },
}
type Call = { name: string; input: Record<string, unknown>; id?: string }
type Request = {
  model: string
  effortValue?: string | number
  skipEffortEnvOverride?: boolean
  fallbackModel?: string
  prompt: string
  tools: string[]
  history: (AssistantMessage | UserMessage)[]
}

let current: SettingsJson
let savedOpenAIModel: string | undefined
const spies: ReturnType<typeof spyOn>[] = []
beforeEach(() => {
  current = {}
  savedOpenAIModel = process.env.OPENAI_MODEL
  delete process.env.OPENAI_MODEL
  spies.push(
    spyOn(settings, 'getSettings_DEPRECATED').mockImplementation(() => current),
    spyOn(settings, 'getInitialSettings').mockImplementation(() => current),
  )
})
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  if (savedOpenAIModel === undefined) delete process.env.OPENAI_MODEL
  else process.env.OPENAI_MODEL = savedOpenAIModel
})

// Only model I/O and compaction are stubbed. Run the real phase loop, tool
// resolution, permissions, result pairing and provider conversion.
async function run(
  script: Call[][],
  options: {
    model?: string
    skillModel?: string
    config?: OrchestratorConfig
    tools?: Tools
    canUseTool?: CanUseToolFn
    reload?: SettingsJson
    reloadAt?: number
    reloadOnFallbackNotice?: SettingsJson
    history?: Message[]
    fallbackModel?: string
    planMode?: boolean
    approvedPlan?: string
    overloadAt?: number
    compactAt?: number
    streamingFallback?: boolean
  } = {},
) {
  const initial = getDefaultAppState()
  const model = options.model ?? 'orchestrator'
  if (options.skillModel) {
    spies.push(
      spyOn(commands, 'getCommands').mockResolvedValue([]),
      spyOn(commands, 'builtInCommandNames').mockReturnValue(new Set()),
      spyOn(skillUsage, 'recordSkillUsage').mockImplementation(() => {}),
      spyOn(bootstrap, 'addInvokedSkill').mockImplementation(() => {}),
    )
    initial.mcp.commands = [
      {
        type: 'prompt',
        name: 'test-note',
        description: 'Return a note',
        progressMessage: 'Loading note',
        contentLength: 12,
        loadedFrom: 'mcp',
        source: 'mcp',
        model: options.skillModel,
        effort: 'low',
        async getPromptForCommand() {
          return [{ type: 'text', text: 'Return a note.' }]
        },
      },
    ]
  }
  const store = createStore<AppState>({
    ...initial,
    toolPermissionContext: options.planMode
      ? { ...initial.toolPermissionContext, mode: 'plan' }
      : initial.toolPermissionContext,
    mainLoopModel: model,
    orchestratorConfig:
      options.config ?? normalizeOrchestratorConfig(current.orchestrator),
  })
  const messages = [
    ...(options.history ?? []),
    createUserMessage({ content: 'Inspect the file' }),
  ]
  const toolUseContext: ToolUseContext = {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: model,
      tools: options.tools ?? [],
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(5),
    getAppState: store.getState,
    setAppState: store.setState,
    setInProgressToolUseIDs() {},
    setResponseLength() {},
    updateFileHistoryState() {},
    updateAttributionState() {},
    messages,
  }
  const requests: Request[] = []
  const prepared: string[] = []
  const streamIds: string[] = []
  const replies: AssistantMessage[] = []
  const notices: string[] = []
  const deps: QueryDeps = {
    microcompact: async messages => ({
      messages:
        requests.length + 1 === options.compactAt
          ? [createUserMessage({ content: 'Compacted history' })]
          : messages,
    }),
    autocompact: async (_, ctx) => {
      prepared.push(ctx.options.mainLoopModel)
      return { wasCompacted: false }
    },
    uuid: () => crypto.randomUUID(),
    async *callModel({
      messages,
      options: {
        model,
        effortValue,
        skipEffortEnvOverride,
        fallbackModel,
        onStreamingFallback,
      },
      systemPrompt,
      tools,
    }) {
      const batch = script[requests.length]
      requests.push({
        model,
        effortValue,
        skipEffortEnvOverride,
        fallbackModel,
        prompt: systemPrompt.join('\n'),
        tools: tools.map(t => t.name),
        history: ensureToolResultPairing(
          normalizeMessagesForAPI(messages, tools),
        ),
      })
      const reloadSettings = () => {
        if (requests.length === (options.reloadAt ?? 1) && options.reload) {
          current = options.reload
          applySettingsChange('userSettings', store.setState)
        }
      }
      if (requests.length === (options.overloadAt ?? 1) && fallbackModel) {
        reloadSettings()
        throw new FallbackTriggeredError(model, fallbackModel)
      }
      if (!batch) {
        yield createAssistantMessage({ content: 'Done' })
        return
      }
      const content = batch.map(({ name, input, id = 'call:0' }) => ({
        type: 'tool_use' as const,
        name,
        input,
        id,
        caller: { type: 'direct' as const },
      }))
      for (const [index, block] of content.entries()) {
        yield {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index,
            content_block: { ...block, input: {} },
          },
        }
      }
      if (options.streamingFallback) {
        onStreamingFallback?.()
        for (const block of content) {
          yield createAssistantMessage({ content: [block] })
        }
      } else {
        yield createAssistantMessage({ content })
      }
      reloadSettings()
    },
  }
  for await (const event of query({
    messages,
    systemPrompt: asSystemPrompt([getModelIdentitySection(model) ?? '']),
    userContext: {},
    systemContext: {},
    toolUseContext,
    querySource: 'sdk',
    deps,
    fallbackModel: options.fallbackModel,
    approvedPlan: options.approvedPlan,
    canUseTool:
      options.canUseTool ??
      (async (_, input) => ({ behavior: 'allow', updatedInput: input })),
  })) {
    if (event.type === 'system' && typeof event.content === 'string') {
      notices.push(event.content)
      if (
        event.content.startsWith('Switched to ') &&
        options.reloadOnFallbackNotice
      ) {
        current = options.reloadOnFallbackNotice
        applySettingsChange('userSettings', store.setState)
      }
    }
    if (event.type === 'assistant') replies.push(event as AssistantMessage)
    if (event.type === 'stream_event') {
      streamIds.push(
        (event.event as { content_block: { id: string } }).content_block.id,
      )
    }
  }
  expect(store.getState().orchestratorPhase).toBeUndefined()
  return { requests, prepared, streamIds, replies, notices }
}

describe('Orchestrator dispatch', () => {
  const ordinary = 'claude-opus-4-8'
  const skill = { name: 'Skill', input: { skill: 'test-note' } }

  test('a model supplied before query startup must also be allowed', async () => {
    current = { availableModels: allowed }
    const rejected = await run([], { model: ordinary })
    expect(rejected.prepared).toEqual([])
    expect(rejected.requests).toEqual([])
    expect(JSON.stringify(rejected.replies)).toContain(ordinary)
    process.env.OPENAI_MODEL = 'blocked-override'
    const redirected = await run([], { model: pair.planner.model })
    expect(redirected.requests).toEqual([])
    expect(JSON.stringify(redirected.replies)).toContain('blocked-override')
  })

  test('an empty allowlist permits the default but not a provider redirect', async () => {
    current = { availableModels: [] }
    const options = { model: 'langrouter/auto' }
    expect((await run([], options)).requests).toHaveLength(1)
    process.env.OPENAI_MODEL = 'blocked-override'
    expect((await run([], options)).requests).toHaveLength(0)
  })

  test('the canonical target of an allowed alias stays selectable unless narrowed', async () => {
    current = { availableModels: ['moonshot'] }
    const model = modelConfig.parseUserSpecifiedModel('moonshot')
    expect((await run([], { model })).requests).toHaveLength(1)
    current = { availableModels: ['moonshot', 'kimi-k2.5'] }
    expect((await run([], { model })).requests).toHaveLength(0)
  })

  test('a Moonshot family entry allows the Kimi planner until a version narrows it', async () => {
    const config = normalizeOrchestratorConfig({
      planner: { model: 'kimi-k3.1-pro' },
      executor: { model: 'glm-5.3-flash' },
    })
    const models = [config.planner.model, config.executor.model]
    for (const planner of ['moonshot', config.planner.model]) {
      current = { availableModels: [planner, config.executor.model] }
      const { requests } = await run([[handoff]], { config })
      expect(requests.map(r => r.model)).toEqual(models)
    }
    current = {
      availableModels: ['moonshot', 'kimi-k2.5', config.executor.model],
    }
    expect((await run([[handoff]], { config })).requests).toEqual([])
  })

  test('a tagged mode is rejected before validation, dispatch and fallback', async () => {
    for (const model of ['orchestrator[1m]', ' Orchestrator[2M] ']) {
      expect(await validateModel(model)).toMatchObject({
        valid: false,
        error: expect.stringContaining('context suffix'),
      })
      expect(() => resolveAllowedOrchestratorModel(model, pair)).toThrow(
        'context suffix',
      )
      for (const options of [{ model }, { fallbackModel: model }]) {
        const { requests, prepared, replies } = await run([], options)
        expect(prepared).toEqual([])
        expect(requests).toEqual([])
        expect(JSON.stringify(replies)).toContain('context suffix')
      }
    }
  })

  test('typed aliases with a window tag do not issue validation requests to Messages', async () => {
    const probe = spyOn(sideQueries, 'sideQuery').mockRejectedValue(
      new Error('Unexpected model probe'),
    )
    spies.push(probe)
    for (const alias of ['DeepSeek[1M]', 'moonshot[1m]', 'minimax[2m]']) {
      expect(await validateModel(alias)).toEqual({ valid: true })
    }
    current = { availableModels: ['minimax'] }
    expect((await validateModel('moonshot[1m]')).valid).toBe(false)
    expect(probe).not.toHaveBeenCalled()
  })

  test('a provider override cannot turn a concrete model into a literal mode ID', async () => {
    for (const target of ['orchestrator', 'Orchestrator[1M]']) {
      process.env.OPENAI_MODEL = target
      for (const model of ['orchestrator', pair.planner.model]) {
        const { requests, prepared, replies } = await run([[handoff]], {
          model,
        })
        expect(prepared).toEqual([])
        expect(requests).toEqual([])
        expect(JSON.stringify(replies)).toContain('concrete model')
      }
    }
  })

  test('context tags preserve the allowed model without authorizing another target', async () => {
    current = { availableModels: [ordinary, 'deepseek-flash'] }
    for (const model of [ordinary + '[1m]', 'deepseek-flash[2m]']) {
      expect((await run([], { model })).requests).toHaveLength(1)
    }
    const blocked = await run([], { model: pair.planner.model + '[1m]' })
    expect(blocked.requests).toHaveLength(0)
    process.env.OPENAI_MODEL = 'blocked-override'
    const redirected = await run([], { model: 'deepseek-flash[1m]' })
    expect(redirected.requests).toHaveLength(0)
    expect(JSON.stringify(redirected.replies)).toContain('blocked-override')
    for (const alias of ['deepseek', 'DeepSeek', 'deepseek[1m]']) {
      expect(getBlockedModelTarget(alias)).toBe('blocked-override')
      expect(isModelAllowed(alias)).toBe(false)
    }
  })

  test('a tagged allowlist alias admits only its corresponding tagged model', async () => {
    for (const [alias, id] of [
      ['DeepSeek[1M]', 'deepseek-flash'],
      ['moonshot[1m]', 'kimi-k3.1-pro'],
      ['minimax[1m]', 'minimax-m3'],
    ] as const) {
      current = { availableModels: [alias] }
      const model = id + '[1m]'
      expect(isModelAllowed(alias)).toBe(true)
      expect((await run([], { model })).requests).toHaveLength(1)
      expect(isModelAllowed(id)).toBe(false)
      expect(isModelAllowed(id + '[2m]')).toBe(false)
      expect(isModelAllowed('deepseek-v4-pro[1m]')).toBe(false)
      current = { availableModels: [model] }
      expect(isModelAllowed(alias)).toBe(true)
    }
  })

  test('a slash command replaces only the identity built before input processing', () => {
    const identity = getModelIdentitySection(ordinary)!
    const custom = 'Custom text mentioning ' + identity
    const prompt = [custom, identity, 'Other instructions']
    expect([
      ...replaceModelIdentitySection(prompt, ordinary, 'orchestrator'),
    ]).toEqual([custom, 'Other instructions'])
    const next = pair.planner.model
    expect([...replaceModelIdentitySection(prompt, ordinary, next)]).toEqual([
      custom,
      getModelIdentitySection(next)!,
      'Other instructions',
    ])
    const customPrompt = asSystemPrompt([custom])
    expect(replaceModelIdentitySection(customPrompt, ordinary, next)).toBe(
      customPrompt,
    )
  })

  test('a single-model loop cannot enter a blocked role via inline Skill', async () => {
    current = { availableModels: [ordinary], orchestrator: pair }
    const { requests, replies, prepared } = await run([[skill]], {
      model: ordinary,
      tools: [SkillTool],
      skillModel: 'orchestrator',
    })
    expect(requests.map(r => r.model)).toEqual([ordinary])
    expect(prepared).toEqual([ordinary])
    expect(JSON.stringify(replies)).toContain('availableModels')
  })

  test('a narrowed allowlist stops a fallback before the next compaction', async () => {
    current = { availableModels: [ordinary, ...allowed], orchestrator: pair }
    const { requests, replies, prepared } = await run(
      [[], [{ name: 'Read', input: { file_path: 'absent' } }]],
      {
        model: ordinary,
        fallbackModel: 'orchestrator',
        reloadAt: 2,
        reload: { availableModels: [ordinary], orchestrator: pair },
      },
    )
    expect(requests.map(r => r.model)).toEqual([ordinary, pair.planner.model])
    expect(prepared).toEqual([ordinary])
    expect(JSON.stringify(replies)).toContain('availableModels')
  })

  test('a single-model fallback checks the resolved target and provider override', async () => {
    for (const alias of ['orchestrator', pair.planner.model]) {
      current = { availableModels: [ordinary], orchestrator: pair }
      const { requests, replies } = await run([], {
        model: ordinary,
        fallbackModel: alias,
      })
      expect(requests.map(r => r.model)).toEqual([ordinary])
      expect(JSON.stringify(replies)).toContain('availableModels')
    }
    process.env.OPENAI_MODEL = 'blocked-override'
    current = { availableModels: [ordinary, ...allowed], orchestrator: pair }
    const { requests, replies } = await run([], {
      model: ordinary,
      fallbackModel: 'orchestrator',
    })
    expect(requests.map(r => r.model)).toEqual([ordinary])
    expect(JSON.stringify(replies)).toContain('blocked-override')
  })

  test('a mode fallback validates the current pair when the primary fails', async () => {
    current = { availableModels: [ordinary, ...allowed], orchestrator: pair }
    const options = { model: ordinary, fallbackModel: 'orchestrator' }
    const blocked = await run([], {
      ...options,
      reload: {
        orchestrator: pair,
        availableModels: [ordinary, pair.planner.model],
      },
    })
    expect(blocked.requests.map(r => r.model)).toEqual([ordinary])
    expect(JSON.stringify(blocked.replies)).toContain(pair.executor.model)

    const next = 'kimi-k3.1-pro'
    current = { availableModels: [ordinary, ...allowed], orchestrator: pair }
    const changed = await run([], {
      ...options,
      reload: {
        availableModels: [ordinary, ...allowed, next],
        orchestrator: { ...pair, planner: { model: next } },
      },
    })
    expect(changed.requests.map(r => r.model)).toEqual([ordinary, next])
    expect(changed.requests.at(-1)!.prompt).toContain(next)
  })

  test('revoking the fallback while announcing a switch stops the retry', async () => {
    current = { availableModels: [ordinary, ...allowed], orchestrator: pair }
    const { requests, replies } = await run([], {
      model: ordinary,
      fallbackModel: pair.planner.model,
      reloadOnFallbackNotice: { availableModels: [ordinary] },
    })
    expect(requests.map(r => r.model)).toEqual([ordinary])
    expect(JSON.stringify(replies)).toContain('availableModels')
  })

  test('an allowed mode override resolves one role and replaces the old identity', async () => {
    current = { availableModels: [ordinary, ...allowed], orchestrator: pair }
    for (const viaSkill of [true, false]) {
      const { requests } = await run(viaSkill ? [[skill]] : [], {
        model: ordinary,
        tools: [SkillTool],
        ...(viaSkill
          ? { skillModel: 'orchestrator' }
          : { fallbackModel: 'orchestrator' }),
      })
      expect(requests.map(r => r.model)).toEqual([ordinary, pair.planner.model])
      const target = requests[1]!
      expect(target.prompt).toContain(pair.planner.model)
      expect(target.prompt).not.toContain(ordinary)
      expect(target.tools).not.toContain(handoff.name)
      expect(target.tools).not.toContain(escalate.name)
    }
  })

  test('headless explicit selection checks both defaults before any request', async () => {
    current = { availableModels: allowed }
    const { requests, replies } = await run([[handoff]])
    expect(requests).toHaveLength(0)
    expect(JSON.stringify(replies)).toContain('availableModels')
  })

  test('a permitted saved pair cannot authorize a different live executor', async () => {
    current = { availableModels: allowed, orchestrator: pair }
    const { requests, replies } = await run([[handoff]], {
      config: normalizeOrchestratorConfig({ planner: pair.planner }),
    })
    expect(requests).toHaveLength(0)
    expect(JSON.stringify(replies)).toContain('deepseek-flash')
  })

  test('an OpenAI model override must also be allowed', async () => {
    current = { availableModels: allowed, orchestrator: pair }
    process.env.OPENAI_MODEL = 'other-model'
    const { requests } = await run([[handoff]])
    expect(requests).toHaveLength(0)
  })

  test('deleting the pair on reload cannot enable blocked defaults at handoff', async () => {
    current = { availableModels: allowed, orchestrator: pair }
    const { requests, replies } = await run([[handoff]], {
      reload: { availableModels: allowed },
    })
    expect(requests.map(r => r.model)).toEqual([pair.planner.model])
    expect(JSON.stringify(replies)).toContain('availableModels')
  })

  test('a narrowed allowlist applies before the next request', async () => {
    current = { orchestrator: pair }
    const { requests } = await run([[handoff]], {
      reload: { orchestrator: pair, availableModels: [pair.planner.model] },
    })
    expect(requests.map(r => r.model)).toEqual([pair.planner.model])
  })

  test('an overloaded role cannot fall back to a disallowed model', async () => {
    current = { availableModels: allowed, orchestrator: pair }
    const { requests, replies } = await run([], {
      fallbackModel: 'deepseek-flash',
    })
    expect(requests.map(r => r.model)).toEqual([pair.planner.model])
    expect(JSON.stringify(replies)).toContain('availableModels')
  })

  test('rechecks the actual fallback target if the allowlist changes during a request', async () => {
    // Use an Anthropic Planner so the OpenAI override differs from the primary.
    process.env.OPENAI_MODEL = 'other-model'
    const primary = normalizeOrchestratorConfig({ executor: pair.executor })
    const models = [...allowed, primary.planner.model]
    current = {
      availableModels: [...models, 'other-model'],
      orchestrator: primary,
    }
    const { requests, replies } = await run([], {
      fallbackModel: pair.planner.model,
      reload: { availableModels: models, orchestrator: primary },
    })
    expect(requests.map(r => r.model)).toEqual([primary.planner.model])
    expect(JSON.stringify(replies)).toContain('other-model')
  })

  test('rejects a fallback resolving to the Planner before sending', async () => {
    for (const fallbackModel of ['claude-opus-5-5', 'claude-opus-5-5[1m]']) {
      const { requests, replies } = await run([], { fallbackModel })
      expect(requests).toHaveLength(0)
      expect(JSON.stringify(replies)).toContain('--fallback-model')
    }
  })

  test('rejects aliases that resolve to the same OpenAI override', async () => {
    process.env.OPENAI_MODEL = 'shared-endpoint-model'
    const { requests, replies } = await run([], {
      config: pair,
      fallbackModel: 'deepseek',
    })
    expect(requests).toHaveLength(0)
    expect(JSON.stringify(replies)).toContain('--fallback-model')
  })

  test('identity and cutoff follow the live role after settings reload', async () => {
    const { requests } = await run([[handoff], [escalate]], {
      reload: { orchestrator: pair },
    })
    expect(requests.map(r => r.model)).toEqual([
      'claude-opus-5-5',
      pair.executor.model,
      pair.planner.model,
    ])
    for (const { prompt, model } of requests) {
      expect(prompt.split('You are powered by the model')).toHaveLength(2)
      expect(prompt).toContain(`The exact model ID is ${model}.`)
      expect(prompt.includes('Assistant knowledge cutoff')).toBe(
        model === 'claude-opus-5-5',
      )
    }
  })

  test('uses the actual OpenAI override in the role and identity', async () => {
    process.env.OPENAI_MODEL = 'other-model'
    const { requests } = await run([[handoff]])
    expect(requests[1]!.prompt).toContain(
      'You are powered by the model other-model.',
    )
    expect(requests[1]!.prompt).toContain(
      'You are the Executor model (other-model)',
    )
  })

  for (const target of ['deepseek-flash', 'kimi-k3.1-pro']) {
    test(`effort, identities and live handoff labels follow ${target}`, async () => {
      process.env.OPENAI_MODEL = target
      const config = normalizeOrchestratorConfig({
        planner: { model: pair.planner.model, effort: 'xhigh' },
        executor: { model: pair.executor.model, effort: 'medium' },
      })
      const { requests, notices } = await run([[handoff], [escalate]], {
        config,
      })
      const label = modelConfig.renderModelName(target)
      expect(requests.map(r => r.model)).toEqual([
        config.planner.model,
        config.executor.model,
        config.planner.model,
      ])
      for (const request of requests) {
        expect(request.effortValue).toBe('high')
        expect(request.skipEffortEnvOverride).toBe(true)
        expect(request.prompt).toContain(`The exact model ID is ${target}.`)
        expect(request.prompt).toContain(`model (${label})`)
      }
      expect(notices).toContain(
        `Orchestrator: handed off from ${label} to ${label}`,
      )
      expect(
        notices.some(n =>
          n.includes(`escalated from ${label} back to ${label}`),
        ),
      ).toBe(true)
      expect(config.planner.effort).toBe('xhigh')
      expect(config.executor.effort).toBe('medium')
    })
  }

  test('a distinct fallback is used at most once across later tool batches', async () => {
    const { requests } = await run(
      [[], [{ name: 'Read', input: { file_path: 'absent' } }]],
      {
        fallbackModel: 'deepseek',
      },
    )
    expect(requests.map(r => r.model)).toEqual([
      'claude-opus-5-5',
      'deepseek-flash',
      'deepseek-flash',
    ])
    expect(requests.map(r => r.fallbackModel)).toEqual([
      'deepseek-flash',
      undefined,
      undefined,
    ])
    expect(requests[1]!.tools).not.toContain(handoff.name)
    for (const { prompt } of requests.slice(1)) {
      expect(prompt).not.toContain('Orchestrator Mode')
      expect(prompt).not.toContain('claude-opus-5-5')
      expect(prompt).toContain('The exact model ID is deepseek-flash.')
    }
  })

  test('an Executor matching the fallback cannot retry itself after handoff', async () => {
    const { requests } = await run([[handoff]], {
      fallbackModel: 'deepseek-flash',
      overloadAt: 2,
    })
    expect(requests.map(r => r.fallbackModel)).toEqual([
      'deepseek-flash',
      undefined,
    ])
    expect(requests[1]!.tools).toContain(escalate.name)
  })
})

describe('Orchestrator approval and handoff', () => {
  const enter = { name: 'EnterPlanMode', input: {} }
  const exit = { name: 'ExitPlanMode', input: {} }
  function mockPlanApproval(
    filePath = '/tmp/orchestrator/plan.md',
    plan = 'Revised by the user',
  ): Tool {
    spies.push(
      spyOn(plans, 'getPlanFilePath').mockReturnValue(filePath),
      spyOn(planMode, 'getPlanModeV2AgentCount').mockReturnValue(1),
      spyOn(bootstrap, 'handlePlanModeTransition').mockImplementation(() => {}),
    )
    return {
      ...ExitPlanModeV2Tool,
      async call(_, context) {
        context.setAppState(prev => ({
          ...prev,
          toolPermissionContext: {
            ...prev.toolPermissionContext,
            mode: 'default',
          },
        }))
        return { data: { plan, isAgent: false, filePath } }
      },
    }
  }

  function recordingWriteTool(paths: string[]): Tool {
    return {
      ...FileWriteTool,
      async validateInput() {
        return { result: true }
      },
      async call(input) {
        paths.push(String(input.file_path))
        return { data: 'written' }
      },
      mapToolResultToToolResultBlockParam: (_, id) => ({
        type: 'tool_result',
        tool_use_id: id,
        content: 'written',
      }),
    }
  }

  function setStreaming(streaming: boolean) {
    const config = queryConfig.buildQueryConfig()
    spies.push(
      spyOn(queryConfig, 'buildQueryConfig').mockReturnValue({
        ...config,
        gates: { ...config.gates, streamingToolExecution: streaming },
      }),
    )
  }

  test('a manual plan mode change still requires approval after the last handoff', async () => {
    const read = { name: 'Read', input: { file_path: 'missing' } }
    const { requests } = await run(
      [[handoff], [escalate], [handoff], [enter], [read], [exit]],
      {
        tools: [EnterPlanModeTool, mockPlanApproval(), FileReadTool],
        canUseTool: async (tool, input, context) => {
          if (tool.name === read.name) {
            context.setAppState(prev => ({
              ...prev,
              toolPermissionContext: {
                ...prev.toolPermissionContext,
                mode: 'plan',
              },
            }))
          }
          return { behavior: 'allow', updatedInput: input }
        },
      },
    )
    expect(requests[3]!.tools).not.toContain(enter.name)
    expect(requests[2]!.prompt).not.toContain(enter.name)
    expect(requests[4]!.model).toBe('deepseek-flash')
    expect(requests[5]!.tools).toContain(exit.name)
    expect(requests[5]!.tools).not.toContain(handoff.name)
    expect(requests[6]!.model).toBe('deepseek-flash')
    expect(requests[6]!.prompt).toContain('Revised by the user')
    expect(requests[6]!.tools).not.toContain(escalate.name)
  })

  for (const streaming of [false, true]) {
    test(`model-initiated plan mode pauses the batch and uses the escalation budget (streaming=${streaming})`, async () => {
      setStreaming(streaming)
      const permissions: string[] = []
      const writes: string[] = []
      const write = {
        name: 'Write',
        input: { file_path: 'after', content: 'no' },
      }
      const { requests, notices } = await run(
        [[handoff], [enter, exit, write], [exit], [enter], [escalate]],
        {
          tools: [
            EnterPlanModeTool,
            mockPlanApproval(),
            recordingWriteTool(writes),
          ],
          canUseTool: async (tool, input) => {
            permissions.push(tool.name)
            return { behavior: 'allow', updatedInput: input }
          },
        },
      )
      expect(writes).toEqual([])
      expect(permissions).toEqual([handoff.name, enter.name, exit.name])
      expect(requests[1]!.tools).toContain(enter.name)
      expect(requests[2]!.tools).toContain(exit.name)
      expect(requests[2]!.tools).not.toContain(handoff.name)
      expect(requests[3]!.prompt).toContain('Revised by the user')
      for (const request of requests.slice(3)) {
        expect(request.model).toBe('deepseek-flash')
        expect(request.prompt).toContain('Handoff budget reached')
        expect(request.tools).not.toContain(enter.name)
        expect(request.tools).not.toContain(escalate.name)
      }
      expect(notices.filter(n => n.startsWith('Orchestrator:'))).toHaveLength(3)
    })

    test(`a successful escalation stops later calls in the batch (streaming=${streaming})`, async () => {
      setStreaming(streaming)
      const actions: string[] = []
      const write = recordingWriteTool(actions)
      const action = (file_path: string) => ({
        name: write.name,
        input: { file_path, content: 'test' },
      })
      const rejected = { name: escalate.name, input: { reason: 'deny' } }
      const shell = { name: 'Bash', input: { command: 'pwd' } }
      const permissions: string[] = []
      const { requests } = await run(
        [
          [handoff],
          [{ ...escalate, input: { reason: ' ' } }, action('after-invalid')],
          [rejected, action('after-denied')],
          [
            action('before'),
            escalate,
            shell,
            action('after'),
            action('after-again'),
          ],
          [handoff],
          [action('next-executor')],
        ],
        {
          tools: [write, BashTool],
          canUseTool: async (tool, input) => {
            permissions.push(tool.name)
            if (tool.name === escalate.name && input.reason === 'deny') {
              return {
                behavior: 'deny',
                message: 'Try again',
                decisionReason: { type: 'other', reason: 'test' },
              }
            }
            return { behavior: 'allow', updatedInput: input }
          },
        },
      )
      expect(permissions).not.toContain(shell.name)
      expect(actions).toEqual([
        'after-invalid',
        'after-denied',
        'before',
        'next-executor',
      ])
      const history = requests[4]!.history.flatMap(m =>
        Array.isArray(m.message.content) ? m.message.content : [],
      )
      const calls = history.filter(b => b.type === 'tool_use')
      const results = history.filter(b => b.type === 'tool_result')
      expect(results.map(b => b.tool_use_id)).toEqual(calls.map(b => b.id))
      for (const result of results.slice(-3)) {
        expect(result.is_error).toBe(true)
        expect(result.content).toContain('escalat')
      }
    })
  }

  test('uses the approved plan, summary, reason and attempts in the next phase', async () => {
    const { requests, notices } = await run([[handoff], [escalate]], {
      canUseTool: async tool => ({
        behavior: 'allow',
        updatedInput:
          tool.name === handoff.name
            ? { plan: 'Only inspect README', summary: 'Narrow scope' }
            : { reason: 'Missing README', attempted: 'Checked root' },
      }),
    })
    expect(requests[1]!.prompt).toContain('## Active Plan\nOnly inspect README')
    expect(requests[1]!.prompt).not.toContain(handoff.input.plan)
    expect(requests[2]!.prompt).toContain('Only inspect README')
    const history = requests[2]!.history.flatMap(m =>
      Array.isArray(m.message.content) ? m.message.content : [],
    )
    expect(history).toContainEqual(
      expect.objectContaining({
        type: 'tool_use',
        name: handoff.name,
        input: handoff.input,
      }),
    )
    expect(history).toContainEqual(
      expect.objectContaining({
        type: 'tool_result',
        content: expect.stringContaining('Only inspect README'),
      }),
    )
    expect(notices.join('\n')).toContain('Narrow scope')
    expect(notices.join('\n')).toContain('Missing README')
    expect(
      JSON.stringify(requests[2]!.history.map(m => m.message.content)),
    ).toContain('Checked root')
  })

  test('automatic replanning and fallback retain the final plan and its indentation', async () => {
    const approved = 'Inspect only:\n    docs/\n    README.md'
    const missing = ['a', 'b', 'c'].map(file_path => [
      { name: 'Read', input: { file_path } },
    ])
    const { requests } = await run([[handoff], ...missing], {
      tools: [FileReadTool],
      fallbackModel: pair.planner.model,
      overloadAt: 5,
      canUseTool: async tool =>
        tool.name === handoff.name
          ? { behavior: 'allow', updatedInput: { plan: approved } }
          : {
              behavior: 'deny',
              message: 'missing',
              decisionReason: { type: 'other', reason: 'test' },
            },
    })
    expect(requests).toHaveLength(6)
    expect(requests[4]!.prompt).toContain(approved)
    expect(requests[5]!.model).toBe(pair.planner.model)
    expect(requests[5]!.prompt).not.toContain('Orchestrator Mode')
    const results = requests[5]!.history
      .flatMap(m => (Array.isArray(m.message.content) ? m.message.content : []))
      .filter(b => b.type === 'tool_result')
    expect(results[0]!.content).toContain(approved)
  })

  test('a fallback retains the approved scope after the paired result was compacted away', async () => {
    const approved = 'Only inspect the docs'
    const { requests } = await run([[handoff], [escalate]], {
      fallbackModel: pair.planner.model,
      overloadAt: 3,
      compactAt: 3,
      canUseTool: async (tool, input) => ({
        behavior: 'allow',
        updatedInput: tool.name === handoff.name ? { plan: approved } : input,
      }),
    })
    const fallback = requests[3]!
    expect(fallback.model).toBe(pair.planner.model)
    expect(JSON.stringify(fallback.history)).not.toContain(approved)
    expect(fallback.prompt).toContain(approved)
    expect(fallback.prompt).not.toContain('Orchestrator Mode')
    expect(fallback.tools).not.toContain(handoff.name)
  })

  test.each([
    'raw',
    'updated',
  ])('blank %s control input does not spend a transition', async source => {
    let rewrites = 0
    const blank = (call: Call) => ({
      ...call,
      input:
        call.name === handoff.name ? { plan: '  \n\t' } : { reason: ' \t ' },
    })
    const commands = [handoff, handoff, escalate, escalate, handoff]
    const script = commands.map((call, i) => [
      source === 'raw' && (i === 0 || i === 2) ? blank(call) : call,
    ])
    const { requests, notices } = await run(script, {
      canUseTool: async (tool, input) => ({
        behavior: 'allow',
        updatedInput:
          source === 'updated' && [0, 2].includes(rewrites++)
            ? blank({ name: tool.name, input }).input
            : input,
      }),
    })
    const p = 'claude-opus-5-5'
    const e = 'deepseek-flash'
    expect(requests.map(r => r.model)).toEqual([p, p, e, e, p, e])
    expect(notices.filter(n => n.startsWith('Orchestrator:'))).toHaveLength(3)
    const errors = requests
      .at(-1)!
      .history.flatMap(m =>
        Array.isArray(m.message.content) ? m.message.content : [],
      )
      .filter(b => b.type === 'tool_result' && b.is_error)
    expect(errors).toHaveLength(2)
  })

  test('a hook cannot switch phases with an invalid replacement input', async () => {
    const { requests, notices } = await run([[handoff]], {
      canUseTool: async () => ({
        behavior: 'allow',
        updatedInput: { plan: '' },
      }),
    })
    expect(requests.map(r => r.model)).toEqual([
      'claude-opus-5-5',
      'claude-opus-5-5',
    ])
    expect(notices.join('\n')).not.toContain('handed off')
    expect(requests[1]!.prompt).not.toContain('## Active Plan')
  })

  test('denied handoff keeps the Planner in control', async () => {
    const { requests, notices } = await run([[handoff]], {
      canUseTool: async () => ({
        behavior: 'deny',
        message: 'Review the plan first',
        decisionReason: { type: 'other', reason: 'test' },
      }),
    })
    expect(requests.map(r => r.model)).toEqual([
      'claude-opus-5-5',
      'claude-opus-5-5',
    ])
    expect(notices.join('\n')).not.toContain('handed off')
  })

  test('an approval that clears context starts in execution and is not replayed from history', async () => {
    const approvedPlan = 'Apply the reviewed revision'
    const { requests } = await run([], {
      approvedPlan,
      fallbackModel: 'deepseek',
    })
    expect(requests[0]!.model).toBe('deepseek-flash')
    expect(requests[0]!.prompt).toContain('## Active Plan\n' + approvedPlan)
    expect(requests[0]!.fallbackModel).toBeUndefined()
    const history = [
      {
        ...createUserMessage({ content: approvedPlan }),
        planContent: approvedPlan,
      },
    ]
    const later = await run([], { history })
    expect(later.requests[0]!.model).toBe('claude-opus-5-5')
    expect(later.requests[0]!.prompt).not.toContain(approvedPlan)
  })

  test('native plan mode restricts writes to the plan and waits for exit approval', async () => {
    const path = '/tmp/orchestrator/current-plan.md'
    const writes: string[] = []
    const write = recordingWriteTool(writes)
    const exit = mockPlanApproval(path, 'Approved revision')
    let approvals = 0
    let writeAttempts = 0
    const plan = { name: 'Write', input: { file_path: path, content: 'draft' } }
    const outside = {
      ...plan,
      input: { ...plan.input, file_path: path + '.other' },
    }
    const approve = { name: 'ExitPlanMode', input: {} }
    const { requests } = await run(
      [[outside], [plan], [plan], [handoff], [approve], [approve]],
      {
        planMode: true,
        tools: [write, FileEditTool, exit],
        canUseTool: async (tool, input) => {
          if (tool.name === plan.name && ++writeAttempts === 1) {
            return { behavior: 'allow', updatedInput: outside.input }
          }
          if (tool.name === approve.name && ++approvals === 1) {
            return {
              behavior: 'deny',
              message: 'Not yet',
              decisionReason: { type: 'other', reason: 'test' },
            }
          }
          return { behavior: 'allow', updatedInput: input }
        },
      },
    )
    expect(writes).toEqual([path])
    expect(approvals).toBe(2)
    expect(writeAttempts).toBe(2)
    expect(requests).toHaveLength(7)
    for (const request of requests.slice(0, 6)) {
      expect(request.model).toBe('claude-opus-5-5')
      expect(request.tools).toEqual(['Write', 'Edit', 'ExitPlanMode'])
      expect(request.prompt).not.toContain('control transfers automatically')
    }
    expect(requests[6]!.model).toBe('deepseek-flash')
    expect(requests[6]!.prompt).toContain('## Active Plan\nApproved revision')
  })
})

describe('Orchestrator shared history and subagents', () => {
  test('a fork cannot resolve a disallowed pair from a single-model parent', async () => {
    const model = 'claude-opus-4-8'
    current = { availableModels: [model], orchestrator: pair }
    let parent: ToolUseContext | undefined
    await run([[{ name: 'Read', input: { file_path: 'test.txt' } }]], {
      model,
      tools: [FileReadTool],
      canUseTool: async (_, input, ctx) => {
        parent = ctx
        return { behavior: 'allow', updatedInput: input }
      },
    })
    expect(parent).toBeDefined()
    expect(() =>
      createSubagentContext(parent!, {
        options: { ...parent!.options, mainLoopModel: 'orchestrator' },
      }),
    ).toThrow('availableModels')
    expect(() => getAgentModel('orchestrator', model)).toThrow(
      'availableModels',
    )
    const previous = process.env.CLAUDE_CODE_SUBAGENT_MODEL
    try {
      process.env.CLAUDE_CODE_SUBAGENT_MODEL = 'orchestrator'
      expect(() => getAgentModel(undefined, model)).toThrow('availableModels')
      current = { availableModels: [model, ...allowed], orchestrator: pair }
      expect(getAgentModel(undefined, model)).toBe(pair.planner.model)
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_SUBAGENT_MODEL
      else process.env.CLAUDE_CODE_SUBAGENT_MODEL = previous
    }
  })

  test.each([
    'same',
    'next',
  ])('an inline Skill preserves Executor context in the %s batch', async batch => {
    const children: unknown[] = []
    current = { availableModels: allowed, orchestrator: pair }
    const skill = { name: 'Skill', input: { skill: 'test-note' } }
    const read = {
      name: 'Read',
      input: {
        file_path: fileURLToPath(
          new URL('../../src/tools/BashTool/toolName.ts', import.meta.url),
        ),
      },
    }
    const actions = batch === 'same' ? [[skill, read]] : [[skill], [read]]
    const { requests } = await run([[handoff], ...actions], {
      skillModel: 'claude-opus-5-5',
      tools: [SkillTool, FileReadTool],
      canUseTool: async (tool, input, parent) => {
        if (tool.name === 'Read') {
          children.push({
            fork: createSubagentContext(parent).options.mainLoopModel,
            agent: getAgentModel(undefined, parent),
            effort: parent.getAppState().effortValue,
          })
        }
        return { behavior: 'allow', updatedInput: input }
      },
    })
    expect(requests.map(r => r.model)).toEqual([
      pair.planner.model,
      ...Array(actions.length + 1).fill(pair.executor.model),
    ])
    const history = JSON.stringify(requests.at(-1)!.history)
    expect(history).toContain('Return a note.')
    expect(children).toEqual([
      {
        fork: pair.executor.model,
        agent: pair.executor.model,
        effort: undefined,
      },
    ])
    expect(history).toContain('BASH_TOOL_NAME')
    expect(history).toContain('Whenever you read a file')
  })

  test('file reminders reach the Executor regardless of which role read the file', async () => {
    spies.push(
      spyOn(modelConfig, 'getMainLoopModel').mockReturnValue('claude-opus-5-5'),
    )
    const read = {
      name: 'Read',
      input: {
        file_path: fileURLToPath(
          new URL('../../src/tools/BashTool/toolName.ts', import.meta.url),
        ),
      },
    }
    for (const script of [
      [[read], [handoff]],
      [[handoff], [read]],
    ]) {
      const { requests } = await run(script, { tools: [FileReadTool] })
      expect(requests[2]!.model).toBe('deepseek-flash')
      const history = JSON.stringify(
        requests[2]!.history.map(m => m.message.content),
      )
      expect(history).toContain('BASH_TOOL_NAME')
      expect(history).toContain('Whenever you read a file')
    }
  })

  test('subagents exclude control tools from inherited, exact and refreshed tool sets', async () => {
    const children: ToolUseContext[] = []
    const tools = [
      FileReadTool,
      OrchestratorHandoffTool,
      OrchestratorEscalateTool,
    ]
    const { requests } = await run([[handoff], [escalate]], {
      tools: [FileReadTool],
      canUseTool: async (_, input, parent) => {
        children.push(createSubagentContext(parent))
        children.push(
          createSubagentContext(parent, {
            options: {
              ...parent.options,
              mainLoopModel: pair.executor.model,
              orchestratorEscalation: 'exhausted',
              tools,
              refreshTools: () => tools,
            },
          }),
        )
        return { behavior: 'allow', updatedInput: input }
      },
    })
    expect(children.map(c => c.options.mainLoopModel)).toEqual([
      'claude-opus-5-5',
      pair.executor.model,
      'deepseek-flash',
      pair.executor.model,
    ])
    for (const child of children) {
      expect(child.options.tools.map(t => t.name)).toEqual(['Read'])
      expect(child.options.orchestratorEscalation).toBeUndefined()
      // A fork may inherit the Executor's model and have its own plan mode.
      const state = child.getAppState()
      expect(
        isOrchestratorBatchPaused({
          ...child,
          getAppState: () => ({
            ...state,
            toolPermissionContext: {
              ...state.toolPermissionContext,
              mode: 'plan',
            },
          }),
        }),
      ).toBe(false)
      if (child.options.mainLoopModel === pair.executor.model) {
        expect(child.options.refreshTools?.().map(t => t.name)).toEqual([
          'Read',
        ])
      }
    }
    expect(requests[2]!.tools).toContain(handoff.name)
    expect(tools).toHaveLength(3)
  })
})

describe('Planner tool execution', () => {
  const read = { name: 'Bash', input: { command: 'ls' } }
  const write = { name: 'Bash', input: { command: 'printf mock > marker.txt' } }

  function recordingShell(executed: string[]): Tool {
    return {
      ...BashTool,
      async call(input) {
        executed.push(String(input.command))
        return { data: { stdout: 'ok', stderr: '', interrupted: false } }
      },
    }
  }

  test('allows read-only Bash, blocks authorized writes until handoff', async () => {
    const executed: string[] = []
    const { requests } = await run([[read], [write], [handoff], [write]], {
      tools: [recordingShell(executed)],
    })
    expect(executed).toEqual([read.input.command, write.input.command])
    expect(JSON.stringify(requests[2]!.history)).toContain('read-only')
    expect(requests[4]!.model).toBe('deepseek-flash')
  })

  test('checks the final input after permission approval rewrites the command', async () => {
    const executed: string[] = []
    const { requests } = await run([[read]], {
      tools: [recordingShell(executed)],
      canUseTool: async () => ({
        behavior: 'allow',
        updatedInput: write.input,
      }),
    })
    expect(executed).toEqual([])
    expect(JSON.stringify(requests[1]!.history)).toContain('read-only')
  })

  test('read-only classification still requires user permission', async () => {
    const executed: string[] = []
    const { requests } = await run([[read]], {
      tools: [recordingShell(executed)],
      canUseTool: async () => ({
        behavior: 'deny',
        message: 'Denied by user',
        decisionReason: { type: 'other', reason: 'test' },
      }),
    })
    expect(executed).toEqual([])
    expect(JSON.stringify(requests[1]!.history)).toContain('Denied by user')
  })

  test('a legacy Task alias cannot recover Agent from the global pool', async () => {
    const prompted: string[] = []
    const { requests } = await run(
      [
        [
          {
            name: 'Task',
            input: {
              description: 'Check a file',
              subagent_type: 'general-purpose',
              prompt: 'Check',
            },
          },
        ],
      ],
      {
        canUseTool: async tool => {
          prompted.push(tool.name)
          return {
            behavior: 'deny',
            message: 'denied',
            decisionReason: { type: 'other', reason: 'test' },
          }
        },
      },
    )
    expect(prompted).toEqual([])
    expect(JSON.stringify(requests[1]!.history)).toContain('No such tool')
  })

  test('keeps only read-only MCP tools discoverable and callable during planning', async () => {
    const executed: string[] = []
    function mcp(name: string, readOnly: boolean): Tool {
      return {
        ...recordingShell(executed),
        name,
        isMcp: true,
        inputSchema: z.object({}),
        isReadOnly: () => readOnly,
        async call() {
          executed.push(name)
          return { data: 'ok' }
        },
        mapToolResultToToolResultBlockParam: (_, id) => ({
          type: 'tool_result',
          tool_use_id: id,
          content: 'ok',
        }),
      }
    }
    const read = { name: 'mcp__test__read', input: {} }
    const change = { name: 'mcp__test__change', input: {} }
    const { requests } = await run([[read], [change], [handoff], [change]], {
      tools: [mcp(read.name, true), mcp(change.name, false)],
    })
    expect(requests[0]!.tools).toContain(read.name)
    expect(requests[0]!.tools).not.toContain(change.name)
    expect(requests[3]!.tools).toContain(change.name)
    expect(executed).toEqual([read.name, change.name])
  })
})

describe('Orchestrator tool ID reuse', () => {
  test('a streaming fallback drops abandoned IDs and retains every replacement call', async () => {
    const { requests, streamIds } = await run(
      [
        [
          { name: 'Read', input: { file_path: 'one' } },
          { name: 'Read', input: { file_path: 'two' } },
        ],
      ],
      { streamingFallback: true },
    )
    const body = anthropicMessagesToOpenAI(
      requests[1]!.history,
      asSystemPrompt([]),
    )
    const calls = body.flatMap(m =>
      m.role === 'assistant' ? (m.tool_calls ?? []) : [],
    )
    const ids = calls.map(c => c.id)
    expect(calls).toMatchObject(
      ['one', 'two'].map(file_path => ({
        type: 'function',
        function: { name: 'Read', arguments: JSON.stringify({ file_path }) },
      })),
    )
    expect(new Set([...streamIds, ...ids]).size).toBe(4)
    expect(
      body.flatMap(m => (m.role === 'tool' ? [m.tool_call_id] : [])),
    ).toEqual(ids)
  })

  test('resuming history reserves old IDs and distinguishes calls in the same batch', async () => {
    const first = await run([[handoff], [escalate]])
    const history = first.requests[2]!.history
    const next = await run(
      [
        [
          { name: 'Read', input: { file_path: 'one' } },
          { name: 'Read', input: { file_path: 'two' } },
        ],
      ],
      // A replay of the same persisted events must still be deduplicated.
      { history: [...history, ...history] },
    )
    const ids = [...first.streamIds, ...next.streamIds]
    const body = anthropicMessagesToOpenAI(
      next.requests[1]!.history,
      asSystemPrompt([]),
    )
    expect(new Set(ids).size).toBe(4)
    expect(
      body.flatMap(m => (m.role === 'tool' ? [m.tool_call_id] : [])),
    ).toEqual(ids)
  })

  test('the next OpenAI request retains both calls and the escalation evidence', async () => {
    current = { availableModels: allowed, orchestrator: pair }
    const { requests, streamIds } = await run([[handoff], [escalate]])
    expect(requests.map(r => r.model)).toEqual([...allowed, pair.planner.model])
    const body = anthropicMessagesToOpenAI(
      requests[2]!.history,
      asSystemPrompt([]),
    )
    const calls = body.flatMap(m =>
      m.role === 'assistant' ? (m.tool_calls ?? []) : [],
    )
    const results = body.flatMap(m =>
      m.role === 'tool' ? [m.tool_call_id] : [],
    )
    expect(calls.map(c => c.id)).toEqual(streamIds)
    expect(results).toEqual(streamIds)
    expect(new Set(streamIds).size).toBe(2)
    expect(calls[1]).toMatchObject({
      function: {
        name: escalate.name,
        arguments: JSON.stringify(escalate.input),
      },
    })
  })

  test('all three failed batches survive automatic escalation to Anthropic', async () => {
    const files = ['missing-one', 'missing-two', 'missing-three']
    const { requests } = await run(
      [
        [handoff],
        ...files.map(file_path => [
          { name: 'Read', input: { file_path }, id: 'functions.Read:0' },
        ]),
      ],
      {
        tools: [FileReadTool],
        canUseTool: async (tool, input) =>
          tool.name === 'Read'
            ? {
                behavior: 'deny',
                message: 'unavailable',
                decisionReason: { type: 'other', reason: 'test' },
              }
            : { behavior: 'allow', updatedInput: input },
      },
    )
    expect(requests[4]!.model).toBe('claude-opus-5-5')
    const body = sanitizeToolIdsForAnthropic(requests[4]!.history)
    const blocks = body.flatMap(m =>
      Array.isArray(m.message.content) ? m.message.content : [],
    )
    const calls = blocks.filter(b => b.type === 'tool_use')
    const results = blocks.filter(b => b.type === 'tool_result')
    expect(calls.slice(1).map(b => b.input)).toEqual(
      files.map(file_path => ({ file_path })),
    )
    expect(new Set(calls.map(b => b.id)).size).toBe(4)
    expect(results.map(b => b.tool_use_id)).toEqual(calls.map(b => b.id))
    expect(results.filter(b => b.is_error)).toHaveLength(3)
  })
})
