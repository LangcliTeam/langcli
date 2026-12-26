import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as joyshipAuth from '../../../services/joyship/auth.js'
import * as settingsModule from '../../settings/settings.js'
import { DEEPSEEK_V4_FLASH_CONFIG } from '../configs.js'
import { getDefaultHaikuModel, getSmallFastModel } from '../model.js'

describe('getDefaultHaikuModel / getSmallFastModel Joyship trial restriction', () => {
  let isJoyshipActiveSpy: ReturnType<typeof spyOn>
  let getJoyshipTokensSpy: ReturnType<typeof spyOn>
  let getSettingsSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
    delete process.env.ANTHROPIC_SMALL_FAST_MODEL
    delete process.env.ANTHROPIC_MODEL
    isJoyshipActiveSpy = spyOn(
      joyshipAuth,
      'isJoyshipAuthActive',
    ).mockReturnValue(false)
    getJoyshipTokensSpy = spyOn(
      joyshipAuth,
      'getJoyshipTokens',
    ).mockReturnValue(null)
    getSettingsSpy = spyOn(
      settingsModule,
      'getSettings_DEPRECATED',
    ).mockReturnValue({})
  })

  afterEach(() => {
    isJoyshipActiveSpy.mockRestore()
    getJoyshipTokensSpy.mockRestore()
    getSettingsSpy.mockRestore()
    delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
    delete process.env.ANTHROPIC_SMALL_FAST_MODEL
    delete process.env.ANTHROPIC_MODEL
  })

  test('returns langrouter/auto for unrecharged Joyship trial orgs', () => {
    isJoyshipActiveSpy.mockReturnValue(true)
    getJoyshipTokensSpy.mockReturnValue({
      organization: { hasPurchasedCredits: false },
    } as any)

    expect(getDefaultHaikuModel()).toBe('langrouter/auto')
    expect(getSmallFastModel()).toBe('langrouter/auto')
  })

  test('returns default flash model for paid or unspecified credit orgs', () => {
    isJoyshipActiveSpy.mockReturnValue(true)
    getJoyshipTokensSpy.mockReturnValueOnce({
      organization: { hasPurchasedCredits: true },
    } as any)
    expect(getDefaultHaikuModel()).toBe(DEEPSEEK_V4_FLASH_CONFIG)

    getJoyshipTokensSpy.mockReturnValueOnce({
      organization: {},
    } as any)
    expect(getDefaultHaikuModel()).toBe(DEEPSEEK_V4_FLASH_CONFIG)
  })

  test('ignores stored trial flag when Joyship auth is inactive', () => {
    isJoyshipActiveSpy.mockReturnValue(false)
    getJoyshipTokensSpy.mockReturnValue({
      organization: { hasPurchasedCredits: false },
    } as any)

    expect(getDefaultHaikuModel()).toBe(DEEPSEEK_V4_FLASH_CONFIG)
  })

  test('respects custom model setting and explicit env overrides', () => {
    isJoyshipActiveSpy.mockReturnValue(true)
    getJoyshipTokensSpy.mockReturnValue({
      organization: { hasPurchasedCredits: false },
    } as any)

    getSettingsSpy.mockReturnValue({ model: 'custom:my-fast-model' })
    expect(getDefaultHaikuModel()).toBe('custom:my-fast-model')

    getSettingsSpy.mockReturnValue({})
    process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'env-haiku'
    expect(getDefaultHaikuModel()).toBe('env-haiku')

    process.env.ANTHROPIC_SMALL_FAST_MODEL = 'env-small-fast'
    expect(getSmallFastModel()).toBe('env-small-fast')
  })
})
