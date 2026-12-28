import capitalize from 'lodash-es/capitalize.js'
import * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useExitOnCtrlCDWithKeybindings } from 'src/hooks/useExitOnCtrlCDWithKeybindings.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  FAST_MODE_MODEL_DISPLAY,
  isFastModeAvailable,
  isFastModeCooldown,
  isFastModeEnabled,
} from 'src/utils/fastMode.js'
import { Box, Text, useInput } from '../ink.js'
import { useKeybindings } from '../keybindings/useKeybinding.js'
import { useAppState } from '../state/AppState.js'
import {
  clampEffortToSupported,
  convertEffortValueToLevel,
  type EffortLevel,
  getDefaultEffortForModel,
  getSupportedEffortLevels,
  modelSupportsEffort,
} from '../utils/effort.js'
import {
  getDefaultMainLoopModel,
  type ModelSetting,
  modelDisplayString,
  parseUserSpecifiedModel,
  renderModelName,
} from '../utils/model/model.js'
import { getModelOptions } from '../utils/model/modelOptions.js'
import {
  type OrchestratorEdits,
  previewOrchestrator,
} from '../utils/model/modelSelection.js'
import { getBlockedModelTarget } from '../utils/model/modelAllowlist.js'
import {
  isOrchestratorModel,
  ORCHESTRATOR_EXECUTOR_MODELS,
  ORCHESTRATOR_MODEL_ID,
  ORCHESTRATOR_PLANNER_MODELS,
  type OrchestratorConfig,
} from '../utils/orchestrator.js'
import { ConfigurableShortcutHint } from './ConfigurableShortcutHint.js'
import { Select } from './CustomSelect/index.js'
import { Byline } from './design-system/Byline.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { Pane } from './design-system/Pane.js'
import { effortLevelToSymbol } from './EffortIndicator.js'
import { EffortSlider } from './EffortSlider.js'

export type Props = {
  initial: string | null
  /** A single-model effort already edited in the surrounding dialog. */
  initialEffort?: EffortLevel
  initialOrchestratorEdits?: OrchestratorEdits
  sessionModel?: ModelSetting
  onSelect: (
    model: string | null,
    effort: EffortLevel | undefined,
    orchestratorEdits?: OrchestratorEdits,
  ) => void
  onCancel?: () => void
  isStandaloneCommand?: boolean
  showFastModeNotice?: boolean
  /** Overrides the dim header line below "Select model". */
  headerText?: string
  /** Whether to show the Orchestrator option and inline Planner/Executor panel. */
  allowOrchestrator?: boolean
  /** Notifies parent when focus enters or leaves the inline Orchestrator panel. */
  onInlinePanelActiveChange?: (active: boolean) => void
}

type OrchestratorField =
  | 'plannerModel'
  | 'plannerEffort'
  | 'executorModel'
  | 'executorEffort'
type FocusZone = 'list' | OrchestratorField

const ORCHESTRATOR_FIELDS: readonly OrchestratorField[] = [
  'plannerModel',
  'plannerEffort',
  'executorModel',
  'executorEffort',
]

const NO_PREFERENCE = '__NO_PREFERENCE__'

export function ModelPicker({
  initial,
  initialEffort,
  initialOrchestratorEdits,
  sessionModel,
  onSelect,
  onCancel,
  isStandaloneCommand,
  showFastModeNotice,
  headerText,
  allowOrchestrator = true,
  onInlinePanelActiveChange,
}: Props): React.ReactNode {
  const exitState = useExitOnCtrlCDWithKeybindings()
  const { columns } = useTerminalSize()
  const maxVisible = 10

  const initialValue =
    initial === null
      ? NO_PREFERENCE
      : isOrchestratorModel(initial)
        ? ORCHESTRATOR_MODEL_ID
        : initial
  const [focusedValue, setFocusedValue] = useState<string | undefined>(
    initialValue,
  )
  const [focusZone, setFocusZone] = useState<FocusZone>('list')

  const isFastMode = useAppState(s =>
    isFastModeEnabled() ? s.fastMode : false,
  )
  const savedOrchestrator = useAppState(s => s.settings.orchestrator)
  const availableModels = useAppState(s => s.settings.availableModels)
  const allowedPlannerModels = useMemo(
    () =>
      ORCHESTRATOR_PLANNER_MODELS.filter(
        m => getBlockedModelTarget(m, availableModels) === undefined,
      ),
    [availableModels],
  )
  const allowedExecutorModels = useMemo(
    () =>
      ORCHESTRATOR_EXECUTOR_MODELS.filter(
        m => getBlockedModelTarget(m, availableModels) === undefined,
      ),
    [availableModels],
  )
  const canShowOrchestrator =
    allowOrchestrator &&
    allowedPlannerModels.length > 0 &&
    allowedExecutorModels.length > 0
  // Keep only user edits in the draft. Untouched fields follow settings
  // reloads, and switching models never persists an automatic effort clamp.
  const [edits, setEdits] = useState<OrchestratorEdits>(
    initialOrchestratorEdits ?? {},
  )
  const constrainDraft = useCallback((draft: OrchestratorEdits) => {
    const current = previewOrchestrator(savedOrchestrator, draft)
    const constrained = { ...draft }
    for (const [role, allowed] of [
      ['planner', allowedPlannerModels],
      ['executor', allowedExecutorModels],
    ] as const) {
      if (allowed[0] && !allowed.some(m => m === current[role].model)) {
        constrained[role] = { ...draft[role], model: allowed[0] }
      }
    }
    return constrained
  }, [savedOrchestrator, allowedPlannerModels, allowedExecutorModels])
  const selection = useMemo(() => constrainDraft(edits), [edits, constrainDraft])
  const draftOrchestrator = useMemo(
    () => previewOrchestrator(savedOrchestrator, selection),
    [savedOrchestrator, selection],
  )
  useEffect(() => {
    if (!canShowOrchestrator) setFocusZone('list')
  }, [canShowOrchestrator])

  const [hasToggledEffort, setHasToggledEffort] = useState(
    initialEffort !== undefined,
  )
  const effortValue = useAppState(s => s.effortValue)
  const [effort, setEffort] = useState<EffortLevel | undefined>(
    initialEffort ??
      (effortValue !== undefined
        ? convertEffortValueToLevel(effortValue)
        : undefined),
  )

  // Memoize all derived values to prevent re-renders
  const baseModelOptions = useMemo(
    () => getModelOptions(isFastMode ?? false),
    [isFastMode, availableModels],
  )
  const modelOptions = useMemo(() => {
    if (
      !canShowOrchestrator ||
      baseModelOptions.some(opt => opt.value === ORCHESTRATOR_MODEL_ID)
    ) {
      return baseModelOptions
    }
    const orchestratorOption = {
      value: ORCHESTRATOR_MODEL_ID,
      label: 'Orchestrator',
      description: 'Planner + Executor dynamic handoff',
    }
    const opusIdx = baseModelOptions.findIndex(opt =>
      opt.value.includes('claude-opus-5'),
    )
    const insertIdx = opusIdx >= 0 ? opusIdx + 1 : Math.min(1, baseModelOptions.length)
    return [
      ...baseModelOptions.slice(0, insertIdx),
      orchestratorOption,
      ...baseModelOptions.slice(insertIdx),
    ]
  }, [baseModelOptions, canShowOrchestrator])

  // Ensure the initial value is in the options list
  // This handles edge cases where the user's current model (e.g., 'haiku' for 3P users)
  // is not in the base options but should still be selectable and shown as selected
  const optionsWithInitial = useMemo(() => {
    if (
      initial !== null &&
      (!isOrchestratorModel(initial) || canShowOrchestrator) &&
      !modelOptions.some(
        opt =>
          opt.value === initial ||
          (isOrchestratorModel(opt.value) && isOrchestratorModel(initial)),
      )
    ) {
      return [
        ...modelOptions,
        {
          value: initial,
          label: modelDisplayString(initial),
          description: 'Current model',
        },
      ]
    }
    return modelOptions
  }, [modelOptions, initial, canShowOrchestrator])

  const selectOptions = useMemo(
    () =>
      optionsWithInitial.map(opt => ({
        ...opt,
        value: opt.value === null ? NO_PREFERENCE : opt.value,
      })),
    [optionsWithInitial],
  )
  const initialFocusValue = useMemo(
    () =>
      selectOptions.some(_ => _.value === initialValue)
        ? initialValue
        : (selectOptions[0]?.value ?? undefined),
    [selectOptions, initialValue],
  )
  const visibleCount = Math.min(maxVisible, selectOptions.length)
  const hiddenCount = Math.max(0, selectOptions.length - visibleCount)

  const isOrchestratorFocused =
    canShowOrchestrator && isOrchestratorModel(focusedValue)

  useEffect(() => {
    onInlinePanelActiveChange?.(isOrchestratorFocused && focusZone !== 'list')
  }, [onInlinePanelActiveChange, isOrchestratorFocused, focusZone])
  const focusedModelName = selectOptions.find(
    opt => opt.value === focusedValue,
  )?.label
  const focusedModel = isOrchestratorFocused
    ? undefined
    : resolveOptionModel(focusedValue)
  const focusedSupportedEfforts = focusedModel
    ? getSupportedEffortLevels(focusedModel)
    : []
  const focusedSupportsEffort = focusedSupportedEfforts.length > 0
  const focusedDefaultEffort = getDefaultEffortLevelForOption(
    isOrchestratorFocused ? undefined : focusedValue,
  )
  // Keep the saved preference intact until an arrow key changes it. The
  // indicator and each queued keypress must start from the same visible level.
  const getFocusedEffort = useCallback(
    (level: EffortLevel = focusedDefaultEffort) =>
      focusedModel ? clampEffortToSupported(focusedModel, level) : level,
    [focusedModel, focusedDefaultEffort],
  )
  const displayEffort = getFocusedEffort(effort)

  const handleFocus = useCallback(
    (value: string) => {
      setFocusedValue(value)
      if (!hasToggledEffort && effortValue === undefined && !isOrchestratorModel(value)) {
        setEffort(getDefaultEffortLevelForOption(value))
      }
    },
    [hasToggledEffort, effortValue],
  )

  // Effort level cycling keybindings (for regular single-model rows only).
  const handleCycleEffort = useCallback(
    (direction: 'left' | 'right'): undefined | false => {
      if (focusZone !== 'list' || isOrchestratorFocused || !focusedSupportsEffort) {
        return false
      }
      setEffort(prev =>
        cycleLevelList(focusedSupportedEfforts, getFocusedEffort(prev), direction),
      )
      setHasToggledEffort(true)
      return undefined
    },
    [
      focusZone,
      isOrchestratorFocused,
      focusedSupportsEffort,
      focusedSupportedEfforts,
      getFocusedEffort,
    ],
  )

  useKeybindings(
    {
      'modelPicker:decreaseEffort': () => handleCycleEffort('left'),
      'modelPicker:increaseEffort': () => handleCycleEffort('right'),
    },
    {
      context: 'ModelPicker',
      isActive:
        focusZone === 'list' && !isOrchestratorFocused && focusedSupportsEffort,
    },
  )

  const confirmOrchestrator = useCallback(() => {
    if (!canShowOrchestrator) return
    onSelect(ORCHESTRATOR_MODEL_ID, undefined, selection)
  }, [canShowOrchestrator, selection, onSelect])

  useInput(
    (_input, key) => {
      if (focusZone === 'list') {
        if (key.tab || key.rightArrow) {
          setFocusZone('plannerModel')
        }
        return
      }

      if (key.escape) {
        setFocusZone('list')
        return
      }
      if (key.return) {
        confirmOrchestrator()
        return
      }
      if (key.tab) {
        const idx = ORCHESTRATOR_FIELDS.indexOf(focusZone)
        const nextIdx = key.shift
          ? (idx - 1 + ORCHESTRATOR_FIELDS.length) % ORCHESTRATOR_FIELDS.length
          : (idx + 1) % ORCHESTRATOR_FIELDS.length
        setFocusZone(ORCHESTRATOR_FIELDS[nextIdx]!)
        return
      }
      if (key.upArrow || key.downArrow) {
        setFocusZone(prev => {
          if (prev === 'plannerModel') return 'executorModel'
          if (prev === 'executorModel') return 'plannerModel'
          if (prev === 'plannerEffort') return 'executorEffort'
          return 'plannerEffort'
        })
        return
      }
      if (key.leftArrow || key.rightArrow) {
        const direction = key.rightArrow ? 'right' : 'left'
        const role = focusZone === 'plannerModel' || focusZone === 'plannerEffort'
          ? 'planner'
          : 'executor'
        const allowed = role === 'planner' ? allowedPlannerModels : allowedExecutorModels
        setEdits(prev => {
          const { model, effort } = previewOrchestrator(
            savedOrchestrator,
            constrainDraft(prev),
          )[role]
          const change = focusZone === 'plannerModel' || focusZone === 'executorModel'
            ? { model: cycleLevelList(allowed, model, direction) }
            : { effort: cycleLevelList(getSupportedEffortLevels(model), effort, direction) }
          return { ...prev, [role]: { ...prev[role], ...change } }
        })
      }
    },
    { isActive: isOrchestratorFocused },
  )

  function handleSelect(value: string): void {
    if (isOrchestratorModel(value)) {
      if (!canShowOrchestrator) {
        onCancel?.()
        return
      }
      confirmOrchestrator()
      return
    }
    logEvent('tengu_model_command_menu_effort', {
      effort:
        effort as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    // The caller commits model and effort together. Report only the user's
    // edit, never a session default or an environment override.
    const selectedModel = resolveOptionModel(value)
    const selectedEffort =
      hasToggledEffort &&
      selectedModel &&
      modelSupportsEffort(selectedModel) &&
      effort !== undefined
        ? clampEffortToSupported(selectedModel, effort)
        : undefined
    if (value === NO_PREFERENCE) {
      onSelect(null, selectedEffort)
      return
    }
    onSelect(value, selectedEffort)
  }

  const content = (
    <Box flexDirection="column">
      <Box flexDirection="column">
        <Box marginBottom={1} flexDirection="column">
          <Text color="remember" bold>
            Select model
          </Text>
          <Text dimColor>
            {headerText ??
              'Switch between LLM models. Applies to this session and future Langcli sessions. For other/previous model names, specify with --model.'}
          </Text>
          {sessionModel && (
            <Text dimColor>
              Currently using {modelDisplayString(sessionModel)} for this
              session (set by plan mode). Selecting a model will undo this.
            </Text>
          )}
        </Box>

        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="column">
            <Select
              isDisabled={focusZone !== 'list'}
              defaultValue={initialValue}
              defaultFocusValue={initialFocusValue}
              options={selectOptions}
              onChange={handleSelect}
              onFocus={handleFocus}
              onCancel={onCancel ?? (() => {})}
              visibleOptionCount={visibleCount}
            />
          </Box>
          {hiddenCount > 0 && (
            <Box paddingLeft={3}>
              <Text dimColor>and {hiddenCount} more…</Text>
            </Box>
          )}
        </Box>

        <Box marginBottom={1} flexDirection="column">
          {isOrchestratorFocused ? (
            <OrchestratorConfigPanel
              config={draftOrchestrator}
              focusZone={focusZone}
              plannerModels={allowedPlannerModels}
              executorModels={allowedExecutorModels}
              compact={columns < 104}
            />
          ) : focusedSupportsEffort ? (
            <Text dimColor>
              <EffortLevelIndicator effort={displayEffort} />{' '}
              {capitalize(displayEffort)} effort
              {displayEffort === focusedDefaultEffort ? ` (default)` : ``}{' '}
              <Text color="subtle">← → to adjust</Text>
            </Text>
          ) : (
            <Text color="subtle">
              <EffortLevelIndicator effort={undefined} /> Effort not supported
              {focusedModelName ? ` for ${focusedModelName}` : ''}
            </Text>
          )}
        </Box>

        {isFastModeEnabled() ? (
          showFastModeNotice ? (
            <Box marginBottom={1}>
              <Text dimColor>
                Fast mode is <Text bold>ON</Text> and available with{' '}
                {FAST_MODE_MODEL_DISPLAY} only (/fast). Switching to other
                models turn off fast mode.
              </Text>
            </Box>
          ) : isFastModeAvailable() && !isFastModeCooldown() ? (
            <Box marginBottom={1}>
              <Text dimColor>
                Use <Text bold>/fast</Text> to turn on Fast mode (
                {FAST_MODE_MODEL_DISPLAY} only).
              </Text>
            </Box>
          ) : null
        ) : null}
      </Box>

      {isOrchestratorFocused && focusZone !== 'list' ? (
        <Text dimColor italic wrap="wrap">
          {exitState.pending ? (
            <>Press {exitState.keyName} again to exit</>
          ) : (
            <>
              Keyboard: ↑/↓ Navigate  ←/→ {getOrchestratorFieldLabel(focusZone)}  tab Next Field  enter Select  esc Go Back
            </>
          )}
        </Text>
      ) : isOrchestratorFocused && !isStandaloneCommand ? (
        <Text dimColor italic wrap="wrap">
          <Byline>
            <KeyboardShortcutHint shortcut="Tab" action="configure" />
          </Byline>
        </Text>
      ) : isStandaloneCommand ? (
        <Text dimColor italic wrap="wrap">
          {exitState.pending ? (
            <>Press {exitState.keyName} again to exit</>
          ) : isOrchestratorFocused ? (
            <Byline>
              <KeyboardShortcutHint shortcut="Tab" action="configure" />
              <KeyboardShortcutHint shortcut="Enter" action="select" />
              <ConfigurableShortcutHint
                action="select:cancel"
                context="Select"
                fallback="Esc"
                description="exit"
              />
            </Byline>
          ) : (
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="confirm" />
              <ConfigurableShortcutHint
                action="select:cancel"
                context="Select"
                fallback="Esc"
                description="exit"
              />
            </Byline>
          )}
        </Text>
      ) : null}
    </Box>
  )

  if (!isStandaloneCommand) {
    return content
  }

  return <Pane color="permission">{content}</Pane>
}

function resolveOptionModel(value?: string): string | undefined {
  if (!value) return undefined
  return value === NO_PREFERENCE
    ? getDefaultMainLoopModel()
    : parseUserSpecifiedModel(value)
}

function EffortLevelIndicator({
  effort,
}: {
  effort?: EffortLevel
}): React.ReactNode {
  return (
    <Text color={effort ? 'claude' : 'subtle'}>
      {effortLevelToSymbol(effort ?? 'low')}
    </Text>
  )
}

function cycleLevelList<T>(
  levels: readonly T[],
  current: T,
  direction: 'left' | 'right',
): T {
  if (levels.length === 0) {
    return current
  }
  const idx = levels.indexOf(current)
  const currentIndex = idx !== -1 ? idx : 0
  if (direction === 'right') {
    return levels[(currentIndex + 1) % levels.length]!
  }
  return levels[(currentIndex - 1 + levels.length) % levels.length]!
}

function getOrchestratorFieldLabel(field: OrchestratorField): string {
  switch (field) {
    case 'plannerModel':
      return 'Planner'
    case 'plannerEffort':
      return 'Planner Effort'
    case 'executorModel':
      return 'Executor'
    case 'executorEffort':
      return 'Executor Effort'
  }
}

function OrchestratorConfigPanel({
  config,
  focusZone,
  plannerModels,
  executorModels,
  compact,
}: {
  config: OrchestratorConfig
  focusZone: FocusZone
  plannerModels: readonly string[]
  executorModels: readonly string[]
  compact: boolean
}): React.ReactNode {
  const plannerIndex = Math.max(0, plannerModels.indexOf(config.planner.model))
  const executorIndex = Math.max(
    0,
    executorModels.indexOf(config.executor.model),
  )
  const plannerLevels = getSupportedEffortLevels(config.planner.model)
  const executorLevels = getSupportedEffortLevels(config.executor.model)

  return (
    <Box flexDirection="column">
      <OrchestratorRoleRow
        role="Planner "
        modelName={renderModelName(config.planner.model)}
        index={plannerIndex}
        total={plannerModels.length}
        levels={plannerLevels}
        effort={config.planner.effort}
        modelFocused={focusZone === 'plannerModel'}
        effortFocused={focusZone === 'plannerEffort'}
        compact={compact}
      />
      <OrchestratorRoleRow
        role="Executor"
        modelName={renderModelName(config.executor.model)}
        index={executorIndex}
        total={executorModels.length}
        levels={executorLevels}
        effort={config.executor.effort}
        modelFocused={focusZone === 'executorModel'}
        effortFocused={focusZone === 'executorEffort'}
        compact={compact}
      />
    </Box>
  )
}

function OrchestratorRoleRow({
  role,
  modelName,
  index,
  total,
  levels,
  effort,
  modelFocused,
  effortFocused,
  compact,
}: {
  role: string
  modelName: string
  index: number
  total: number
  levels: readonly EffortLevel[]
  effort: EffortLevel
  modelFocused: boolean
  effortFocused: boolean
  compact: boolean
}): React.ReactNode {
  const rowActive = modelFocused || effortFocused
  const pointer = rowActive ? '▸ ' : '  '
  const modelText = compact
    ? modelFocused
      ? `[${modelName}]`
      : ` ${modelName} `
    : modelFocused
      ? `◂ [${modelName}] ▸`
      : `  ${modelName}  `
  const paddedModel = modelText.padEnd(compact ? 21 : 26, ' ')
  const counter = compact
    ? ` ${index + 1}/${total} `
    : `  ${index + 1} of ${total}    `
  const effortLabel = compact ? 'Effort ' : 'Effort    '
  return (
    <Box>
      <Text color={rowActive ? 'claude' : undefined} bold={rowActive}>
        {pointer}
        {role}
      </Text>
      <Text> </Text>
      <Text
        color={modelFocused ? 'claude' : undefined}
        bold={modelFocused}
        dimColor={!rowActive}
      >
        {paddedModel}
      </Text>
      <Text dimColor>{counter}</Text>
      <Text bold={effortFocused} dimColor={!effortFocused}>
        {effortLabel}
      </Text>
      <EffortSlider
        levels={levels}
        value={effort}
        focused={effortFocused}
        trackSegment={compact ? '━━' : '━━━━━━━'}
      />
    </Box>
  )
}

function getDefaultEffortLevelForOption(value?: string): EffortLevel {
  const resolved = resolveOptionModel(value) ?? getDefaultMainLoopModel()
  const defaultValue = getDefaultEffortForModel(resolved)
  return defaultValue !== undefined
    ? convertEffortValueToLevel(defaultValue)
    : 'high'
}
