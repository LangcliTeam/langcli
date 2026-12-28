import {
  clampEffortToSupported,
  type EffortLevel,
  isEffortLevel,
} from './effort.js'
import {
  CLAUDE_OPUS_5_CONFIG,
  DEEPSEEK_V4_FLASH_CONFIG,
  GLM_5_3_CONFIG,
  GLM_5_3_FLASH_CONFIG,
  GPT_63_ASTRA_CONFIG,
  MOONSHOT_KIMI_K3_1_CONFIG,
} from './model/configs.js'

export const ORCHESTRATOR_MODEL_ID = 'orchestrator' as const

export type OrchestratorPhase = 'planning' | 'executing'

export type OrchestratorRoleConfig = {
  model: string
  effort: EffortLevel
}

export type OrchestratorConfig = {
  planner: OrchestratorRoleConfig
  executor: OrchestratorRoleConfig
}

export const ORCHESTRATOR_PLANNER_MODELS = [
  CLAUDE_OPUS_5_CONFIG,
  GPT_63_ASTRA_CONFIG,
  MOONSHOT_KIMI_K3_1_CONFIG,
] as const

export const ORCHESTRATOR_EXECUTOR_MODELS = [
  DEEPSEEK_V4_FLASH_CONFIG,
  GLM_5_3_FLASH_CONFIG,
  GLM_5_3_CONFIG,
] as const

export const DEFAULT_ORCHESTRATOR_CONFIG: OrchestratorConfig = {
  planner: {
    model: CLAUDE_OPUS_5_CONFIG,
    effort: 'xhigh',
  },
  executor: {
    model: DEEPSEEK_V4_FLASH_CONFIG,
    effort: 'high',
  },
}

export const ORCHESTRATOR_MAX_HANDOFFS = 4
export const ORCHESTRATOR_MAX_CONSECUTIVE_TOOL_ERRORS = 3

// Going back to the Planner must leave room for a return to the Executor.
export function canEscalateOrchestrator(
  handoffCount: number,
  maxHandoffs = ORCHESTRATOR_MAX_HANDOFFS,
): boolean {
  return handoffCount < maxHandoffs - 1
}

export function isOrchestratorModel(
  model: string | null | undefined,
): boolean {
  if (!model) return false
  return model.trim().toLowerCase() === ORCHESTRATOR_MODEL_ID
}

function normalizeRoleConfig(
  raw: Partial<OrchestratorRoleConfig> | undefined,
  allowedModels: readonly string[],
  fallback: OrchestratorRoleConfig,
): OrchestratorRoleConfig {
  const model =
    raw?.model && allowedModels.includes(raw.model)
      ? raw.model
      : fallback.model
  const rawEffort =
    typeof raw?.effort === 'string' && isEffortLevel(raw.effort)
      ? raw.effort
      : fallback.effort
  const effort = clampEffortToSupported(model, rawEffort)
  return { model, effort }
}

export function normalizeOrchestratorConfig(
  raw?: {
    planner?: Partial<OrchestratorRoleConfig>
    executor?: Partial<OrchestratorRoleConfig>
  } | null,
): OrchestratorConfig {
  return {
    planner: normalizeRoleConfig(
      raw?.planner,
      ORCHESTRATOR_PLANNER_MODELS,
      DEFAULT_ORCHESTRATOR_CONFIG.planner,
    ),
    executor: normalizeRoleConfig(
      raw?.executor,
      ORCHESTRATOR_EXECUTOR_MODELS,
      DEFAULT_ORCHESTRATOR_CONFIG.executor,
    ),
  }
}

export function getOrchestratorRoleConfig(
  config: OrchestratorConfig,
  phase: OrchestratorPhase,
): OrchestratorRoleConfig {
  return phase === 'planning' ? config.planner : config.executor
}

/**
 * Resolve the Orchestrator sentinel model ID to a concrete role model
 * (defaulting to the Planner model) for compaction, subagent inheritance,
 * and system-prompt assembly.
 */
export function resolveConcreteModelForOrchestrator(
  model: string,
  config?: {
    planner?: Partial<OrchestratorRoleConfig>
    executor?: Partial<OrchestratorRoleConfig>
  } | null,
  phase: OrchestratorPhase = 'planning',
): string {
  if (!isOrchestratorModel(model)) {
    return model
  }
  const normalized = normalizeOrchestratorConfig(config)
  return getOrchestratorRoleConfig(normalized, phase).model
}

export function getOrchestratorEffectiveContextWindow(
  config: OrchestratorConfig,
  getWindow: (model: string) => number,
): number {
  return Math.min(
    getWindow(config.planner.model),
    getWindow(config.executor.model),
  )
}

export function orchestratorConfigEquals(
  a: OrchestratorConfig,
  b: OrchestratorConfig,
): boolean {
  return (
    a.planner.model === b.planner.model &&
    a.planner.effort === b.planner.effort &&
    a.executor.model === b.executor.model &&
    a.executor.effort === b.executor.effort
  )
}
