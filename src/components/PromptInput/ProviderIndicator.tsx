import * as React from 'react'
import { memo } from 'react'
import { useMainLoopModel } from '../../hooks/useMainLoopModel.js'
import { useSettings } from '../../hooks/useSettings.js'
import { Box, Text } from '../../ink.js'
import { isJoyshipAuthActive } from '../../services/joyship/auth.js'
import { useAppState } from '../../state/AppState.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { isCustomModel } from '../../utils/model/model.js'

export type ActiveProviderLabel = 'joyship' | 'langrouter' | 'custom'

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

export function resolveActiveProviderLabel(params: {
  model: string
  authProvider?: string
  settingsEnv?: Record<string, string | undefined>
  joyshipAuthActive: boolean
  processEnv?: Record<string, string | undefined>
}): ActiveProviderLabel | null {
  const {
    model,
    authProvider,
    settingsEnv,
    joyshipAuthActive,
    processEnv = process.env,
  } = params

  // Explicit custom:* model configs always take precedence over Joyship/LangRouter.
  if (model && isCustomModel(model)) {
    return 'custom'
  }

  if (joyshipAuthActive) {
    return 'joyship'
  }

  if (authProvider === 'langrouter') {
    return 'langrouter'
  }
  if (authProvider === 'custom') {
    return 'custom'
  }

  // Leave cloud-provider modes unlabeled instead of misreporting them as custom.
  if (
    isEnvTruthy(processEnv.CLAUDE_CODE_USE_BEDROCK) ||
    isEnvTruthy(processEnv.CLAUDE_CODE_USE_VERTEX) ||
    isEnvTruthy(processEnv.CLAUDE_CODE_USE_FOUNDRY)
  ) {
    return null
  }

  const baseUrl =
    processEnv.ANTHROPIC_BASE_URL ||
    settingsEnv?.ANTHROPIC_BASE_URL ||
    processEnv.OPENAI_BASE_URL ||
    settingsEnv?.OPENAI_BASE_URL
  const hostname = parseHostname(baseUrl)

  if (hostname) {
    if (isHostOrSubdomain(hostname, 'joyship.org')) {
      return 'joyship'
    }
    if (isHostOrSubdomain(hostname, 'langrouter.ai')) {
      return 'langrouter'
    }
    if (isHostOrSubdomain(hostname, 'anthropic.com')) {
      return null
    }
    return 'custom'
  }

  // Fallback for non-URL custom OpenAI/Anthropic base settings.
  if (baseUrl) {
    return 'custom'
  }

  return null
}

function ProviderIndicatorInner(): React.ReactNode {
  const settings = useSettings()
  const mainLoopModel = useMainLoopModel()
  // Subscribe so switching accounts or providers via /login, /connect, or /logout refreshes immediately.
  const authVersion = useAppState(s => s.authVersion)
  void authVersion

  const label = resolveActiveProviderLabel({
    model: mainLoopModel,
    authProvider: (settings as { authProvider?: string } | undefined)
      ?.authProvider,
    settingsEnv: settings?.env as Record<string, string | undefined> | undefined,
    joyshipAuthActive: isJoyshipAuthActive(),
  })

  if (!label) {
    return null
  }

  return (
    <Box flexShrink={0}>
      <Text dimColor wrap="truncate">
        {label}
      </Text>
    </Box>
  )
}

export const ProviderIndicator = memo(ProviderIndicatorInner)
