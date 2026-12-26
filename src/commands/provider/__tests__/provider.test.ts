import { describe, expect, test } from 'bun:test'
import { getProviderOptions } from '../provider.js'

const validJoyshipTokens = {
  accessToken: 'jla_ok',
  refreshToken: 'jlr_ok',
  expiresAt: Date.now() + 3600_000,
  scopes: ['llm:invoke', 'web:search', 'web:fetch', 'profile:read'],
  authBaseUrl: 'https://joyship.org',
  gatewayBaseUrl: 'https://api.joyship.org',
  user: { id: 'u1', email: 'dev@example.com' },
  organization: {
    id: 'org1',
    name: 'Acme',
    role: 'owner',
    hasPurchasedCredits: true,
  },
}

describe('getProviderOptions', () => {
  test('marks all three providers available and highlights active provider', () => {
    const options = getProviderOptions({
      joyshipTokens: validJoyshipTokens,
      settings: {
        authProvider: 'joyship',
        env: {
          ANTHROPIC_BASE_URL: 'https://api.langrouter.ai',
          ANTHROPIC_AUTH_TOKEN: 'lr_secret',
        },
        modelProviders: {
          openai: [{ id: 'deepseek-v4-pro[1m]' }],
        },
      },
      activeProvider: 'joyship',
      processEnv: {},
    })

    expect(options.map(o => ({ value: o.value, label: o.label, available: o.available }))).toEqual([
      { value: 'langrouter', label: 'langrouter', available: true },
      { value: 'joyship', label: 'joyship (active)', available: true },
      { value: 'custom', label: 'custom', available: true },
    ])
    expect(options[0]?.description).not.toContain('lr_secret')
    expect(options[1]?.description).toContain('Acme')
    expect(options[2]?.firstCustomModelId).toBe('deepseek-v4-pro[1m]')
  })

  test('shows trial restriction for unrecharged Joyship org and marks expired tokens unavailable', () => {
    const trialOpts = getProviderOptions({
      joyshipTokens: {
        ...validJoyshipTokens,
        organization: {
          ...validJoyshipTokens.organization,
          hasPurchasedCredits: false,
        },
      },
      settings: {},
      activeProvider: null,
      processEnv: {},
    })
    expect(trialOpts[1]?.available).toBe(true)
    expect(trialOpts[1]?.description).toContain('trial: langrouter/auto')

    const expiredOpts = getProviderOptions({
      joyshipTokens: {
        ...validJoyshipTokens,
        expiresAt: Date.now() - 1000,
        refreshExpiresAt: Date.now() - 1000,
      },
      settings: {},
      activeProvider: null,
      processEnv: {},
    })
    expect(expiredOpts[1]?.available).toBe(false)
  })

  test('treats non-langrouter ANTHROPIC_BASE_URL as unavailable for langrouter and detects custom OPENAI_BASE_URL', () => {
    const opts = getProviderOptions({
      joyshipTokens: null,
      settings: {
        env: {
          ANTHROPIC_BASE_URL: 'https://evil-langrouter.ai',
          ANTHROPIC_AUTH_TOKEN: 'key',
          OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
        },
      },
      activeProvider: 'custom',
      processEnv: {},
    })
    expect(opts[0]?.available).toBe(false)
    expect(opts[2]?.available).toBe(true)
    expect(opts[2]?.label).toBe('custom (active)')
  })
})
