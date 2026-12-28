import { describe, expect, test } from 'bun:test'
import { SettingsSchema } from '../settings/types.js'
import {
  checkContextSwitchNeedsWarning,
  getContextWindowForModel,
} from '../context.js'
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  ORCHESTRATOR_EXECUTOR_MODELS,
  ORCHESTRATOR_PLANNER_MODELS,
  getOrchestratorEffectiveContextWindow,
  getOrchestratorRoleConfig,
  isOrchestratorModel,
  normalizeOrchestratorConfig,
  orchestratorConfigEquals,
  resolveConcreteModelForOrchestrator,
} from '../orchestrator.js'

describe('orchestrator config helpers', () => {
  test('every pair blocks switching at 90% of the smaller model window', () => {
    for (const planner of ORCHESTRATOR_PLANNER_MODELS) {
      for (const executor of ORCHESTRATOR_EXECUTOR_MODELS) {
        const pair = normalizeOrchestratorConfig({
          planner: { model: planner },
          executor: { model: executor },
        })
        const limit = Math.min(
          getContextWindowForModel(planner),
          getContextWindowForModel(executor),
        )
        const threshold = Math.floor(limit * 0.9)
        const check = (tokens: number) =>
          checkContextSwitchNeedsWarning('orchestrator', tokens, pair)
        expect(check(threshold - 1).needsWarning).toBe(false)
        expect(check(threshold).needsWarning).toBe(true)
        expect(check(limit + 1).message).toContain('/compact')
      }
    }
    expect(
      checkContextSwitchNeedsWarning('orchestrator', null).needsWarning,
    ).toBe(false)
    expect(
      checkContextSwitchNeedsWarning('deepseek-flash', 1_000_000).needsWarning,
    ).toBe(false)
  })

  test('isOrchestratorModel matches sentinel case-insensitively', () => {
    expect(isOrchestratorModel('orchestrator')).toBe(true)
    expect(isOrchestratorModel(' Orchestrator ')).toBe(true)
    expect(isOrchestratorModel('claude-opus-5-5')).toBe(false)
    expect(isOrchestratorModel(null)).toBe(false)
    expect(isOrchestratorModel(undefined)).toBe(false)
  })

  test('normalizeOrchestratorConfig returns defaults when unset', () => {
    const cfg = normalizeOrchestratorConfig(undefined)
    expect(cfg).toEqual(DEFAULT_ORCHESTRATOR_CONFIG)
    expect(cfg.planner).toEqual({ model: 'claude-opus-5-5', effort: 'xhigh' })
    expect(cfg.executor).toEqual({ model: 'deepseek-flash', effort: 'high' })
  })

  test('normalizeOrchestratorConfig falls back invalid models and clamps unsupported effort', () => {
    const cfg = normalizeOrchestratorConfig({
      planner: { model: 'kimi-k3.1-pro', effort: 'xhigh' },
      executor: { model: 'unknown-model', effort: 'medium' },
    })
    expect(cfg.planner).toEqual({ model: 'kimi-k3.1-pro', effort: 'high' })
    expect(cfg.executor).toEqual({ model: 'deepseek-flash', effort: 'high' })
  })

  test('normalizeOrchestratorConfig preserves glm-5.3 xhigh and deepseek max', () => {
    const cfg = normalizeOrchestratorConfig({
      planner: { model: 'gpt-6.3-astra', effort: 'xhigh' },
      executor: { model: 'glm-5.3-flash', effort: 'xhigh' },
    })
    expect(cfg.planner).toEqual({ model: 'gpt-6.3-astra', effort: 'xhigh' })
    expect(cfg.executor).toEqual({ model: 'glm-5.3-flash', effort: 'xhigh' })
  })

  test('getOrchestratorRoleConfig selects planner vs executor by phase', () => {
    expect(
      getOrchestratorRoleConfig(DEFAULT_ORCHESTRATOR_CONFIG, 'planning'),
    ).toEqual(DEFAULT_ORCHESTRATOR_CONFIG.planner)
    expect(
      getOrchestratorRoleConfig(DEFAULT_ORCHESTRATOR_CONFIG, 'executing'),
    ).toEqual(DEFAULT_ORCHESTRATOR_CONFIG.executor)
  })

  test('getOrchestratorEffectiveContextWindow returns minimum of both windows', () => {
    const win = getOrchestratorEffectiveContextWindow(
      DEFAULT_ORCHESTRATOR_CONFIG,
      model => (model === 'claude-opus-5-5' ? 1_000_000 : 200_000),
    )
    expect(win).toBe(200_000)
  })

  test('orchestratorConfigEquals compares values structurally', () => {
    expect(
      orchestratorConfigEquals(DEFAULT_ORCHESTRATOR_CONFIG, {
        planner: { ...DEFAULT_ORCHESTRATOR_CONFIG.planner },
        executor: { ...DEFAULT_ORCHESTRATOR_CONFIG.executor },
      }),
    ).toBe(true)
    expect(
      orchestratorConfigEquals(DEFAULT_ORCHESTRATOR_CONFIG, {
        ...DEFAULT_ORCHESTRATOR_CONFIG,
        executor: { model: 'glm-5.3', effort: 'xhigh' },
      }),
    ).toBe(false)
  })

  test('resolveConcreteModelForOrchestrator resolves sentinel to role model and passes through concrete models', () => {
    expect(
      resolveConcreteModelForOrchestrator(
        'orchestrator',
        DEFAULT_ORCHESTRATOR_CONFIG,
        'planning',
      ),
    ).toBe('claude-opus-5-5')
    expect(
      resolveConcreteModelForOrchestrator(
        'Orchestrator',
        DEFAULT_ORCHESTRATOR_CONFIG,
        'executing',
      ),
    ).toBe('deepseek-flash')
    expect(
      resolveConcreteModelForOrchestrator(
        'gpt-6.3-astra',
        DEFAULT_ORCHESTRATOR_CONFIG,
      ),
    ).toBe('gpt-6.3-astra')
  })

  test('SettingsSchema accepts partial orchestrator config and normalizes missing role', () => {
    const parsed = SettingsSchema().safeParse({
      orchestrator: {
        planner: { model: 'gpt-6.3-astra', effort: 'high' },
      },
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    expect(parsed.data.orchestrator).toEqual({
      planner: { model: 'gpt-6.3-astra', effort: 'high' },
    })
    const normalized = normalizeOrchestratorConfig(parsed.data.orchestrator)
    expect(normalized).toEqual({
      planner: { model: 'gpt-6.3-astra', effort: 'high' },
      executor: DEFAULT_ORCHESTRATOR_CONFIG.executor,
    })
  })
})
