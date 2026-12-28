import type { AppState } from '../../state/AppStateStore.js'
import { checkContextSwitchNeedsWarning } from '../context.js'
import type { EffortLevel } from '../effort.js'
import {
  isOrchestratorModel,
  normalizeOrchestratorConfig,
  ORCHESTRATOR_MODEL_ID,
  type OrchestratorConfig,
} from '../orchestrator.js'
import {
  isSettingSourceEnabled,
  type SettingSource,
} from '../settings/constants.js'
import {
  getInitialSettings,
  getSettingsWithSources,
  type SettingsWithSources,
  updateSettingsForSource,
} from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'
import { LANGROUTER_AUTO_CONFIG } from './configs.js'
import {
  getBlockedModelTarget,
  getInvalidModelTargetError,
  getOrchestratorModelError,
} from './modelAllowlist.js'

export type OrchestratorEdits = NonNullable<SettingsJson['orchestrator']>

export type ModelSelectionDraft = {
  model: string | null
  effort?: EffortLevel
  orchestrator?: OrchestratorEdits
}

/** Normalize for display and dispatch only. Defaults and clamped efforts
 * are not edits, so they must never be copied back to a settings file. */
export function previewOrchestrator(
  saved: SettingsJson['orchestrator'],
  edits: OrchestratorEdits,
): OrchestratorConfig {
  return normalizeOrchestratorConfig({
    planner: { ...saved?.planner, ...edits.planner },
    executor: { ...saved?.executor, ...edits.executor },
  })
}

type Selection = {
  mainLoopModel: string | null
  mainLoopModelForSession: null
  effortValue?: EffortLevel
  orchestratorConfig?: OrchestratorConfig
  settings: SettingsJson
}

/** All picker entry points validate the effective pair before writing.
 * Return the state to publish only after every affected layer was saved. */
export function saveModelSelection(
  model: string | null,
  state: Pick<AppState, 'mainLoopModel' | 'currentContextTokens'>,
  edits: OrchestratorEdits = {},
  effort?: EffortLevel,
): Selection | { error: string } {
  const snapshot = getSettingsWithSources()
  const { effective } = snapshot
  const config = isOrchestratorModel(model)
    ? previewOrchestrator(effective.orchestrator, edits)
    : undefined
  if (config) {
    const blocked = getOrchestratorModelError(config, effective.availableModels)
    if (blocked) return { error: blocked }
  } else if (model) {
    const error = getInvalidModelTargetError(model)
    if (error) return { error }
    const blocked = getBlockedModelTarget(model, effective.availableModels)
    if (blocked !== undefined) {
      return { error: `Model "${blocked}" is not allowed by availableModels.` }
    }
  }
  if (model) {
    const warning = checkContextSwitchNeedsWarning(
      model,
      state.currentContextTokens,
      config,
    )
    if (warning.needsWarning && warning.message)
      return { error: warning.message }
  }
  const nextModel = config ? ORCHESTRATOR_MODEL_ID : model
  const error = saveEdits(
    snapshot,
    { model: nextModel, effort, orchestrator: edits },
    config,
    config
      ? !isOrchestratorModel(state.mainLoopModel)
      : state.mainLoopModel !== nextModel,
  )
  if (error) return { error }

  const settings = getInitialSettings()
  return {
    mainLoopModel: nextModel,
    mainLoopModelForSession: null,
    settings,
    ...(config
      ? {
          orchestratorConfig: normalizeOrchestratorConfig(
            settings.orchestrator,
          ),
        }
      : effort !== undefined
        ? { effortValue: effort }
        : {}),
  }
}

type LayerChange = { patch: SettingsJson; restore: SettingsJson }

function saveEdits(
  { effective, sources }: SettingsWithSources,
  { model, effort, orchestrator: edits = {} }: ModelSelectionDraft,
  config: OrchestratorConfig | undefined,
  switchingModel: boolean,
): string | undefined {
  // Look up each leaf independently. For example, a local effort can override
  // a project model without taking ownership of the model itself.
  const writes = new Map<SettingSource, LayerChange>()
  function changeFor(hasField: (s: SettingsJson) => boolean): LayerChange {
    const owner =
      sources.findLast(s => hasField(s.settings))?.source ?? 'userSettings'
    const change = writes.get(owner) ?? { patch: {}, restore: {} }
    writes.set(owner, change)
    return change
  }

  if (switchingModel && model !== (effective.model ?? null)) {
    const { patch, restore } = changeFor(s => s.model !== undefined)
    // Reset normally removes the field. If that would reveal a different
    // lower-layer preference, keep Auto explicit at the current source.
    const inherited = sources.filter(s => s.settings.model !== undefined).at(-2)
      ?.settings.model
    patch.model =
      model ??
      (inherited && inherited !== LANGROUTER_AUTO_CONFIG
        ? LANGROUTER_AUTO_CONFIG
        : undefined)
    restore.model = effective.model
  }

  if (!config) {
    if (effort !== undefined && effort !== effective.effortLevel) {
      const { patch, restore } = changeFor(s => s.effortLevel !== undefined)
      patch.effortLevel = effort
      restore.effortLevel = effective.effortLevel
    }
    return commitWrites(writes)
  }

  const saved = normalizeOrchestratorConfig(effective.orchestrator)
  for (const role of ['planner', 'executor'] as const) {
    if (!edits[role]) continue
    // An effort is only an edit if it differs from the inherited value
    // after clamping for the newly selected model.
    const inherited = previewOrchestrator(effective.orchestrator, {
      [role]: { model: config[role].model },
    })
    for (const field of ['model', 'effort'] as const) {
      const baseline = field === 'model' ? saved : inherited
      const value = config[role][field]
      if (edits[role][field] === undefined || value === baseline[role][field])
        continue
      const { patch, restore } = changeFor(
        s => s.orchestrator?.[role]?.[field] !== undefined,
      )
      const update = (patch.orchestrator ??= {})
      const original = (restore.orchestrator ??= {})
      update[role] = { ...update[role], [field]: value }
      original[role] = {
        ...original[role],
        [field]: effective.orchestrator?.[role]?.[field],
      }
    }
  }

  return commitWrites(writes)
}

function commitWrites(
  writes: Map<SettingSource, LayerChange>,
): string | undefined {
  if (writes.has('flagSettings')) {
    return 'This selection is set by --settings. Change that override first.'
  }
  if (writes.has('policySettings')) {
    return 'This selection is controlled by managed settings.'
  }
  if (writes.has('userSettings') && !isSettingSourceEnabled('userSettings')) {
    return 'User settings are disabled by --setting-sources.'
  }

  // New keys go to the user layer last. If a later write fails, restore
  // only the fields we changed, leaving unrelated preferences untouched.
  const undo: (() => Error | null)[] = []
  for (const source of [
    'projectSettings',
    'localSettings',
    'userSettings',
  ] as const) {
    const change = writes.get(source)
    if (!change) continue
    const { error } = updateSettingsForSource(source, change.patch)
    if (error) {
      const errors = [error.message]
      for (const rollback of undo.reverse()) {
        const failure = rollback()
        if (failure) errors.push(failure.message)
      }
      return errors.join('\n')
    }
    undo.push(() => updateSettingsForSource(source, change.restore).error)
  }
}
