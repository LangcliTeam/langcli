import { describe, expect, test } from 'bun:test'
import { resolveActiveProviderLabel } from '../ProviderIndicator.js'

describe('resolveActiveProviderLabel', () => {
  test('prefers custom for custom:* models even when Joyship auth is active', () => {
    expect(
      resolveActiveProviderLabel({
        model: 'custom:deepseek-v4-pro[1m]',
        authProvider: 'joyship',
        joyshipAuthActive: true,
        processEnv: { ANTHROPIC_BASE_URL: 'https://api.langrouter.ai' },
      }),
    ).toBe('custom')
  })

  test('returns joyship when Joyship OAuth is active even if LangRouter env is preserved', () => {
    expect(
      resolveActiveProviderLabel({
        model: 'deepseek-flash',
        authProvider: 'joyship',
        joyshipAuthActive: true,
        processEnv: {
          ANTHROPIC_BASE_URL: 'https://api.langrouter.ai',
          ANTHROPIC_AUTH_TOKEN: 'lr_key',
        },
      }),
    ).toBe('joyship')
  })

  test('respects explicit langrouter and custom authProvider values', () => {
    expect(
      resolveActiveProviderLabel({
        model: 'langrouter/auto',
        authProvider: 'langrouter',
        joyshipAuthActive: false,
        processEnv: {},
      }),
    ).toBe('langrouter')

    expect(
      resolveActiveProviderLabel({
        model: 'deepseek-flash',
        authProvider: 'custom',
        joyshipAuthActive: false,
        processEnv: {},
      }),
    ).toBe('custom')
  })

  test('infers provider from base URL hostname safely', () => {
    expect(
      resolveActiveProviderLabel({
        model: 'deepseek-flash',
        joyshipAuthActive: false,
        processEnv: { ANTHROPIC_BASE_URL: 'https://api.langrouter.ai' },
      }),
    ).toBe('langrouter')

    expect(
      resolveActiveProviderLabel({
        model: 'deepseek-flash',
        joyshipAuthActive: false,
        settingsEnv: { ANTHROPIC_BASE_URL: 'https://api.joyship.org' },
        processEnv: {},
      }),
    ).toBe('joyship')

    // Rejects lookalike domains (classified as custom instead of langrouter/joyship).
    expect(
      resolveActiveProviderLabel({
        model: 'deepseek-flash',
        joyshipAuthActive: false,
        processEnv: { ANTHROPIC_BASE_URL: 'https://evil-langrouter.ai' },
      }),
    ).toBe('custom')

    expect(
      resolveActiveProviderLabel({
        model: 'deepseek-flash',
        joyshipAuthActive: false,
        processEnv: { OPENAI_BASE_URL: 'https://api.deepseek.com/v1' },
      }),
    ).toBe('custom')
  })

  test('returns null for first-party Anthropic, cloud providers, or unset env', () => {
    expect(
      resolveActiveProviderLabel({
        model: 'claude-opus-5',
        joyshipAuthActive: false,
        processEnv: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
      }),
    ).toBeNull()

    expect(
      resolveActiveProviderLabel({
        model: 'claude-opus-5',
        joyshipAuthActive: false,
        processEnv: { CLAUDE_CODE_USE_BEDROCK: '1' },
      }),
    ).toBeNull()

    expect(
      resolveActiveProviderLabel({
        model: 'deepseek-flash',
        joyshipAuthActive: false,
        processEnv: {},
      }),
    ).toBeNull()
  })
})
