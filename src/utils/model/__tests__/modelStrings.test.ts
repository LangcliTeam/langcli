import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { resetModelStringsForTestingOnly } from 'src/bootstrap/state.js'
import * as settingsModule from '../../settings/settings.js'
import { getModelMaxOutputTokens, has1mContext } from '../../context.js'
import { ALL_MODEL_CONFIGS, isBuiltInOpenAIModel } from '../configs.js'
import {
  normalizeModelStringForAPI,
  parseUserSpecifiedModel,
} from '../model.js'
import { getModelStrings } from '../modelStrings.js'
import { getAPIProvider, getRequestModelId } from '../providers.js'

describe('getModelStrings', () => {
  let getInitialSettingsSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    resetModelStringsForTestingOnly()
    getInitialSettingsSpy = spyOn(
      settingsModule,
      'getInitialSettings',
    ).mockReturnValue({})
  })

  afterEach(() => {
    getInitialSettingsSpy.mockRestore()
    resetModelStringsForTestingOnly()
  })

  test('returns plain model ID strings from ALL_MODEL_CONFIGS instead of undefined', () => {
    const ms = getModelStrings()
    expect(ms.deepseekFlash).toBe(ALL_MODEL_CONFIGS.deepseekFlash)
    expect(ms.claudeOpus4).toBe(ALL_MODEL_CONFIGS.claudeOpus4)
    expect(ms.claudeOpus5).toBe(ALL_MODEL_CONFIGS.claudeOpus5)
    expect(ms.moonshot31).toBe(ALL_MODEL_CONFIGS.moonshot31)
    expect(ms.minimax).toBe(ALL_MODEL_CONFIGS.minimax)
  })

  for (const alias of ['deepseek', 'moonshot', 'minimax']) {
    test(`${alias}[1m] preserves the provider, authentication and output limits`, () => {
      const plain = parseUserSpecifiedModel(alias)
      const extended = parseUserSpecifiedModel(`${alias}[1m]`)
      expect(extended).toBe(`${plain}[1m]`)
      expect(getAPIProvider(extended)).toBe('openai')
      expect(isBuiltInOpenAIModel(extended)).toBe(true)
      expect(normalizeModelStringForAPI(extended)).toBe(plain)
      expect(getModelMaxOutputTokens(extended)).toEqual(
        getModelMaxOutputTokens(plain),
      )
    })
  }

  test('window tags preserve Anthropic and custom model routing', () => {
    expect(getAPIProvider('claude-opus-5-5[1M]')).toBe('firstParty')
    expect(isBuiltInOpenAIModel('custom:deepseek-flash[1m]')).toBe(false)
  })

  test('disabling 1M only affects window eligibility, including mixed-case aliases', () => {
    const saved = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
    try {
      process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1'
      for (const alias of ['DeepSeek', 'MoonShot', 'MiniMax']) {
        const plain = parseUserSpecifiedModel(alias)
        for (const tag of ['[1M]', '[2m]']) {
          const model = parseUserSpecifiedModel(` ${alias}${tag} `)
          expect(model).toBe(plain + tag.toLowerCase())
          expect(getAPIProvider(model)).toBe('openai')
          expect(getRequestModelId(model)).toBe(getRequestModelId(plain))
          expect(has1mContext(model)).toBe(false)
        }
      }
      expect(parseUserSpecifiedModel('custom:MyModel[1M]')).toBe(
        'custom:MyModel[1m]',
      )
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = saved
    }
  })
})
