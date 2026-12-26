import axios from 'axios'
import { mkdir, stat } from 'fs/promises'
import { join } from 'path'
import {
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
} from '../oauth/crypto.js'
import { getClaudeConfigHomeDir, isBareMode } from '../../utils/envUtils.js'
import * as lockfile from '../../utils/lockfile.js'
import { logForDebugging } from '../../utils/debug.js'
import { logError } from '../../utils/log.js'
import { getSecureStorage } from '../../utils/secureStorage/index.js'
import { clearKeychainCache } from '../../utils/secureStorage/macOsKeychainHelpers.js'
import { getSettings_DEPRECATED } from '../../utils/settings/settings.js'
import { sleep } from '../../utils/sleep.js'
import {
  JOYSHIP_ACCESS_TOKEN_PREFIX,
  JOYSHIP_ACCESS_TOKEN_REFRESH_BUFFER_MS,
  JOYSHIP_CLIENT_ID,
  JOYSHIP_DEFAULT_MODEL,
  JOYSHIP_OAUTH_SCOPES,
  JOYSHIP_REFRESH_TOKEN_PREFIX,
  JOYSHIP_TRIAL_MODEL,
  getJoyshipApiBaseUrl,
  getJoyshipAuthBaseUrl,
  getJoyshipGatewayBaseUrl,
} from './constants.js'

export interface JoyshipUserInfo {
  id: string
  uuid?: string
  email: string
  name?: string | null
}

export interface JoyshipOrganizationInfo {
  id: string
  uuid?: string
  name: string
  role: string
  hasPurchasedCredits?: boolean
  allowedModels?: string[] | null
  credits?: number
  devPlan?: string
  devPlanCreditsRemaining?: number
  totalAvailableCredits?: number
}

export interface JoyshipOAuthTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  refreshExpiresAt?: number | null
  refreshIdleExpiresAt?: number | null
  scopes: string[]
  authBaseUrl: string
  gatewayBaseUrl: string
  user: JoyshipUserInfo
  organization: JoyshipOrganizationInfo
}

export interface JoyshipAuthRequest {
  authUrl: string
  codeVerifier: string
  codeChallenge: string
  state: string
  authBaseUrl: string
}

interface JoyshipTokenResponse {
  access_token: string
  refresh_token: string
  token_type: string
  expires_in: number
  refresh_expires_in?: number
  refresh_idle_expires_in?: number
  scope?: string
  gateway_base_url?: string
  user?: JoyshipUserInfo
  organization?: JoyshipOrganizationInfo
}

/** Custom error thrown when the Joyship session can no longer be refreshed. */
export class JoyshipAuthExpiredError extends Error {
  constructor(message = 'Joyship login expired. Please run /login and select Joyship OAuth.') {
    super(message)
    this.name = 'JoyshipAuthExpiredError'
  }
}

export function createJoyshipAuthRequest(): JoyshipAuthRequest {
  const codeVerifier = generateCodeVerifier()
  const codeChallenge = generateCodeChallenge(codeVerifier)
  const state = generateState()
  const authBaseUrl = getJoyshipAuthBaseUrl()

  const url = new URL(`${authBaseUrl}/oauth/langcli`)
  url.searchParams.set('client_id', JOYSHIP_CLIENT_ID)
  url.searchParams.set('code_challenge', codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', state)
  url.searchParams.set('scope', JOYSHIP_OAUTH_SCOPES.join(' '))

  return {
    authUrl: url.toString(),
    codeVerifier,
    codeChallenge,
    state,
    authBaseUrl,
  }
}

let cachedTokens: JoyshipOAuthTokens | null | undefined = undefined
let lastCredentialsMtimeMs = 0
let pendingRefreshPromise: Promise<string | null> | null = null
const pending401Handlers = new Map<string, Promise<boolean>>()

export function clearJoyshipTokenCache(): void {
  cachedTokens = undefined
  clearKeychainCache()
}

function hasValidLangcliTokenPair(
  entry: JoyshipOAuthTokens | undefined,
): entry is JoyshipOAuthTokens {
  return Boolean(
    entry?.accessToken?.startsWith(JOYSHIP_ACCESS_TOKEN_PREFIX) &&
      entry?.refreshToken?.startsWith(JOYSHIP_REFRESH_TOKEN_PREFIX) &&
      entry?.organization?.id,
  )
}

export function getJoyshipDefaultModelForTokens(
  tokens?: JoyshipOAuthTokens | null,
): string {
  if (tokens?.organization?.hasPurchasedCredits === false) {
    return JOYSHIP_TRIAL_MODEL
  }
  return JOYSHIP_DEFAULT_MODEL
}

function readFromStorageSync(): JoyshipOAuthTokens | null {
  try {
    const secureStorage = getSecureStorage()
    const data = secureStorage.read()
    const entry = data?.joyshipOauth as JoyshipOAuthTokens | undefined
    if (!hasValidLangcliTokenPair(entry)) {
      return null
    }
    return entry
  } catch (error) {
    logError(error)
    return null
  }
}

async function readFromStorageAsync(): Promise<JoyshipOAuthTokens | null> {
  try {
    const secureStorage = getSecureStorage()
    const data = await secureStorage.readAsync()
    const entry = data?.joyshipOauth as JoyshipOAuthTokens | undefined
    if (!hasValidLangcliTokenPair(entry)) {
      return null
    }
    return entry
  } catch (error) {
    logError(error)
    return null
  }
}

export function getJoyshipTokens(): JoyshipOAuthTokens | null {
  if (isBareMode()) {
    return null
  }
  if (cachedTokens !== undefined) {
    return cachedTokens
  }
  cachedTokens = readFromStorageSync()
  return cachedTokens
}

export async function getJoyshipTokensAsync(): Promise<JoyshipOAuthTokens | null> {
  if (isBareMode()) {
    return null
  }
  const tokens = await readFromStorageAsync()
  cachedTokens = tokens
  return tokens
}

export function saveJoyshipTokens(tokens: JoyshipOAuthTokens): {
  success: boolean
  warning?: string
} {
  const secureStorage = getSecureStorage()
  try {
    const data = secureStorage.read() || {}
    data.joyshipOauth = tokens
    const result = secureStorage.update(data)
    if (result.success) {
      cachedTokens = tokens
    }
    return result
  } catch (error) {
    logError(error)
    return { success: false, warning: 'Failed to save Joyship OAuth tokens' }
  }
}

export function clearJoyshipTokensLocal(): void {
  try {
    const secureStorage = getSecureStorage()
    const data = secureStorage.read()
    if (data && 'joyshipOauth' in data) {
      delete data.joyshipOauth
      if (Object.keys(data).length === 0) {
        secureStorage.delete()
      } else {
        secureStorage.update(data)
      }
    }
  } catch (error) {
    logError(error)
  } finally {
    clearJoyshipTokenCache()
  }
}

/**
 * Returns true when Joyship OAuth is the active credential source.
 * Explicit external API keys / auth tokens in process.env take precedence only
 * when user settings didn't select Joyship (or if an external key overrides
 * auth outside settings).
 */
export function isJoyshipAuthActive(): boolean {
  if (isBareMode()) {
    return false
  }
  const settings = getSettings_DEPRECATED() || {}
  const tokens = getJoyshipTokens()
  if (!tokens?.accessToken) {
    return false
  }
  if (settings.apiKeyHelper) {
    return false
  }
  const authProvider = (settings as { authProvider?: string }).authProvider
  if (authProvider === 'joyship') {
    return true
  }
  if (authProvider === 'langrouter' || authProvider === 'custom') {
    return false
  }
  // If no conflicting env token is configured, activate stored Joyship OAuth.
  if (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY) {
    return false
  }
  return true
}

export function getJoyshipGatewayBaseUrlForActiveSession(): string {
  return getJoyshipTokens()?.gatewayBaseUrl || getJoyshipGatewayBaseUrl()
}

export function getJoyshipAccountInfo(): {
  user: JoyshipUserInfo
  organization: JoyshipOrganizationInfo
  expiresAt: number
  refreshIdleExpiresAt?: number | null
} | null {
  const tokens = getJoyshipTokens()
  if (!tokens) {
    return null
  }
  return {
    user: tokens.user,
    organization: tokens.organization,
    expiresAt: tokens.expiresAt,
    refreshIdleExpiresAt: tokens.refreshIdleExpiresAt,
  }
}

export function isJoyshipTokenExpiring(
  expiresAt: number | null | undefined,
  bufferMs = JOYSHIP_ACCESS_TOKEN_REFRESH_BUFFER_MS,
): boolean {
  if (!expiresAt) {
    return false
  }
  return Date.now() + bufferMs >= expiresAt
}

/**
 * Returns true if the stored Joyship OAuth token pair can still be used
 * immediately or refreshed without re-running browser authorization.
 */
export function hasReusableJoyshipTokens(
  tokens: JoyshipOAuthTokens | null | undefined,
  now = Date.now(),
): tokens is JoyshipOAuthTokens {
  if (!tokens?.accessToken || !tokens?.refreshToken) {
    return false
  }
  if (Number.isFinite(tokens.expiresAt) && tokens.expiresAt > now) {
    return true
  }
  if (
    typeof tokens.refreshExpiresAt === 'number' &&
    tokens.refreshExpiresAt <= now
  ) {
    return false
  }
  if (
    typeof tokens.refreshIdleExpiresAt === 'number' &&
    tokens.refreshIdleExpiresAt <= now
  ) {
    return false
  }
  return true
}

function normalizeTokenResponse(
  data: JoyshipTokenResponse,
  fallback: {
    authBaseUrl: string
    gatewayBaseUrl: string
    user?: JoyshipUserInfo
    organization?: JoyshipOrganizationInfo
    scopes?: string[]
  },
): JoyshipOAuthTokens {
  const now = Date.now()
  const scopes =
    data.scope?.split(/\s+/).filter(Boolean) ??
    fallback.scopes ??
    [...JOYSHIP_OAUTH_SCOPES]
  const user = data.user ?? fallback.user
  const organization = data.organization ?? fallback.organization
  if (!user || !organization) {
    throw new Error('Joyship server returned incomplete account metadata.')
  }
  if (
    !data.access_token?.startsWith(JOYSHIP_ACCESS_TOKEN_PREFIX) ||
    !data.refresh_token?.startsWith(JOYSHIP_REFRESH_TOKEN_PREFIX)
  ) {
    throw new Error(
      'Joyship server returned an unexpected token format. Please update Langcli and sign in again.',
    )
  }
  if (
    typeof data.expires_in !== 'number' ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in < 0
  ) {
    throw new Error('Joyship server returned an invalid token expiration.')
  }
  const refreshExpiresAt =
    typeof data.refresh_expires_in === 'number' &&
    Number.isFinite(data.refresh_expires_in) &&
    data.refresh_expires_in >= 0
      ? now + data.refresh_expires_in * 1000
      : null
  const refreshIdleExpiresAt =
    typeof data.refresh_idle_expires_in === 'number' &&
    Number.isFinite(data.refresh_idle_expires_in) &&
    data.refresh_idle_expires_in >= 0
      ? now + data.refresh_idle_expires_in * 1000
      : null
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: now + data.expires_in * 1000,
    refreshExpiresAt,
    refreshIdleExpiresAt,
    scopes,
    authBaseUrl: fallback.authBaseUrl,
    gatewayBaseUrl: (
      data.gateway_base_url ||
      fallback.gatewayBaseUrl ||
      getJoyshipGatewayBaseUrl()
    ).replace(/\/+$/, ''),
    user,
    organization,
  }
}

function extractApiErrorMessage(err: unknown, fallback: string): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as
      | { error_description?: string; message?: string; error?: string }
      | undefined
    return (
      data?.error_description ||
      data?.message ||
      data?.error ||
      err.message ||
      fallback
    )
  }
  return err instanceof Error ? err.message : fallback
}

export async function exchangeJoyshipAuthCode(params: {
  code: string
  codeVerifier: string
  state?: string
  authBaseUrl?: string
}): Promise<JoyshipOAuthTokens> {
  const authBaseUrl = (params.authBaseUrl || getJoyshipAuthBaseUrl()).replace(
    /\/+$/,
    '',
  )
  const rawInput = params.code.trim()
  if (!rawInput) {
    throw new Error('Please paste the temporary access token from Joyship.')
  }

  // Accept either raw "jlc_..." or optional "jlc_...#state" form.
  const [codePart, pastedState] = rawInput.split('#')
  const code = (codePart ?? '').trim()
  if (!code) {
    throw new Error('Invalid token format. Please copy the full token from Joyship.')
  }

  try {
    const response = await axios.post<JoyshipTokenResponse>(
      `${getJoyshipApiBaseUrl(authBaseUrl)}/cli-auth/langcli/exchange`,
      {
        code,
        code_verifier: params.codeVerifier,
        client_id: JOYSHIP_CLIENT_ID,
        ...(pastedState || params.state
          ? { state: pastedState || params.state }
          : {}),
      },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 15_000,
      },
    )

    const tokens = normalizeTokenResponse(response.data, {
      authBaseUrl,
      gatewayBaseUrl: getJoyshipGatewayBaseUrl(),
    })

    const saved = saveJoyshipTokens(tokens)
    if (!saved.success) {
      throw new Error(saved.warning || 'Failed to save Joyship OAuth tokens.')
    }
    return tokens
  } catch (err) {
    throw new Error(
      extractApiErrorMessage(err, 'Failed to verify Joyship access token.'),
    )
  }
}

async function invalidateIfDiskChanged(): Promise<void> {
  try {
    const { mtimeMs } = await stat(
      join(getClaudeConfigHomeDir(), '.credentials.json'),
    )
    if (mtimeMs !== lastCredentialsMtimeMs) {
      lastCredentialsMtimeMs = mtimeMs
      clearJoyshipTokenCache()
    }
  } catch {
    // Keychain storage (or file not created yet) — drop only the in-memory memo
    // so reads continue honoring the keychain helper's 30s TTL cache.
    cachedTokens = undefined
  }
}

/**
 * Refresh the Joyship access token safely across concurrent calls and
 * multiple terminal processes. Joyship rotates refresh tokens with reuse
 * detection, so acquiring a cross-process file lock and re-reading storage
 * inside the lock is mandatory to avoid accidentally revoking the session.
 */
export async function ensureFreshJoyshipAccessToken(
  options: { force?: boolean } = {},
): Promise<string | null> {
  if (!isJoyshipAuthActive()) {
    return null
  }

  if (!options.force) {
    await invalidateIfDiskChanged()
    const current = getJoyshipTokens()
    if (current && !isJoyshipTokenExpiring(current.expiresAt)) {
      return current.accessToken
    }
    if (pendingRefreshPromise) {
      return pendingRefreshPromise
    }
    const promise = refreshJoyshipTokenLocked(false, 0).finally(() => {
      pendingRefreshPromise = null
    })
    pendingRefreshPromise = promise
    return promise
  }

  return refreshJoyshipTokenLocked(true, 0)
}

async function refreshJoyshipTokenLocked(
  force: boolean,
  retryCount: number,
): Promise<string | null> {
  const MAX_RETRIES = 5
  await invalidateIfDiskChanged()

  const initial = await getJoyshipTokensAsync()
  if (!initial?.refreshToken) {
    return null
  }
  if (!force && !isJoyshipTokenExpiring(initial.expiresAt)) {
    return initial.accessToken
  }

  const configDir = getClaudeConfigHomeDir()
  await mkdir(configDir, { recursive: true })
  const lockPath = join(configDir, '.joyship-refresh-lock')

  let release: (() => Promise<void>) | undefined
  try {
    release = await lockfile.lock(configDir, { lockfilePath: lockPath })
  } catch (err) {
    if ((err as { code?: string }).code === 'ELOCKED' && retryCount < MAX_RETRIES) {
      await sleep(500 + Math.random() * 500)
      return refreshJoyshipTokenLocked(force, retryCount + 1)
    }
    logError(err)
    clearJoyshipTokenCache()
    const latest = await getJoyshipTokensAsync()
    return latest?.accessToken ?? initial.accessToken
  }

  try {
    // Re-read after acquiring lock in case another process already rotated.
    clearJoyshipTokenCache()
    const locked = await getJoyshipTokensAsync()
    if (!locked?.refreshToken) {
      return null
    }
    if (!force && !isJoyshipTokenExpiring(locked.expiresAt)) {
      return locked.accessToken
    }
    if (force && locked.accessToken !== initial.accessToken) {
      return locked.accessToken
    }

    const authBaseUrl = (locked.authBaseUrl || getJoyshipAuthBaseUrl()).replace(
      /\/+$/,
      '',
    )
    const response = await axios.post<JoyshipTokenResponse>(
      `${getJoyshipApiBaseUrl(authBaseUrl)}/cli-auth/token/refresh`,
      { refresh_token: locked.refreshToken },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 15_000,
      },
    )

    const refreshed = normalizeTokenResponse(response.data, {
      authBaseUrl,
      gatewayBaseUrl: locked.gatewayBaseUrl || getJoyshipGatewayBaseUrl(),
      user: locked.user,
      organization: locked.organization,
      scopes: locked.scopes,
    })
    saveJoyshipTokens(refreshed)
    return refreshed.accessToken
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 401) {
      const errorData = err.response.data as
        | { error?: string; error_description?: string }
        | undefined
      if (errorData?.error === 'invalid_grant') {
        clearJoyshipTokensLocal()
        throw new JoyshipAuthExpiredError(
          errorData.error_description
            ? `Joyship login expired (${errorData.error_description}). Please run /login and select Joyship OAuth.`
            : undefined,
        )
      }
    }
    logError(err)
    // Check if another process refreshed while we hit a transient error.
    clearJoyshipTokenCache()
    const latest = await getJoyshipTokensAsync()
    if (latest && !isJoyshipTokenExpiring(latest.expiresAt)) {
      return latest.accessToken
    }
    throw err
  } finally {
    if (release) {
      try {
        await release()
      } catch {
        // Ignore lock release failures.
      }
    }
  }
}

export function handleJoyship401Error(
  failedAccessToken: string,
): Promise<boolean> {
  const existing = pending401Handlers.get(failedAccessToken)
  if (existing) {
    return existing
  }
  const promise = handleJoyship401ErrorImpl(failedAccessToken).finally(() => {
    pending401Handlers.delete(failedAccessToken)
  })
  pending401Handlers.set(failedAccessToken, promise)
  return promise
}

async function handleJoyship401ErrorImpl(
  failedAccessToken: string,
): Promise<boolean> {
  clearJoyshipTokenCache()
  const current = await getJoyshipTokensAsync()
  if (!current?.refreshToken) {
    return false
  }
  if (current.accessToken !== failedAccessToken) {
    return true
  }
  try {
    const newToken = await ensureFreshJoyshipAccessToken({ force: true })
    return Boolean(newToken && newToken !== failedAccessToken)
  } catch (err) {
    if (err instanceof JoyshipAuthExpiredError) {
      return false
    }
    logError(err)
    return false
  }
}

export async function logoutJoyship(): Promise<void> {
  const tokens = await getJoyshipTokensAsync()
  if (tokens?.refreshToken) {
    const authBaseUrl = (tokens.authBaseUrl || getJoyshipAuthBaseUrl()).replace(
      /\/+$/,
      '',
    )
    try {
      await axios.post(
        `${getJoyshipApiBaseUrl(authBaseUrl)}/cli-auth/token/revoke`,
        { token: tokens.refreshToken },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 10_000,
        },
      )
    } catch (error) {
      logForDebugging(
        `Failed to revoke Joyship token remotely: ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
    }
  }
  clearJoyshipTokensLocal()
}
