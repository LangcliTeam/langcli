import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import { setClipboard } from '../ink/termio/osc.js'
import { Box, Link, Text, useInput } from '../ink.js'
import { useKeybinding } from '../keybindings/useKeybinding.js'
import {
  type JoyshipAuthRequest,
  type JoyshipOAuthTokens,
  createJoyshipAuthRequest,
  exchangeJoyshipAuthCode,
  getJoyshipDefaultModelForTokens,
  getJoyshipTokens,
  hasReusableJoyshipTokens,
} from '../services/joyship/auth.js'
import { JOYSHIP_TRIAL_MODEL } from '../services/joyship/constants.js'
import { openBrowser } from '../utils/browser.js'
import { clearAuthRelatedCaches } from '../commands/logout/logout.js'
import { isCustomModel } from '../utils/model/model.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import { clearOpenAIClientCache } from '../services/api/openai/client.js'
import { Select } from './CustomSelect/select.js'
import { Spinner } from './Spinner.js'
import TextInput from './TextInput.js'

type Props = {
  onDone: (tokens?: JoyshipOAuthTokens) => void
  onCancel?: () => void
  startingMessage?: string
}

type FlowState =
  | { state: 'existing_session'; tokens: JoyshipOAuthTokens; error?: string }
  | { state: 'waiting_for_token'; request: JoyshipAuthRequest; browserOpened: boolean | null }
  | { state: 'verifying'; request: JoyshipAuthRequest }
  | { state: 'success'; tokens: JoyshipOAuthTokens; externalEnvWarning: string | null }
  | { state: 'error'; message: string; request: JoyshipAuthRequest }

const PASTE_PROMPT = 'Access token > '

export function JoyshipOAuthFlow({
  onDone,
  onCancel,
  startingMessage,
}: Props): React.ReactNode {
  const [flowState, setFlowState] = useState<FlowState>(() => {
    const existing = getJoyshipTokens()
    if (hasReusableJoyshipTokens(existing)) {
      return { state: 'existing_session', tokens: existing }
    }
    return {
      state: 'waiting_for_token',
      request: createJoyshipAuthRequest(),
      browserOpened: null,
    }
  })
  const [pastedToken, setPastedToken] = useState('')
  const [cursorOffset, setCursorOffset] = useState(0)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [urlCopied, setUrlCopied] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { columns } = useTerminalSize()
  const textInputColumns = Math.max(20, columns - PASTE_PROMPT.length - 8)

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  // Open the browser once per generated auth request.
  const currentUrl =
    flowState.state === 'waiting_for_token' ? flowState.request.authUrl : null
  const browserOpened =
    flowState.state === 'waiting_for_token' ? flowState.browserOpened : undefined

  useEffect(() => {
    if (!currentUrl || browserOpened !== null) {
      return
    }
    let cancelled = false
    void openBrowser(currentUrl).then(opened => {
      if (cancelled) return
      setFlowState(prev =>
        prev.state === 'waiting_for_token' && prev.request.authUrl === currentUrl
          ? { ...prev, browserOpened: opened }
          : prev,
      )
    })
    return () => {
      cancelled = true
    }
  }, [currentUrl, browserOpened])

  // Enter continues after success.
  useKeybinding(
    'confirm:yes',
    () => {
      if (flowState.state === 'success') {
        onDone(flowState.tokens)
      }
    },
    {
      context: 'Confirmation',
      isActive: flowState.state === 'success',
    },
  )

  // Waiting for token: Esc cancels (never bind 'n' while TextInput is focused),
  // Ctrl+Y copies the OAuth link to clipboard.
  useInput(
    (input, key) => {
      if (key.escape && onCancel) {
        onCancel()
        return
      }
      if (key.ctrl && input === 'y' && flowState.state === 'waiting_for_token') {
        void setClipboard(flowState.request.authUrl).then(raw => {
          if (raw) process.stdout.write(raw)
          setUrlCopied(true)
          if (copiedTimerRef.current) {
            clearTimeout(copiedTimerRef.current)
          }
          copiedTimerRef.current = setTimeout(() => setUrlCopied(false), 2000)
        })
      }
    },
    {
      isActive: flowState.state === 'waiting_for_token',
    },
  )

  // Error state: Enter re-pastes token with the existing link; r generates a fresh link; Esc cancels.
  useInput(
    (input, key) => {
      if (flowState.state !== 'error') {
        return
      }
      if (key.escape && onCancel) {
        onCancel()
        return
      }
      if (key.return) {
        setPastedToken('')
        setCursorOffset(0)
        setValidationError(null)
        setFlowState({
          state: 'waiting_for_token',
          request: flowState.request,
          browserOpened: true,
        })
        return
      }
      if (input === 'r' || input === 'R') {
        setPastedToken('')
        setCursorOffset(0)
        setValidationError(null)
        setFlowState({
          state: 'waiting_for_token',
          request: createJoyshipAuthRequest(),
          browserOpened: null,
        })
      }
    },
    {
      isActive: flowState.state === 'error',
    },
  )

  const handleSubmit = useCallback(
    async (value: string) => {
      if (flowState.state !== 'waiting_for_token') {
        return
      }
      const trimmed = value.trim()
      if (!trimmed) {
        setValidationError('Please paste the temporary access token from Joyship.')
        return
      }

      setValidationError(null)
      const request = flowState.request
      setFlowState({ state: 'verifying', request })

      try {
        const tokens = await exchangeJoyshipAuthCode({
          code: trimmed,
          codeVerifier: request.codeVerifier,
          state: request.state,
          authBaseUrl: request.authBaseUrl,
        })

        // Preserve existing ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN so users
        // can switch back to LangRouter dynamically by changing authProvider
        // or running /logout. Joyship OAuth takes precedence while
        // authProvider is 'joyship'.
        const defaultModel = getJoyshipDefaultModelForTokens(tokens)
        updateSettingsForSource('userSettings', {
          authProvider: 'joyship',
          model: defaultModel,
        })

        clearOpenAIClientCache()
        await clearAuthRelatedCaches()

        const externalEnvWarning =
          process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY
            ? 'Existing ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY settings were preserved. Joyship OAuth takes priority while authProvider is "joyship"; switch authProvider to "langrouter" or run /logout to reuse them.'
            : null

        setFlowState({ state: 'success', tokens, externalEnvWarning })
      } catch (err) {
        setFlowState({
          state: 'error',
          message:
            err instanceof Error
              ? err.message
              : 'Failed to verify Joyship access token.',
          request,
        })
      }
    },
    [flowState],
  )

  const handleReuseSession = useCallback(
    async (tokens: JoyshipOAuthTokens) => {
      try {
        const currentModel = getSettingsForSource('userSettings')?.model
        const nextModel =
          tokens.organization.hasPurchasedCredits === false ||
          !currentModel ||
          isCustomModel(currentModel)
            ? getJoyshipDefaultModelForTokens(tokens)
            : currentModel
        updateSettingsForSource('userSettings', {
          authProvider: 'joyship',
          model: nextModel,
        })
        clearOpenAIClientCache()
        await clearAuthRelatedCaches()
        onDone(tokens)
      } catch (err) {
        setFlowState({
          state: 'existing_session',
          tokens,
          error:
            err instanceof Error
              ? err.message
              : 'Failed to activate existing Joyship session.',
        })
      }
    },
    [onDone],
  )

  if (flowState.state === 'existing_session') {
    const { tokens } = flowState
    const isTrial = tokens.organization.hasPurchasedCredits === false
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>{startingMessage || 'Sign in with Joyship OAuth'}</Text>
        <Text>
          Found an existing Joyship session for{' '}
          <Text bold>{tokens.organization.name}</Text> ({tokens.user.email}).
        </Text>
        {isTrial && (
          <Text color="warning">
            Unrecharged org ($1 gift): limited to {JOYSHIP_TRIAL_MODEL}.
          </Text>
        )}
        <Select<'reuse' | 'reauth'>
          hideIndexes
          options={[
            {
              label: `Use existing session (${tokens.organization.name})`,
              value: 'reuse',
              description: `Role: ${tokens.organization.role} · no browser verification needed`,
              dimDescription: false,
            },
            {
              label: 'Sign in again / switch organization',
              value: 'reauth',
              description: 'Open browser and run a new Joyship OAuth authorization',
              dimDescription: false,
            },
          ]}
          onChange={choice => {
            if (choice === 'reuse') {
              void handleReuseSession(tokens)
            } else {
              setFlowState({
                state: 'waiting_for_token',
                request: createJoyshipAuthRequest(),
                browserOpened: null,
              })
            }
          }}
          onCancel={onCancel}
          layout="expanded"
        />
        {flowState.error && <Text color="error">{flowState.error}</Text>}
        <Text dimColor italic>
          Enter to confirm{onCancel ? ' · Esc to go back' : ''}
        </Text>
      </Box>
    )
  }

  if (flowState.state === 'verifying') {
    return (
      <Box flexDirection="column" gap={1}>
        <Box gap={1}>
          <Spinner />
          <Text>Verifying Joyship access token…</Text>
        </Box>
      </Box>
    )
  }

  if (flowState.state === 'success') {
    const { tokens, externalEnvWarning } = flowState
    const creditsDisplay =
      typeof tokens.organization.totalAvailableCredits === 'number'
        ? ` · $${tokens.organization.totalAvailableCredits.toFixed(2)} available`
        : ''
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="success">✓ Signed in with Joyship OAuth!</Text>
        <Box flexDirection="column">
          <Text>
            Account: <Text bold>{tokens.user.email}</Text>
          </Text>
          <Text>
            Organization: <Text bold>{tokens.organization.name}</Text> (
            {tokens.organization.role}
            {creditsDisplay})
          </Text>
          <Text>
            Default model:{' '}
            <Text bold>{getJoyshipDefaultModelForTokens(tokens)}</Text>
          </Text>
          <Text dimColor>Gateway: {tokens.gatewayBaseUrl}</Text>
        </Box>
        {tokens.organization.hasPurchasedCredits === false && (
          <Text color="warning">
            Unrecharged org ($1 gift): limited to {JOYSHIP_TRIAL_MODEL} until
            you top up credits at https://joyship.org.
          </Text>
        )}
        {externalEnvWarning && (
          <Text color="warning">{externalEnvWarning}</Text>
        )}
        <Text dimColor>
          Press <Text bold>Enter</Text> to continue…
        </Text>
      </Box>
    )
  }

  if (flowState.state === 'error') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="error">✗ {flowState.message}</Text>
        <Text>
          Press <Text bold>Enter</Text> to re-paste token ·{' '}
          <Text bold>r</Text> for a new link
          {onCancel ? ' · Esc to go back' : ''}
        </Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>{startingMessage || 'Sign in with Joyship OAuth'}</Text>
      <Text dimColor>
        {flowState.browserOpened === true
          ? 'Opened Joyship in your default browser. If it did not open, copy the link below:'
          : flowState.browserOpened === false
            ? 'Could not open your browser automatically. Copy and open this link in your browser:'
            : 'Opening Joyship in your default browser… You can also copy this link:'}
      </Text>
      <Box paddingLeft={1}>
        <Link url={flowState.request.authUrl}>
          <Text color="suggestion">{flowState.request.authUrl}</Text>
        </Link>
      </Box>
      <Text>
        After signing in and authorizing Joyship, copy the temporary access
        token and paste it below:
      </Text>
      <Box
        borderStyle="round"
        borderColor="cyan"
        flexDirection="row"
        paddingX={1}
        gap={1}
      >
        <Text dimColor>{PASTE_PROMPT}</Text>
        <TextInput
          value={pastedToken}
          onChange={value => {
            setPastedToken(value)
            if (validationError) setValidationError(null)
          }}
          onSubmit={handleSubmit}
          cursorOffset={cursorOffset}
          onChangeCursorOffset={setCursorOffset}
          columns={textInputColumns}
          placeholder="Paste temporary access token here..."
          focus={true}
          showCursor={true}
        />
      </Box>
      {validationError && <Text color="error">{validationError}</Text>}
      <Text dimColor italic>
        Enter to verify · Ctrl+Y copy link{urlCopied ? ' (Copied!)' : ''}
        {onCancel ? ' · Esc to cancel' : ''}
      </Text>
    </Box>
  )
}
