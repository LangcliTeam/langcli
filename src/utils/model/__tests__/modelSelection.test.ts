import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import merge from 'lodash-es/merge.js'
import * as bootstrap from '../../../bootstrap/state.js'
import {
  type AppState,
  getDefaultAppState,
} from '../../../state/AppStateStore.js'
import { onChangeAppState } from '../../../state/onChangeAppState.js'
import { normalizeOrchestratorConfig } from '../../orchestrator.js'
import {
  SETTING_SOURCES,
  type SettingSource,
} from '../../settings/constants.js'
import * as settings from '../../settings/settings.js'
import type { SettingsJson } from '../../settings/types.js'
import * as modelCapabilities from '../modelCapabilities.js'
import { previewOrchestrator, saveModelSelection } from '../modelSelection.js'

const mode = 'orchestrator'
const active = { mainLoopModel: mode, currentContextTokens: null }
const inherited = {
  planner: { model: 'kimi-k3.1-pro' },
  executor: { model: 'glm-5.3', effort: 'max' },
} as const
const edit = { planner: { model: 'gpt-6.3-astra' } }
let layers: Partial<Record<SettingSource, SettingsJson>>
let writes: [SettingSource, SettingsJson][]
let failAt: SettingSource | undefined
const spies: ReturnType<typeof spyOn>[] = []

function snapshot(): settings.SettingsWithSources {
  const sources = SETTING_SOURCES.flatMap(source => {
    const layer = layers[source]
    return layer ? [{ source, settings: layer }] : []
  })
  return {
    effective: merge({}, ...sources.map(s => s.settings)),
    sources,
  }
}

beforeEach(() => {
  layers = { userSettings: { model: mode } }
  writes = []
  failAt = undefined
  spies.push(
    spyOn(modelCapabilities, 'getModelCapability').mockReturnValue(undefined),
    spyOn(settings, 'getSettingsWithSources').mockImplementation(snapshot),
    spyOn(settings, 'getInitialSettings').mockImplementation(
      () => snapshot().effective,
    ),
    spyOn(settings, 'getSettings_DEPRECATED').mockImplementation(
      () => snapshot().effective,
    ),
    spyOn(settings, 'updateSettingsForSource').mockImplementation(
      (source, patch) => {
        writes.push([source, patch])
        if (source === failAt) return { error: new Error('Write failed') }
        layers[source] = merge({}, layers[source], patch)
        if ('model' in patch && patch.model === undefined)
          delete layers[source]!.model
        return { error: null }
      },
    ),
  )
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

describe('Orchestrator model selection', () => {
  test('cannot persist an Orchestrator selection with a context suffix', () => {
    for (const model of ['orchestrator[1m]', ' Orchestrator[2M] ']) {
      expect(saveModelSelection(model, active)).toMatchObject({
        error: expect.stringContaining('context suffix'),
      })
    }
    expect(writes).toEqual([])
  })

  for (const source of [
    'projectSettings',
    'localSettings',
    'flagSettings',
    'policySettings',
  ] as const) {
    test(`confirming an inherited ${source} pair writes nothing`, () => {
      layers[source] = { orchestrator: inherited }
      const saved = saveModelSelection(mode, active, {})
      expect(saved).toMatchObject({
        orchestratorConfig: normalizeOrchestratorConfig(inherited),
      })
      expect(writes).toEqual([])
    })
  }

  for (const source of ['projectSettings', 'localSettings'] as const) {
    test(`round trips the model at ${source} without changing the user preference`, () => {
      layers.userSettings = { model: 'gpt-6.3-astra' }
      layers[source] = { model: 'deepseek-flash', orchestrator: inherited }
      const saved = saveModelSelection(mode, {
        ...active,
        mainLoopModel: 'deepseek-flash',
      })
      expect(saved).toMatchObject({ mainLoopModel: mode })
      const single = saveModelSelection('deepseek', active)
      expect(writes).toEqual([
        [source, { model: mode }],
        [source, { model: 'deepseek' }],
      ])
      expect(layers.userSettings).toEqual({ model: 'gpt-6.3-astra' })
      expect(layers[source]?.orchestrator).toEqual(inherited)
      expect(single).toMatchObject({
        mainLoopModel: 'deepseek',
        settings: { model: 'deepseek' },
      })
    })

    test(`reset at ${source} preserves lower preferences and stays on Auto after restart`, () => {
      layers.userSettings = { model: 'gpt-6.3-astra' }
      layers[source] = { model: mode }
      const saved = saveModelSelection(null, active)
      expect(saved).toMatchObject({ mainLoopModel: null })
      expect(writes).toEqual([[source, { model: 'langrouter/auto' }]])
      expect(layers.userSettings).toEqual({ model: 'gpt-6.3-astra' })
      expect(snapshot().effective.model).toBe('langrouter/auto')
    })

    test(`changes only the Planner in ${source} and re-reads the merged settings`, () => {
      layers[source] = { orchestrator: inherited }
      const saved = saveModelSelection(mode, active, edit)
      expect(writes).toEqual([[source, { orchestrator: edit }]])
      expect(layers.userSettings).toEqual({ model: mode })
      expect(saved).toMatchObject({
        orchestratorConfig: {
          planner: { ...edit.planner, effort: 'xhigh' },
          executor: inherited.executor,
        },
      })
    })
  }

  test('an effort and a model in the same role can have different owners', () => {
    layers.projectSettings = { orchestrator: inherited }
    layers.localSettings = { orchestrator: { planner: { effort: 'low' } } }
    const saved = saveModelSelection(mode, active, {
      planner: { ...edit.planner, effort: 'medium' },
    })
    expect(writes).toEqual([
      ['projectSettings', { orchestrator: edit }],
      ['localSettings', { orchestrator: { planner: { effort: 'medium' } } }],
    ])
    expect(saved).toMatchObject({
      orchestratorConfig: {
        planner: { ...edit.planner, effort: 'medium' },
        executor: inherited.executor,
      },
    })
  })

  test('publishing a project selection or reset never replays the write at user scope', () => {
    layers.userSettings = { model: 'kimi-k3.1-pro' }
    layers.projectSettings = { model: mode }
    spies.push(
      spyOn(bootstrap, 'setMainLoopModelOverride').mockImplementation(() => {}),
      spyOn(settings, 'getSettingsForSource').mockImplementation(
        source => layers[source] ?? null,
      ),
    )
    let state: AppState = { ...getDefaultAppState(), mainLoopModel: mode }
    for (const model of ['deepseek', null]) {
      const saved = saveModelSelection(model, state)
      if ('error' in saved) throw new Error(saved.error)
      const next = { ...state, ...saved }
      onChangeAppState({ oldState: state, newState: next })
      state = next
    }
    expect(writes).toEqual([
      ['projectSettings', { model: 'deepseek' }],
      ['projectSettings', { model: 'langrouter/auto' }],
    ])
    expect(layers.userSettings).toEqual({ model: 'kimi-k3.1-pro' })
  })

  test('switching modes saves the mode at its origin without filling in defaults', () => {
    layers = {
      projectSettings: { model: 'langrouter/auto', orchestrator: inherited },
    }
    saveModelSelection(mode, { ...active, mainLoopModel: 'langrouter/auto' })
    expect(writes).toEqual([['projectSettings', { model: mode }]])
    expect(layers.userSettings).toBeUndefined()
  })

  test('a new preference does not copy a CLI Executor into user settings', () => {
    layers.flagSettings = { orchestrator: { executor: inherited.executor } }
    saveModelSelection(mode, active, edit)
    expect(writes).toEqual([['userSettings', { orchestrator: edit }]])
  })

  test('automatic effort clamps and cycling back to the saved value are not edits', () => {
    const saved = {
      ...inherited,
      executor: { ...inherited.executor, effort: 'xhigh' },
    } as const
    layers.userSettings = { model: mode, orchestrator: saved }
    const next = { executor: { model: 'deepseek-flash' } }
    expect(previewOrchestrator(saved, next).executor.effort).toBe('high')
    saveModelSelection(mode, active, { ...next, planner: inherited.planner })
    expect(writes).toEqual([['userSettings', { orchestrator: next }]])
    expect(layers.userSettings.orchestrator?.executor?.effort).toBe('xhigh')
    expect(
      previewOrchestrator(layers.userSettings.orchestrator, {
        executor: { model: inherited.executor.model },
      }).executor.effort,
    ).toBe('xhigh')
  })

  for (const source of ['flagSettings', 'policySettings'] as const) {
    test(`a model owned by ${source} also blocks leaving the mode or resetting it`, () => {
      layers[source] = { model: mode }
      expect(saveModelSelection('deepseek', active, {}, 'low')).toHaveProperty(
        'error',
      )
      expect(saveModelSelection(null, active)).toHaveProperty('error')
      expect(writes).toEqual([])
    })

    test(`an edit controlled by ${source} blocks the entire save`, () => {
      layers[source] = { orchestrator: { executor: inherited.executor } }
      const saved = saveModelSelection(mode, active, {
        ...edit,
        executor: { effort: 'low' },
      })
      expect(saved).toHaveProperty('error')
      expect(writes).toEqual([])
    })
  }

  test('restores earlier layers if a later write fails', () => {
    layers.projectSettings = { orchestrator: inherited }
    layers.localSettings = { orchestrator: { executor: { effort: 'low' } } }
    const before = structuredClone(layers)
    failAt = 'localSettings'
    const saved = saveModelSelection(mode, active, {
      ...edit,
      executor: { effort: 'medium' },
    })
    expect(saved).toEqual({ error: 'Write failed' })
    expect(writes.map(([source]) => source)).toEqual([
      'projectSettings',
      'localSettings',
      'projectSettings',
    ])
    expect(writes.at(-1)).toEqual([
      'projectSettings',
      { orchestrator: { planner: inherited.planner } },
    ])
    expect(layers).toEqual(before)
  })

  test('reset deletes the only model field and leaves the pair alone', () => {
    layers.userSettings = { model: mode, orchestrator: inherited }
    expect(saveModelSelection(null, active)).toMatchObject({
      mainLoopModel: null,
    })
    expect(writes).toEqual([['userSettings', { model: undefined }]])
    expect(layers.userSettings).toEqual({ orchestrator: inherited })
  })

  test('failure saving a single-model effort rolls back the model at its own source', () => {
    layers.projectSettings = { model: mode }
    layers.localSettings = { effortLevel: 'high' }
    const before = structuredClone(layers)
    failAt = 'localSettings'
    expect(saveModelSelection('deepseek', active, {}, 'low')).toEqual({
      error: 'Write failed',
    })
    expect(writes).toEqual([
      ['projectSettings', { model: 'deepseek' }],
      ['localSettings', { effortLevel: 'low' }],
      ['projectSettings', { model: mode }],
    ])
    expect(layers).toEqual(before)
  })

  test('single-model selection rechecks policy before committing an effort', () => {
    layers.policySettings = { availableModels: [mode] }
    expect(saveModelSelection('deepseek', active, {}, 'low')).toHaveProperty(
      'error',
    )
    expect(writes).toEqual([])
  })

  test('rechecks the latest allowlist and context before writing a single field', () => {
    layers.userSettings = { availableModels: [] }
    expect(saveModelSelection(mode, active, edit)).toHaveProperty('error')
    layers.userSettings = {}
    const blocked = saveModelSelection(
      mode,
      { ...active, currentContextTokens: 200_100 },
      edit,
    )
    expect(blocked).toMatchObject({
      error: expect.stringContaining('/compact'),
    })
    expect(writes).toEqual([])
  })
})
