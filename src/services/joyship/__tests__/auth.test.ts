import { describe, expect, test, mock, beforeEach } from 'bun:test'
import { createHash } from 'crypto'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const mockStorage = new Map<string, any>()
const mockSettings: { current: Record<string, any> } = { current: {} }
const mockAxiosPost = mock(async (..._args: any[]) => ({ data: {} }))
const mockLockRelease = mock(async () => {})
const mockLock = mock(async () => mockLockRelease)
const mockClearKeychainCache = mock(() => {})
let mockUpdateResult: { success: boolean; warning?: string } = { success: true }

mock.module('../../../utils/secureStorage/index.js', () => ({
  getSecureStorage: () => ({
    name: 'mock-storage',
    read: () => mockStorage.get('data') ?? null,
    readAsync: async () => mockStorage.get('data') ?? null,
    update: (data: any) => {
      if (!mockUpdateResult.success) {
        return mockUpdateResult
      }
      mockStorage.set('data', structuredClone(data))
      return mockUpdateResult
    },
    delete: () => {
      mockStorage.delete('data')
      return true
    },
  }),
}))

mock.module('../../../utils/secureStorage/macOsKeychainHelpers.js', () => ({
  clearKeychainCache: mockClearKeychainCache,
}))

mock.module('../../../utils/settings/settings.js', () => ({
  getSettings_DEPRECATED: () => mockSettings.current,
}))

mock.module('../../../utils/lockfile.js', () => ({
  lock: mockLock,
}))

mock.module('../../../utils/sleep.js', () => ({
  sleep: async () => {},
}))

mock.module('axios', () => ({
  default: {
    post: mockAxiosPost,
    isAxiosError: (err: any) => Boolean(err?.isAxiosError),
  },
  isAxiosError: (err: any) => Boolean(err?.isAxiosError),
}))

const joyshipAuth = await import('../auth.js')

describe('Joyship OAuth service', () => {
  beforeEach(() => {
    mockStorage.clear()
    mockSettings.current = {}
    mockAxiosPost.mockReset()
    mockLock.mockReset()
    mockLock.mockImplementation(async () => mockLockRelease)
    mockLockRelease.mockReset()
    mockLockRelease.mockImplementation(async () => {})
    mockClearKeychainCache.mockReset()
    mockUpdateResult = { success: true }
    joyshipAuth.clearJoyshipTokenCache()
    mockClearKeychainCache.mockReset()
    delete process.env.JOYSHIP_AUTH_URL
    delete process.env.JOYSHIP_API_URL
    delete process.env.JOYSHIP_GATEWAY_URL
    delete process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.CLAUDE_CONFIG_DIR
  })

  test('createJoyshipAuthRequest builds valid PKCE S256 authorize URL', () => {
    const req = joyshipAuth.createJoyshipAuthRequest()
    const parsed = new URL(req.authUrl)

    expect(parsed.origin).toBe('https://joyship.org')
    expect(parsed.pathname).toBe('/oauth/langcli')
    expect(parsed.searchParams.get('client_id')).toBe('langcli')
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256')
    expect(parsed.searchParams.get('state')).toBe(req.state)
    expect(parsed.searchParams.get('scope')).toContain('llm:invoke')
    expect(parsed.searchParams.get('scope')).toContain('web:search')
    expect(parsed.searchParams.get('scope')).toContain('web:fetch')

    const expectedChallenge = createHash('sha256')
      .update(req.codeVerifier)
      .digest('base64url')
    expect(parsed.searchParams.get('code_challenge')).toBe(expectedChallenge)
  })

  test('exchangeJoyshipAuthCode exchanges pasted token and persists jla_/jlr_ joyshipOauth separately', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        access_token: 'jla_access_1',
        refresh_token: 'jlr_refresh_1',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_expires_in: 180 * 86400,
        refresh_idle_expires_in: 30 * 86400,
        scope: 'llm:invoke web:search web:fetch profile:read',
        gateway_base_url: 'https://api.joyship.org',
        user: { id: 'u1', email: 'dev@example.com', name: 'Dev' },
        organization: {
          id: 'org1',
          name: 'Acme',
          role: 'owner',
          hasPurchasedCredits: true,
          allowedModels: null,
          totalAvailableCredits: 12.5,
        },
      },
    })

    const tokens = await joyshipAuth.exchangeJoyshipAuthCode({
      code: '  jlc_temp_code  ',
      codeVerifier: 'v'.repeat(43),
      state: 'st_1234567890abcdef',
    })

    expect(tokens.accessToken).toBe('jla_access_1')
    expect(tokens.organization.id).toBe('org1')
    expect(mockStorage.get('data')?.joyshipOauth?.accessToken).toBe(
      'jla_access_1',
    )
    expect(mockStorage.get('data')?.claudeAiOauth).toBeUndefined()
    expect(mockAxiosPost).toHaveBeenCalledTimes(1)
    expect(mockAxiosPost.mock.calls[0]?.[0]).toBe(
      'https://joyship.org/api/cli-auth/langcli/exchange',
    )
    expect(mockAxiosPost.mock.calls[0]?.[1]).toEqual({
      code: 'jlc_temp_code',
      code_verifier: 'v'.repeat(43),
      client_id: 'langcli',
      state: 'st_1234567890abcdef',
    })
  })

  test('rejects legacy jca_/jcr_ tokens in storage and unexpected prefixes from server', async () => {
    mockStorage.set('data', {
      joyshipOauth: {
        accessToken: 'jca_legacy',
        refreshToken: 'jcr_legacy',
        expiresAt: Date.now() + 3600_000,
        scopes: ['llm:invoke'],
        authBaseUrl: 'https://joyship.org',
        gatewayBaseUrl: 'https://api.joyship.org',
        user: { id: 'u1', email: 'dev@example.com' },
        organization: { id: 'org1', name: 'Acme', role: 'owner' },
      },
    })

    expect(joyshipAuth.getJoyshipTokens()).toBeNull()
    expect(await joyshipAuth.getJoyshipTokensAsync()).toBeNull()

    mockAxiosPost.mockResolvedValueOnce({
      data: {
        access_token: 'jca_wrong',
        refresh_token: 'jcr_wrong',
        token_type: 'Bearer',
        expires_in: 3600,
        user: { id: 'u1', email: 'dev@example.com' },
        organization: { id: 'org1', name: 'Acme', role: 'owner' },
      },
    })
    await expect(
      joyshipAuth.exchangeJoyshipAuthCode({
        code: 'jlc_temp_code',
        codeVerifier: 'v'.repeat(43),
        state: 'st_1234567890abcdef',
      }),
    ).rejects.toThrow('unexpected token format')
  })

  test('getJoyshipDefaultModelForTokens restricts unrecharged orgs to langrouter/auto', () => {
    const base = {
      accessToken: 'jla_ok',
      refreshToken: 'jlr_ok',
      expiresAt: Date.now() + 3600_000,
      scopes: ['llm:invoke'],
      authBaseUrl: 'https://joyship.org',
      gatewayBaseUrl: 'https://api.joyship.org',
      user: { id: 'u1', email: 'dev@example.com' },
    }
    expect(
      joyshipAuth.getJoyshipDefaultModelForTokens({
        ...base,
        organization: {
          id: 'org1',
          name: 'Trial',
          role: 'owner',
          hasPurchasedCredits: false,
        },
      }),
    ).toBe('langrouter/auto')
    expect(
      joyshipAuth.getJoyshipDefaultModelForTokens({
        ...base,
        organization: {
          id: 'org2',
          name: 'Paid',
          role: 'owner',
          hasPurchasedCredits: true,
        },
      }),
    ).toBe('deepseek-flash')
  })

  test('ensureFreshJoyshipAccessToken refreshes expiring token under lock', async () => {
    joyshipAuth.saveJoyshipTokens({
      accessToken: 'jla_old',
      refreshToken: 'jlr_old',
      expiresAt: Date.now() + 60_000, // within 5 min buffer
      scopes: ['llm:invoke', 'web:search', 'web:fetch', 'profile:read'],
      authBaseUrl: 'https://joyship.org',
      gatewayBaseUrl: 'https://api.joyship.org',
      user: { id: 'u1', email: 'dev@example.com' },
      organization: { id: 'org1', name: 'Acme', role: 'developer' },
    })

    mockAxiosPost.mockResolvedValueOnce({
      data: {
        access_token: 'jla_new',
        refresh_token: 'jlr_new',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_expires_in: 180 * 86400,
        refresh_idle_expires_in: 30 * 86400,
        scope: 'llm:invoke web:search web:fetch profile:read',
      },
    })

    const fresh = await joyshipAuth.ensureFreshJoyshipAccessToken()
    expect(fresh).toBe('jla_new')
    expect(mockLock).toHaveBeenCalledTimes(1)
    expect(mockLockRelease).toHaveBeenCalledTimes(1)
    expect(mockStorage.get('data')?.joyshipOauth?.refreshToken).toBe('jlr_new')
  })

  test('ensureFreshJoyshipAccessToken clears credentials and throws JoyshipAuthExpiredError on invalid_grant', async () => {
    joyshipAuth.saveJoyshipTokens({
      accessToken: 'jla_old',
      refreshToken: 'jlr_expired',
      expiresAt: Date.now() - 1000,
      scopes: ['llm:invoke', 'web:search', 'web:fetch', 'profile:read'],
      authBaseUrl: 'https://joyship.org',
      gatewayBaseUrl: 'https://api.joyship.org',
      user: { id: 'u1', email: 'dev@example.com' },
      organization: { id: 'org1', name: 'Acme', role: 'developer' },
    })

    mockAxiosPost.mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 401,
        data: { error: 'invalid_grant', error_description: 'Refresh token expired.' },
      },
    })

    await expect(joyshipAuth.ensureFreshJoyshipAccessToken()).rejects.toThrow(
      joyshipAuth.JoyshipAuthExpiredError,
    )
    expect(mockStorage.get('data')).toBeUndefined()
  })

  test('isJoyshipAuthActive prioritizes explicit joyship authProvider even if env token exists', () => {
    joyshipAuth.saveJoyshipTokens({
      accessToken: 'jla_ok',
      refreshToken: 'jlr_ok',
      expiresAt: Date.now() + 3600_000,
      scopes: ['llm:invoke'],
      authBaseUrl: 'https://joyship.org',
      gatewayBaseUrl: 'https://api.joyship.org',
      user: { id: 'u1', email: 'dev@example.com' },
      organization: { id: 'org1', name: 'Acme', role: 'owner' },
    })
    process.env.ANTHROPIC_AUTH_TOKEN = 'legacy_key'
    expect(joyshipAuth.isJoyshipAuthActive()).toBe(false)

    mockSettings.current = { authProvider: 'joyship' }
    expect(joyshipAuth.isJoyshipAuthActive()).toBe(true)

    delete process.env.ANTHROPIC_AUTH_TOKEN
    mockSettings.current = { authProvider: 'langrouter' }
    expect(joyshipAuth.isJoyshipAuthActive()).toBe(false)

    mockSettings.current = { authProvider: 'custom' }
    expect(joyshipAuth.isJoyshipAuthActive()).toBe(false)
  })

  test('JOYSHIP_API_URL overrides exchange, refresh, and revoke endpoints', async () => {
    process.env.JOYSHIP_API_URL = 'https://api-override.example.com/custom/'
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        access_token: 'jla_1',
        refresh_token: 'jlr_1',
        token_type: 'Bearer',
        expires_in: 60,
        scope: 'llm:invoke',
        user: { id: 'u1', email: 'dev@example.com' },
        organization: { id: 'org1', name: 'Acme', role: 'owner' },
      },
    })

    await joyshipAuth.exchangeJoyshipAuthCode({
      code: 'jlc_code',
      codeVerifier: 'v'.repeat(43),
      state: 'st_1234567890abcdef',
    })
    expect(mockAxiosPost.mock.calls[0]?.[0]).toBe(
      'https://api-override.example.com/custom/cli-auth/langcli/exchange',
    )

    mockAxiosPost.mockResolvedValueOnce({
      data: {
        access_token: 'jla_2',
        refresh_token: 'jlr_2',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'llm:invoke',
      },
    })
    await joyshipAuth.ensureFreshJoyshipAccessToken()
    expect(mockAxiosPost.mock.calls[1]?.[0]).toBe(
      'https://api-override.example.com/custom/cli-auth/token/refresh',
    )

    mockAxiosPost.mockResolvedValueOnce({ data: { success: true } })
    await joyshipAuth.logoutJoyship()
    expect(mockAxiosPost.mock.calls[2]?.[0]).toBe(
      'https://api-override.example.com/custom/cli-auth/token/revoke',
    )
  })

  test('ensureFreshJoyshipAccessToken invalidates cache when .credentials.json mtime changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joyship-auth-mtime-'))
    const credPath = join(dir, '.credentials.json')
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const baseTime = new Date('2026-01-01T00:00:00Z')
      writeFileSync(credPath, '{}')
      utimesSync(credPath, baseTime, baseTime)

      const validBase = {
        refreshToken: 'jlr_1',
        expiresAt: Date.now() + 3600_000,
        scopes: ['llm:invoke'],
        authBaseUrl: 'https://joyship.org',
        gatewayBaseUrl: 'https://api.joyship.org',
        user: { id: 'u1', email: 'dev@example.com' },
        organization: { id: 'org1', name: 'Acme', role: 'owner' },
      }
      joyshipAuth.saveJoyshipTokens({ ...validBase, accessToken: 'jla_first' })
      expect(await joyshipAuth.ensureFreshJoyshipAccessToken()).toBe('jla_first')

      mockStorage.set('data', {
        joyshipOauth: { ...validBase, accessToken: 'jla_second' },
      })
      const nextTime = new Date(baseTime.getTime() + 5000)
      utimesSync(credPath, nextTime, nextTime)

      expect(await joyshipAuth.ensureFreshJoyshipAccessToken()).toBe('jla_second')
      expect(mockAxiosPost).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('ensureFreshJoyshipAccessToken re-reads latest token after lock retries are exhausted', async () => {
    const expiredBase = {
      expiresAt: Date.now() - 1000,
      scopes: ['llm:invoke'],
      authBaseUrl: 'https://joyship.org',
      gatewayBaseUrl: 'https://api.joyship.org',
      user: { id: 'u1', email: 'dev@example.com' },
      organization: { id: 'org1', name: 'Acme', role: 'developer' },
    }
    joyshipAuth.saveJoyshipTokens({
      ...expiredBase,
      accessToken: 'jla_stale',
      refreshToken: 'jlr_stale',
    })

    let calls = 0
    mockLock.mockImplementation(async () => {
      calls++
      if (calls === 6) {
        mockStorage.set('data', {
          joyshipOauth: {
            ...expiredBase,
            accessToken: 'jla_rotated_by_peer',
            refreshToken: 'jlr_rotated_by_peer',
            expiresAt: Date.now() + 3600_000,
          },
        })
      }
      const err = new Error('ELOCKED') as Error & { code: string }
      err.code = 'ELOCKED'
      throw err
    })

    const token = await joyshipAuth.ensureFreshJoyshipAccessToken()
    expect(token).toBe('jla_rotated_by_peer')
    expect(mockLock).toHaveBeenCalledTimes(6)
    expect(mockAxiosPost).not.toHaveBeenCalled()
  })

  test('exchangeJoyshipAuthCode fails closed when saving tokens fails', async () => {
    mockUpdateResult = { success: false, warning: 'disk full' }
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        access_token: 'jla_unsaved',
        refresh_token: 'jlr_unsaved',
        token_type: 'Bearer',
        expires_in: 3600,
        user: { id: 'u1', email: 'dev@example.com' },
        organization: { id: 'org1', name: 'Acme', role: 'owner' },
      },
    })

    await expect(
      joyshipAuth.exchangeJoyshipAuthCode({
        code: 'jlc_code',
        codeVerifier: 'v'.repeat(43),
        state: 'st_1234567890abcdef',
      }),
    ).rejects.toThrow('disk full')
    expect(joyshipAuth.getJoyshipTokens()).toBeNull()
    expect(mockStorage.get('data')).toBeUndefined()
  })

  test('exchangeJoyshipAuthCode rejects invalid expires_in and nullifies non-finite refresh TTLs', async () => {
    for (const badExpires of [undefined, NaN, -1]) {
      mockAxiosPost.mockResolvedValueOnce({
        data: {
          access_token: 'jla_bad',
          refresh_token: 'jlr_bad',
          token_type: 'Bearer',
          expires_in: badExpires,
          user: { id: 'u1', email: 'dev@example.com' },
          organization: { id: 'org1', name: 'Acme', role: 'owner' },
        },
      })
      await expect(
        joyshipAuth.exchangeJoyshipAuthCode({
          code: 'jlc_code',
          codeVerifier: 'v'.repeat(43),
          state: 'st_1234567890abcdef',
        }),
      ).rejects.toThrow('invalid token expiration')
    }

    mockAxiosPost.mockResolvedValueOnce({
      data: {
        access_token: 'jla_ok',
        refresh_token: 'jlr_ok',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_expires_in: NaN,
        refresh_idle_expires_in: Infinity,
        user: { id: 'u1', email: 'dev@example.com' },
        organization: { id: 'org1', name: 'Acme', role: 'owner' },
      },
    })
    const tokens = await joyshipAuth.exchangeJoyshipAuthCode({
      code: 'jlc_code',
      codeVerifier: 'v'.repeat(43),
      state: 'st_1234567890abcdef',
    })
    expect(tokens.refreshExpiresAt).toBeNull()
    expect(tokens.refreshIdleExpiresAt).toBeNull()
    expect(Number.isFinite(tokens.expiresAt)).toBe(true)
  })

  test('ensureFreshJoyshipAccessToken does not clear keychain cache when .credentials.json is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joyship-auth-keychain-'))
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      joyshipAuth.saveJoyshipTokens({
        accessToken: 'jla_keychain',
        refreshToken: 'jlr_keychain',
        expiresAt: Date.now() + 3600_000,
        scopes: ['llm:invoke'],
        authBaseUrl: 'https://joyship.org',
        gatewayBaseUrl: 'https://api.joyship.org',
        user: { id: 'u1', email: 'dev@example.com' },
        organization: { id: 'org1', name: 'Acme', role: 'owner' },
      })
      mockClearKeychainCache.mockReset()

      const token = await joyshipAuth.ensureFreshJoyshipAccessToken()
      expect(token).toBe('jla_keychain')
      expect(mockClearKeychainCache).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('hasReusableJoyshipTokens checks access and refresh expiry ceilings', () => {
    const now = Date.now()
    const base = {
      accessToken: 'jla_ok',
      refreshToken: 'jlr_ok',
      scopes: ['llm:invoke'],
      authBaseUrl: 'https://joyship.org',
      gatewayBaseUrl: 'https://api.joyship.org',
      user: { id: 'u1', email: 'dev@example.com' },
      organization: { id: 'org1', name: 'Acme', role: 'owner' },
    }

    expect(joyshipAuth.hasReusableJoyshipTokens(null, now)).toBe(false)
    expect(
      joyshipAuth.hasReusableJoyshipTokens(
        { ...base, refreshToken: '', expiresAt: now + 60_000 },
        now,
      ),
    ).toBe(false)
    expect(
      joyshipAuth.hasReusableJoyshipTokens(
        {
          ...base,
          expiresAt: now + 60_000,
          refreshExpiresAt: now - 1000,
        },
        now,
      ),
    ).toBe(true)
    expect(
      joyshipAuth.hasReusableJoyshipTokens(
        {
          ...base,
          expiresAt: now - 1000,
          refreshExpiresAt: now + 86_400_000,
          refreshIdleExpiresAt: now + 3_600_000,
        },
        now,
      ),
    ).toBe(true)
    expect(
      joyshipAuth.hasReusableJoyshipTokens(
        {
          ...base,
          expiresAt: now - 1000,
          refreshIdleExpiresAt: now - 1,
        },
        now,
      ),
    ).toBe(false)
    expect(
      joyshipAuth.hasReusableJoyshipTokens(
        {
          ...base,
          expiresAt: now - 1000,
          refreshExpiresAt: now - 1,
        },
        now,
      ),
    ).toBe(false)
  })
})
