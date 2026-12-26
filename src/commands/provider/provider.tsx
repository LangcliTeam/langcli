import * as React from 'react'
import { resetCostState } from '../../bootstrap/state.js'
import type {
  CommandResultDisplay,
  LocalJSXCommandContext,
} from '../../commands.js'
import { Select } from '../../components/CustomSelect/select.js'
import { Pane } from '../../components/design-system/Pane.js'
import {
  type ActiveProviderLabel,
  resolveActiveProviderLabel,
} from '../../components/PromptInput/ProviderIndicator.js'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { clearOpenAIClientCache } from '../../services/api/openai/client.js'
import {
  type JoyshipOAuthTokens,
  getJoyshipDefaultModelForTokens,
  getJoyshipTokens,
  hasReusableJoyshipTokens,
  isJoyshipAuthActive,
} from '../../services/joyship/auth.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import { applyConfigEnvironmentVariables } from '../../utils/managedEnv.js'
import { stripSignatureBlocks } from '../../utils/messages.js'
import { isCustomModel } from '../../utils/model/model.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'
import { resetUserCache } from '../../utils/user.js'
import { clearAuthRelatedCaches } from '../logout/logout.js'

type ProviderOptionInfo = {
  value: ActiveProviderLabel
  label: string
  description: string
  available: boolean
  firstCustomModelId?: string
}

function parseHostname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null
  try {
    return new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return null
  }
}

function isHostOrSubdomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

export function getProviderOptions(params: {
  joyshipTokens: JoyshipOAuthTokens | null
  settings: {
    authProvider?: string
    env?: Record<string, string | undefined>
    modelProviders?: {
      openai?: Array<{ id: string }>
      anthropic?: Array<{ id: string }>
      gemini?: Array<{ id: string }>
    }
  }
  activeProvider: ActiveProviderLabel | null
  processEnv?: Record<string, string | undefined>
}): ProviderOptionInfo[] {
  const {
    joyshipTokens,
    settings,
    activeProvider,
    processEnv = process.env,
  } = params
  const env = settings.env ?? {}

  // 1. Joyship OAuth
  const joyshipReusable = hasReusableJoyshipTokens(joyshipTokens)
  const joyshipSuffix = activeProvider === 'joyship' ? ' (active)' : ''
  const joyshipDesc = joyshipReusable
    ? `${joyshipTokens.organization.name} (${joyshipTokens.user.email})${
        joyshipTokens.organization.hasPurchasedCredits === false
          ? ' · trial: langrouter/auto'
          : ''
      }`
    : 'Not signed in or expired · run /login or /connect'

  // 2. LangRouter API Key
  const langRouterBaseUrl =
    env.ANTHROPIC_BASE_URL || processEnv.ANTHROPIC_BASE_URL
  const langRouterToken =
    env.ANTHROPIC_AUTH_TOKEN || processEnv.ANTHROPIC_AUTH_TOKEN
  const lrHost = parseHostname(langRouterBaseUrl)
  const langRouterAvailable = Boolean(
    langRouterToken && lrHost && isHostOrSubdomain(lrHost, 'langrouter.ai'),
  )
  const langRouterSuffix = activeProvider === 'langrouter' ? ' (active)' : ''
  const langRouterDesc = langRouterAvailable
    ? `${langRouterBaseUrl} · saved API key`
    : 'Not configured · run /login to add a LangRouter API key'

  // 3. Custom providers
  const customModels = [
    ...(settings.modelProviders?.openai ?? []),
    ...(settings.modelProviders?.anthropic ?? []),
    ...(settings.modelProviders?.gemini ?? []),
  ]
  const firstCustomModelId = customModels[0]?.id
  const openAiBaseUrl = env.OPENAI_BASE_URL || processEnv.OPENAI_BASE_URL
  const openAiHost = parseHostname(openAiBaseUrl)
  const hasCustomBaseUrl = Boolean(
    openAiBaseUrl &&
      (!openAiHost ||
        (!isHostOrSubdomain(openAiHost, 'joyship.org') &&
          !isHostOrSubdomain(openAiHost, 'langrouter.ai') &&
          !isHostOrSubdomain(openAiHost, 'anthropic.com'))),
  )
  const customAvailable = customModels.length > 0 || hasCustomBaseUrl
  const customSuffix = activeProvider === 'custom' ? ' (active)' : ''
  const customDesc = customAvailable
    ? customModels.length > 0
      ? `${customModels.length} custom model${customModels.length === 1 ? '' : 's'} configured`
      : `${openAiBaseUrl}`
    : 'Not configured · run /connect or edit settings.json'

  return [
    {
      value: 'langrouter',
      label: `langrouter${langRouterSuffix}`,
      description: langRouterDesc,
      available: langRouterAvailable,
    },
    {
      value: 'joyship',
      label: `joyship${joyshipSuffix}`,
      description: joyshipDesc,
      available: joyshipReusable,
    },
    {
      value: 'custom',
      label: `custom${customSuffix}`,
      description: customDesc,
      available: customAvailable,
      firstCustomModelId,
    },
  ]
}

type DoneFn = (
  result?: string,
  options?: { display?: CommandResultDisplay },
) => void

function ProviderSelector({
  onDone,
  onSelect,
  options,
  activeProvider,
}: {
  onDone: DoneFn
  onSelect: (option: ProviderOptionInfo) => Promise<void>
  options: ProviderOptionInfo[]
  activeProvider: ActiveProviderLabel | null
}): React.ReactNode {
  const handleCancel = React.useCallback(() => {
    onDone('Provider switch cancelled', { display: 'system' })
  }, [onDone])

  useKeybinding('confirm:no', handleCancel, { context: 'Confirmation' })

  return (
    <Pane color="permission">
      <Box flexDirection="column" gap={1}>
        <Text bold color="permission">
          Switch Provider
        </Text>
        <Select<ActiveProviderLabel>
          hideIndexes
          defaultValue={activeProvider ?? undefined}
          options={options.map(opt => ({
            label: opt.label,
            value: opt.value,
            description: opt.description,
            dimDescription: !opt.available,
          }))}
          onChange={value => {
            const picked = options.find(o => o.value === value)
            if (picked) {
              void onSelect(picked)
            }
          }}
          onCancel={handleCancel}
          layout="expanded"
        />
        <Text dimColor italic>
          Enter to switch · Esc to cancel
        </Text>
      </Box>
    </Pane>
  )
}

export const call: LocalJSXCommandCall = async (
  onDone,
  context: LocalJSXCommandContext,
) => {
  const settings = (getSettingsForSource('userSettings') || {}) as {
    authProvider?: string
    model?: string
    env?: Record<string, string | undefined>
    modelProviders?: {
      openai?: Array<{ id: string }>
      anthropic?: Array<{ id: string }>
      gemini?: Array<{ id: string }>
    }
  }
  const joyshipTokens = getJoyshipTokens()
  const activeProvider = resolveActiveProviderLabel({
    model: context.getAppState().mainLoopModel ?? settings.model ?? '',
    authProvider: settings.authProvider,
    settingsEnv: settings.env,
    joyshipAuthActive: isJoyshipAuthActive(),
  })
  const options = getProviderOptions({
    joyshipTokens,
    settings,
    activeProvider,
  })

  const handleSelect = async (option: ProviderOptionInfo) => {
    if (!option.available) {
      onDone(
        `Provider "${option.value}" is not configured yet. ${option.description}`,
        { display: 'system' },
      )
      return
    }

    const currentModel =
      context.getAppState().mainLoopModel ?? settings.model ?? ''
    let nextModel: string | undefined

    if (option.value === 'joyship') {
      const tokens = getJoyshipTokens()
      nextModel =
        tokens?.organization?.hasPurchasedCredits === false ||
        !currentModel ||
        isCustomModel(currentModel)
          ? getJoyshipDefaultModelForTokens(tokens)
          : currentModel
    } else if (option.value === 'langrouter') {
      nextModel =
        !currentModel || isCustomModel(currentModel)
          ? 'langrouter/auto'
          : currentModel
    } else if (option.value === 'custom') {
      if (!isCustomModel(currentModel) && option.firstCustomModelId) {
        nextModel = `custom:${option.firstCustomModelId}`
      }
    }

    const result = updateSettingsForSource('userSettings', {
      authProvider: option.value,
      ...(nextModel ? { model: nextModel } : {}),
    })
    if (result.error) {
      onDone(`Failed to switch provider: ${result.error.message}`, {
        display: 'system',
      })
      return
    }

    applyConfigEnvironmentVariables()
    clearOpenAIClientCache()
    await clearAuthRelatedCaches()
    await context.onChangeAPIKey()
    context.setMessages(stripSignatureBlocks)
    resetCostState()
    resetUserCache()
    context.setAppState(prev => ({
      ...prev,
      ...(nextModel ? { mainLoopModel: nextModel } : {}),
      authVersion: prev.authVersion + 1,
    }))

    const suffix =
      option.value === 'joyship' && joyshipTokens
        ? ` (${joyshipTokens.organization.name})`
        : ''
    onDone(`Switched provider to ${option.value}${suffix}`, {
      display: 'system',
    })
  }

  return (
    <ProviderSelector
      onDone={onDone}
      onSelect={handleSelect}
      options={options}
      activeProvider={activeProvider}
    />
  )
}
