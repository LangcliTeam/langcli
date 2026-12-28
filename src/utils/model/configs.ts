import type { ModelName } from './model.js'

export type ModelConfig = string

export const LANGROUTER_AUTO_CONFIG = 'langrouter/auto' as const satisfies ModelConfig
export const LANGROUTER_AUTO_FREE_CONFIG = 'langrouter/auto-free' as const satisfies ModelConfig

export const DEEPSEEK_V4_FLASH_CONFIG = 'deepseek-flash' as const satisfies ModelConfig

export const DEEPSEEK_V4_PRO_CONFIG = 'deepseek-v4-pro' as const satisfies ModelConfig

export const MOONSHOT_KIMI_K2_5_CONFIG = 'kimi-k2.5' as const satisfies ModelConfig

export const MINIMAX_M3_CONFIG = 'minimax-m3' as const satisfies ModelConfig

export const CLAUDE_OPUS_4_CONFIG = 'claude-opus-4-8' as const satisfies ModelConfig
export const CLAUDE_OPUS_5_CONFIG = 'claude-opus-5-5' as const satisfies ModelConfig
export const CLAUDE_OPUS_CONFIG = CLAUDE_OPUS_5_CONFIG;

export const GLM_5_3_CONFIG = 'glm-5.3' as const satisfies ModelConfig
export const GLM_5_3_FLASH_CONFIG = 'glm-5.3-flash' as const satisfies ModelConfig

export const GPT_63_ASTRA_CONFIG = 'gpt-6.3-astra' as const satisfies ModelConfig
export const GPT_6_2_CONFIG = 'gpt-6.2-sol' as const satisfies ModelConfig

export const MOONSHOT_KIMI_K3_1_CONFIG = 'kimi-k3.1-pro' as const satisfies ModelConfig

export const RING_2_6_1T_CONFIG = 'ring-2.6-1t' as const satisfies ModelConfig

export const MIMO_2_6_PRO_CONFIG = 'mimo-v2.6-pro' as const satisfies ModelConfig

export const MIMO_2_6_FLASH_CONFIG = 'mimo-v2.6-flash' as const satisfies ModelConfig

export const ALL_MODEL_CONFIGS = {
  langrouterAuto: LANGROUTER_AUTO_CONFIG,
  langrouterAutoFree: LANGROUTER_AUTO_FREE_CONFIG,
  deepseekFlash: DEEPSEEK_V4_FLASH_CONFIG,
  deepseekThink: DEEPSEEK_V4_PRO_CONFIG,
  moonshot: MOONSHOT_KIMI_K2_5_CONFIG,
  minimax: MINIMAX_M3_CONFIG,
  claudeOpus4: CLAUDE_OPUS_4_CONFIG,
  claudeOpus5: CLAUDE_OPUS_5_CONFIG,
  glm53: GLM_5_3_CONFIG,
  glm53Flash: GLM_5_3_FLASH_CONFIG,
  gpt63Astra: GPT_63_ASTRA_CONFIG,
  gpt62Sol: GPT_6_2_CONFIG,
  moonshot31: MOONSHOT_KIMI_K3_1_CONFIG,
  ring261T: RING_2_6_1T_CONFIG,
  mimo26Pro: MIMO_2_6_PRO_CONFIG,
  mimo25Flash: MIMO_2_6_FLASH_CONFIG,
} as const satisfies Record<string, ModelConfig>

export type ModelKey = keyof typeof ALL_MODEL_CONFIGS

export type CanonicalModelId = (typeof ALL_MODEL_CONFIGS)[ModelKey]

export const CANONICAL_MODEL_IDS = Object.values(ALL_MODEL_CONFIGS) as [
  CanonicalModelId,
  ...CanonicalModelId[],
]

export const CANONICAL_ID_TO_KEY: Record<CanonicalModelId, ModelKey> =
  Object.fromEntries(
    (Object.entries(ALL_MODEL_CONFIGS) as [ModelKey, ModelConfig][]).map(
      ([key, cfg]) => [cfg, key],
    ),
  ) as Record<CanonicalModelId, ModelKey>

export const CANONICAL_ID_TO_PROTOCOL: Record<CanonicalModelId, string> =
  Object.fromEntries(
    (Object.entries(ALL_MODEL_CONFIGS) as [ModelKey, ModelConfig][]).map(
      ([key, cfg]) => {
        const protocol = cfg.includes("claude") ? "anthropic" : "openai"
        return [cfg, protocol]
      },
    ),
  ) as Record<CanonicalModelId, string>

// Window tags describe client context limits, not the upstream model ID.
// Keep the custom: namespace to avoid treating a user provider as a built-in.
export function stripModelContextSuffix(model: string): string {
  return model.replace(/\[[12]m\]$/i, '')
}

export function getBuiltInModelProtocol(model: string): string | undefined {
  const id = stripModelContextSuffix(model)
  return Object.hasOwn(CANONICAL_ID_TO_PROTOCOL, id)
    ? CANONICAL_ID_TO_PROTOCOL[id as CanonicalModelId]
    : undefined
}

export function isBuiltInOpenAIModel(model: string): boolean {
  return getBuiltInModelProtocol(model) === 'openai'
}
