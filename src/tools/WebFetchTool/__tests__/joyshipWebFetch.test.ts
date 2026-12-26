import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import * as joyshipAuth from '../../../services/joyship/auth.js'
import * as utilsAuth from '../../../utils/auth.js'
import * as webFetchUtils from '../utils.js'
import { WebFetchTool } from '../WebFetchTool.js'

function makeAxiosError(status: number, data?: unknown) {
  return {
    isAxiosError: true,
    response: { status, data },
    message: `Request failed with status code ${status}`,
  }
}

function callWebFetch(url = 'https://example.com/page', prompt = 'Summarize') {
  return WebFetchTool.call(
    { url, prompt },
    {
      abortController: new AbortController(),
      options: { isNonInteractiveSession: false },
    } as any,
  )
}

describe('WebFetchTool Joyship handling', () => {
  let axiosPostSpy: ReturnType<typeof spyOn>
  let isJoyshipActiveSpy: ReturnType<typeof spyOn>
  let ensureFreshTokenSpy: ReturnType<typeof spyOn>
  let gatewayUrlSpy: ReturnType<typeof spyOn>
  let handle401Spy: ReturnType<typeof spyOn>
  let apiKeyHelperSpy: ReturnType<typeof spyOn>
  let getMarkdownSpy: ReturnType<typeof spyOn>
  let applyPromptSpy: ReturnType<typeof spyOn>
  let isPreapprovedSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    delete process.env.ANTHROPIC_AUTH_TOKEN
    axiosPostSpy = spyOn(axios, 'post').mockResolvedValue({ data: {} } as any)
    isJoyshipActiveSpy = spyOn(
      joyshipAuth,
      'isJoyshipAuthActive',
    ).mockReturnValue(true)
    ensureFreshTokenSpy = spyOn(
      joyshipAuth,
      'ensureFreshJoyshipAccessToken',
    ).mockResolvedValue('jla_initial')
    gatewayUrlSpy = spyOn(
      joyshipAuth,
      'getJoyshipGatewayBaseUrlForActiveSession',
    ).mockReturnValue('https://api.joyship.org')
    handle401Spy = spyOn(
      joyshipAuth,
      'handleJoyship401Error',
    ).mockResolvedValue(true)
    apiKeyHelperSpy = spyOn(
      utilsAuth,
      'getApiKeyFromApiKeyHelper',
    ).mockResolvedValue(undefined)
    getMarkdownSpy = spyOn(
      webFetchUtils,
      'getURLMarkdownContent',
    ).mockResolvedValue({
      content: 'fallback content',
      bytes: 16,
      code: 200,
      codeText: 'OK',
      contentType: 'text/markdown',
    })
    applyPromptSpy = spyOn(
      webFetchUtils,
      'applyPromptToMarkdown',
    ).mockImplementation(async (_prompt: string, md: string) => `summary:${md}`)
    isPreapprovedSpy = spyOn(
      webFetchUtils,
      'isPreapprovedUrl',
    ).mockReturnValue(false)
  })

  afterEach(() => {
    axiosPostSpy.mockRestore()
    isJoyshipActiveSpy.mockRestore()
    ensureFreshTokenSpy.mockRestore()
    gatewayUrlSpy.mockRestore()
    handle401Spy.mockRestore()
    apiKeyHelperSpy.mockRestore()
    getMarkdownSpy.mockRestore()
    applyPromptSpy.mockRestore()
    isPreapprovedSpy.mockRestore()
    delete process.env.ANTHROPIC_AUTH_TOKEN
  })

  test('throws JoyshipAuthExpiredError without fallback when Joyship token is missing', async () => {
    ensureFreshTokenSpy.mockResolvedValueOnce(null)

    await expect(callWebFetch()).rejects.toThrow(
      joyshipAuth.JoyshipAuthExpiredError,
    )
    expect(getMarkdownSpy).not.toHaveBeenCalled()
    expect(axiosPostSpy).not.toHaveBeenCalled()
  })

  test('throws billing message with joyship.org URL on 402 without fallback', async () => {
    axiosPostSpy.mockRejectedValueOnce(
      makeAxiosError(402, { error: { message: 'Org balance depleted.' } }),
    )

    await expect(callWebFetch()).rejects.toThrow(
      'Org balance depleted. Add credits at https://joyship.org.',
    )
    expect(getMarkdownSpy).not.toHaveBeenCalled()
  })

  test('throws server message on 403 for string error body and message body without fallback', async () => {
    axiosPostSpy.mockRejectedValueOnce(
      makeAxiosError(403, { error: 'Scope web:fetch required' }),
    )
    await expect(callWebFetch()).rejects.toThrow('Scope web:fetch required')
    expect(getMarkdownSpy).not.toHaveBeenCalled()

    axiosPostSpy.mockRejectedValueOnce(
      makeAxiosError(403, { message: 'Organization policy denied' }),
    )
    await expect(callWebFetch()).rejects.toThrow('Organization policy denied')
    expect(getMarkdownSpy).not.toHaveBeenCalled()
  })

  test('throws server message or default rate-limit message on 429 without fallback', async () => {
    axiosPostSpy.mockRejectedValueOnce(
      makeAxiosError(429, { error: { message: 'Too many requests' } }),
    )
    await expect(callWebFetch()).rejects.toThrow('Too many requests')
    expect(getMarkdownSpy).not.toHaveBeenCalled()

    axiosPostSpy.mockRejectedValueOnce(makeAxiosError(429, {}))
    await expect(callWebFetch()).rejects.toThrow(
      'Joyship web fetch rate limit or concurrency limit reached. Please retry later.',
    )
    expect(getMarkdownSpy).not.toHaveBeenCalled()
  })

  test('handles null error field safely on 403', async () => {
    axiosPostSpy.mockRejectedValueOnce(
      makeAxiosError(403, { error: null, message: 'Forbidden by org' }),
    )
    await expect(callWebFetch()).rejects.toThrow('Forbidden by org')
    expect(getMarkdownSpy).not.toHaveBeenCalled()
  })

  test('refreshes Joyship token once on 401 and succeeds', async () => {
    axiosPostSpy
      .mockRejectedValueOnce(makeAxiosError(401, { error: 'token_expired' }))
      .mockResolvedValueOnce({
        data: { code: 200, result: '# Hello', bytes: 7 },
      } as any)
    ensureFreshTokenSpy
      .mockResolvedValueOnce('jla_old')
      .mockResolvedValueOnce('jla_new')

    const res = await callWebFetch()
    expect(handle401Spy).toHaveBeenCalledWith('jla_old')
    expect(axiosPostSpy).toHaveBeenCalledTimes(2)
    expect(axiosPostSpy.mock.calls[1]?.[0]).toBe(
      'https://api.joyship.org/v1/web_fetch',
    )
    expect(axiosPostSpy.mock.calls[1]?.[2]?.headers?.Authorization).toBe(
      'Bearer jla_new',
    )
    expect(res.data.result).toBe('summary:# Hello')
    expect(getMarkdownSpy).not.toHaveBeenCalled()
  })

  test('surfaces 403 error when retry after 401 fails with 403', async () => {
    axiosPostSpy
      .mockRejectedValueOnce(makeAxiosError(401))
      .mockRejectedValueOnce(
        makeAxiosError(403, { error: 'Email not verified' }),
      )
    ensureFreshTokenSpy
      .mockResolvedValueOnce('jla_old')
      .mockResolvedValueOnce('jla_new')

    await expect(callWebFetch()).rejects.toThrow('Email not verified')
    expect(getMarkdownSpy).not.toHaveBeenCalled()
  })

  test('falls back to local fetch on transient 500 error in Joyship mode', async () => {
    axiosPostSpy.mockRejectedValueOnce(makeAxiosError(500, { error: 'boom' }))

    const res = await callWebFetch()
    expect(getMarkdownSpy).toHaveBeenCalledTimes(1)
    expect(res.data.result).toBe('summary:fallback content')
  })

  test('falls back to local fetch in non-Joyship mode when token is missing or 403 occurs', async () => {
    isJoyshipActiveSpy.mockReturnValue(false)

    const missingRes = await callWebFetch()
    expect(getMarkdownSpy).toHaveBeenCalledTimes(1)
    expect(missingRes.data.result).toBe('summary:fallback content')

    process.env.ANTHROPIC_AUTH_TOKEN = 'ext_token'
    axiosPostSpy.mockRejectedValueOnce(makeAxiosError(403, { error: 'denied' }))
    const forbiddenRes = await callWebFetch()
    expect(getMarkdownSpy).toHaveBeenCalledTimes(2)
    expect(forbiddenRes.data.result).toBe('summary:fallback content')
  })
})
