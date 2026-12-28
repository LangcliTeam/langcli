import {
  getOrchestratorRoleConfig,
  isOrchestratorModel,
  normalizeOrchestratorConfig,
  type OrchestratorConfig,
  type OrchestratorPhase,
} from '../orchestrator.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'
import { isModelAlias, isModelFamilyAlias } from './aliases.js'
import { stripModelContextSuffix } from './configs.js'
import { normalizeModelStringForAPI, parseUserSpecifiedModel } from './model.js'
import { resolveOverriddenModel } from './modelStrings.js'
import { getRequestModelId } from './providers.js'

// Resolve built-in aliases before provider routing, including mixed case and
// window tags. Preserve case and the custom: namespace on all other IDs.
function resolveRequestAlias(model: string): string {
  const base = stripModelContextSuffix(model.trim()).trim().toLowerCase()
  return isModelAlias(base) ? parseUserSpecifiedModel(model) : model
}

/** Orchestrator is selected before routing. It cannot carry a window tag
 * or be selected by an override that would send its name to a provider. */
export function getInvalidModelTargetError(model: string): string | undefined {
  if (isOrchestratorModel(model)) return
  const resolved = resolveRequestAlias(model)
  const id = normalizeModelStringForAPI(resolved)
  if (!model.startsWith('custom:') && isOrchestratorModel(id)) {
    return 'Orchestrator does not accept a context suffix. Use "orchestrator" and configure its models in /model.'
  }
  const target = getRequestModelId(resolved)
  if (
    target !== id &&
    isOrchestratorModel(normalizeModelStringForAPI(target))
  ) {
    return 'A provider model override must name a concrete model. Select "orchestrator" in /model instead.'
  }
}

/**
 * Check if a model belongs to a given family by checking if its name
 * (or resolved name) contains the family identifier.
 */
function modelBelongsToFamily(model: string, family: string): boolean {
  // The moonshot alias resolves to a Kimi ID with no "moonshot" substring.
  if (family === 'moonshot' && model === parseUserSpecifiedModel(family)) {
    return true
  }
  if (model.includes(family)) {
    return true
  }
  // Resolve aliases like "best" → "claude-opus-4-6" to check family membership
  if (isModelAlias(model)) {
    const resolved = parseUserSpecifiedModel(model).toLowerCase()
    return resolved.includes(family)
  }
  return false
}

/**
 * Check if a model name starts with a prefix at a segment boundary.
 * The prefix must match up to the end of the name or a "-" separator.
 * e.g. "claude-opus-4-5" matches "claude-opus-4-5-20251101" but not "claude-opus-4-50".
 */
function prefixMatchesModel(modelName: string, prefix: string): boolean {
  if (!modelName.startsWith(prefix)) {
    return false
  }
  return modelName.length === prefix.length || modelName[prefix.length] === '-'
}

/**
 * Check if a model matches a version-prefix entry in the allowlist.
 * Supports shorthand like "opus-4-5" (mapped to "claude-opus-4-5") and
 * full prefixes like "claude-opus-4-5". Resolves input aliases before matching.
 */
function modelMatchesVersionPrefix(model: string, entry: string): boolean {
  // Resolve the input model to a full name if it's an alias
  const resolvedModel = isModelAlias(model)
    ? parseUserSpecifiedModel(model).toLowerCase()
    : model

  // Try the entry as-is (e.g. "claude-opus-4-5")
  if (prefixMatchesModel(resolvedModel, entry)) {
    return true
  }
  // Try with "claude-" prefix (e.g. "opus-4-5" → "claude-opus-4-5")
  if (
    !entry.startsWith('claude-') &&
    prefixMatchesModel(resolvedModel, `claude-${entry}`)
  ) {
    return true
  }
  return false
}

/**
 * Check if a family alias is narrowed by more specific entries in the allowlist.
 * When the allowlist contains both "opus" and "opus-4-5", the specific entry
 * takes precedence — "opus" alone would be a wildcard, but "opus-4-5" narrows
 * it to only that version.
 */
function familyHasSpecificEntries(
  family: string,
  allowlist: string[],
): boolean {
  for (const entry of allowlist) {
    if (isModelFamilyAlias(entry)) {
      continue
    }
    if (family === 'moonshot' && entry.startsWith('kimi-')) return true
    // Check if entry is a version-qualified variant of this family
    // e.g., "opus-4-5" or "claude-opus-4-5-20251101" for the "opus" family
    // Must match at a segment boundary (followed by '-' or end) to avoid
    // false positives like "opusplan" matching "opus"
    const idx = entry.indexOf(family)
    if (idx === -1) {
      continue
    }
    const afterFamily = idx + family.length
    if (afterFamily === entry.length || entry[afterFamily] === '-') {
      return true
    }
  }
  return false
}

// OPENAI_MODEL can override a model after selection. Check both
// the configured ID and the model that will receive the conversation.
export function getBlockedModelTarget(
  model: string,
  availableModels: readonly string[] | undefined = getSettings_DEPRECATED()
    ?.availableModels,
): string | undefined {
  if (!availableModels) return
  // Window tags are client options. Keep explicitly tagged entries working
  // while also accepting the configured base model.
  const base = stripModelContextSuffix(model.trim())
  if (
    !isAllowedByList(resolveOverriddenModel(model), availableModels) &&
    (base === model ||
      !isAllowedByList(resolveOverriddenModel(base), availableModels))
  ) {
    return model
  }
  const resolved = resolveRequestAlias(model)
  const target = getRequestModelId(resolved)
  if (
    target !== normalizeModelStringForAPI(resolved) &&
    !isAllowedByList(resolveOverriddenModel(target), availableModels)
  ) {
    return target
  }
}

// Session overrides and reloads can make the actual pair different from the
// saved Orchestrator selection.
export function getOrchestratorModelError(
  config: OrchestratorConfig,
  availableModels = getSettings_DEPRECATED()?.availableModels,
): string | undefined {
  for (const role of ['planner', 'executor'] as const) {
    const error = getInvalidModelTargetError(config[role].model)
    if (error) return error
    if (!availableModels) continue
    const blocked = getBlockedModelTarget(config[role].model, availableModels)
    if (blocked !== undefined) {
      return `Orchestrator ${role} model "${blocked}" is not allowed by availableModels. Choose an allowed pair in /model or update your orchestrator settings.`
    }
  }
}

/** Guard requests that resolve the mode outside the main query loop. */
export function resolveAllowedOrchestratorModel(
  model: string,
  config: SettingsJson['orchestrator'],
  phase: OrchestratorPhase = 'planning',
): string {
  if (!isOrchestratorModel(model)) {
    const error = getInvalidModelTargetError(model)
    if (error) throw new Error(error)
    return model
  }
  const pair = normalizeOrchestratorConfig(config)
  const error = getOrchestratorModelError(pair)
  if (error) throw new Error(error)
  return getOrchestratorRoleConfig(pair, phase).model
}

/**
 * Check if a model is allowed by the availableModels allowlist in settings.
 * If availableModels is not set, all models are allowed.
 *
 * Matching tiers:
 * 1. Family aliases ("opus", "sonnet", "haiku") — wildcard for the entire family,
 *    UNLESS more specific entries for that family also exist (e.g., "opus-4-5").
 *    In that case, the family wildcard is ignored and only the specific entries apply.
 * 2. Version prefixes ("opus-4-5", "claude-opus-4-5") — any build of that version
 * 3. Full model IDs ("claude-opus-4-5-20251101") — exact match only
 */
export function isModelAllowed(model: string): boolean {
  const settings = getSettings_DEPRECATED() || {}
  const { availableModels } = settings
  if (!availableModels) {
    return true // No restrictions
  }
  if (availableModels.length === 0) {
    return false // Empty allowlist blocks all user-specified models
  }

  const resolvedModel = resolveOverriddenModel(model)
  if (isOrchestratorModel(resolvedModel)) {
    const config = normalizeOrchestratorConfig(settings.orchestrator)
    return !getOrchestratorModelError(config, availableModels)
  }
  return getBlockedModelTarget(model, availableModels) === undefined
}

// A tagged family alias selects one model. Keep its tag when comparing the
// picker input with the concrete ID that reaches the query loop.
function normalizeAllowlistId(model: string): string {
  const id = model.trim().toLowerCase()
  const base = stripModelContextSuffix(id)
  if (base === id || !isModelAlias(base)) return id
  return parseUserSpecifiedModel(base).toLowerCase() + id.slice(base.length)
}

function isAllowedByList(
  model: string,
  availableModels: readonly string[],
): boolean {
  const normalizedModel = normalizeAllowlistId(model)
  const normalizedAllowlist = availableModels.map(normalizeAllowlistId)

  // Direct match (alias-to-alias or full-name-to-full-name)
  // Skip family aliases that have been narrowed by specific entries —
  // e.g., "opus" in ["opus", "opus-4-5"] should NOT directly match,
  // because the admin intends to restrict to opus 4.5 only.
  if (normalizedAllowlist.includes(normalizedModel)) {
    if (
      !isModelFamilyAlias(normalizedModel) ||
      !familyHasSpecificEntries(normalizedModel, normalizedAllowlist)
    ) {
      return true
    }
  }

  // Family-level aliases in the allowlist match any model in that family,
  // but only if no more specific entries exist for that family.
  // e.g., ["opus"] allows all opus, but ["opus", "opus-4-5"] only allows opus 4.5.
  for (const entry of normalizedAllowlist) {
    if (
      isModelFamilyAlias(entry) &&
      !familyHasSpecificEntries(entry, normalizedAllowlist) &&
      modelBelongsToFamily(normalizedModel, entry)
    ) {
      return true
    }
  }

  // For non-family entries, do bidirectional alias resolution
  // If model is an alias, resolve it and check if the resolved name is in the list
  if (isModelAlias(normalizedModel)) {
    const resolved = parseUserSpecifiedModel(normalizedModel).toLowerCase()
    if (normalizedAllowlist.includes(resolved)) {
      return true
    }
  }

  // If any non-family alias in the allowlist resolves to the input model
  for (const entry of normalizedAllowlist) {
    if (!isModelFamilyAlias(entry) && isModelAlias(entry)) {
      const resolved = parseUserSpecifiedModel(entry).toLowerCase()
      if (resolved === normalizedModel) {
        return true
      }
    }
  }

  // Version-prefix matching: "opus-4-5" or "claude-opus-4-5" matches
  // "claude-opus-4-5-20251101" at a segment boundary
  for (const entry of normalizedAllowlist) {
    if (!isModelFamilyAlias(entry) && !isModelAlias(entry)) {
      if (modelMatchesVersionPrefix(normalizedModel, entry)) {
        return true
      }
    }
  }

  return false
}
