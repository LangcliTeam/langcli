import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import * as joyshipAuth from '../../joyship/auth.js'
import {
  API_ERROR_MESSAGE_PREFIX,
  getAssistantMessageFromError,
} from '../errors.js'

describe('getAssistantMessageFromError Joyship handling', () => {
  let isJoyshipActiveSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    isJoyshipActiveSpy = spyOn(
      joyshipAuth,
      'isJoyshipAuthActive',
    ).mockReturnValue(false)
  })

  afterEach(() => {
    isJoyshipActiveSpy.mockRestore()
  })

  test('maps JoyshipAuthExpiredError to authentication_failed', () => {
    const err = new joyshipAuth.JoyshipAuthExpiredError('Session revoked')
    const msg = getAssistantMessageFromError(err, 'deepseek-flash')
    expect(msg.error).toBe('authentication_failed')
    expect(msg.message.content).toEqual([
      { type: 'text', text: 'Session revoked' },
    ])
  })

  test('includes joyship.org top-up link on HTTP 402 only when Joyship auth is active', () => {
    const err = new APIError(
      402,
      { error: { message: 'Insufficient credits' } },
      'Insufficient credits',
      new Headers(),
    )

    isJoyshipActiveSpy.mockReturnValueOnce(true)
    const joyshipMsg = getAssistantMessageFromError(err, 'deepseek-flash')
    expect(joyshipMsg.error).toBe('billing_error')
    expect(joyshipMsg.message.content).toEqual([
      {
        type: 'text',
        text: `${API_ERROR_MESSAGE_PREFIX}: ${err.message} Add credits at https://joyship.org.`,
      },
    ])

    isJoyshipActiveSpy.mockReturnValueOnce(false)
    const otherMsg = getAssistantMessageFromError(err, 'deepseek-flash')
    expect(otherMsg.error).toBe('billing_error')
    const otherText = (otherMsg.message.content[0] as { text: string }).text
    expect(otherText).toBe(`${API_ERROR_MESSAGE_PREFIX}: ${err.message}`)
    expect(otherText).not.toContain('joyship.org')
  })
})
