import { isOrchestratorModel } from '../orchestrator.js'
import { asSystemPrompt, type SystemPrompt } from '../systemPromptType.js'
import { isUndercover } from '../undercover.js'
import {
  getCanonicalName,
  getMarketingNameForModel,
  renderModelName,
} from './model.js'
import { getRequestModelId } from './providers.js'

/** Live labels follow provider overrides. Pickers keep the configured model. */
export function getRequestModelLabel(model: string): string {
  return renderModelName(getRequestModelId(model))
}

/** Keep the identity and cutoff together, outside the cached environment.
 * The Orchestrator sentinel has no identity until query() selects a role.
 */
export function getModelIdentitySection(model: string): string | null {
  if (isOrchestratorModel(model)) return null
  if (process.env.USER_TYPE === 'ant' && isUndercover()) return null

  const modelId = getRequestModelId(model)
  const name = getMarketingNameForModel(modelId)
  const description = name
    ? `You are powered by the model named ${name}. The exact model ID is ${modelId}.`
    : `You are powered by the model ${modelId}.`
  const cutoff = getKnowledgeCutoff(modelId)
  return cutoff
    ? `${description}\n\nAssistant knowledge cutoff is ${cutoff}.`
    : description
}

/** A slash command, inline Skill or fallback can select a model after prompt
 * construction. Only replace the section we generated. Orchestrator adds
 * its own identity later, once the active role is known. */
export function replaceModelIdentitySection(
  prompt: readonly string[],
  initialModel: string,
  model: string,
): SystemPrompt {
  if (initialModel === model) return asSystemPrompt(prompt)
  const original = getModelIdentitySection(initialModel)
  const index = original ? prompt.indexOf(original) : -1
  if (index === -1) return asSystemPrompt(prompt)
  const replacement = getModelIdentitySection(model)
  const updated = [...prompt]
  if (replacement) updated[index] = replacement
  else updated.splice(index, 1)
  return asSystemPrompt(updated)
}

// @[MODEL LAUNCH]: Add a knowledge cutoff date for the new model.
function getKnowledgeCutoff(modelId: string): string | null {
  const canonical = getCanonicalName(modelId)
  if (canonical.includes('claude-opus-5-5')) {
    return 'Sep 2026'
  } else if (canonical.includes('claude-sonnet-4-6')) {
    return 'August 2025'
  } else if (canonical.includes('claude-opus-4-8')) {
    return 'January 2026'
  } else if (canonical.includes('claude-opus-4-5')) {
    return 'May 2025'
  } else if (canonical.includes('claude-haiku-4')) {
    return 'February 2025'
  } else if (
    canonical.includes('claude-opus-4') ||
    canonical.includes('claude-sonnet-4')
  ) {
    return 'January 2025'
  }
  return null
}
