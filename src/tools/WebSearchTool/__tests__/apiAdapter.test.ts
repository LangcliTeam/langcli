import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import * as joyshipAuth from '../../../services/joyship/auth.js'
import * as utilsAuth from '../../../utils/auth.js'
import { ApiSearchAdapter } from '../adapters/apiAdapter.js'

describe('ApiSearchAdapter Joyship handling', () => {
  const adapter = new ApiSearchAdapter()
  let axiosPostSpy: ReturnType<typeof spyOn>
  let isJoyshipActiveSpy: ReturnType<typeof spyOn>
  let ensureFreshTokenSpy: ReturnType<typeof spyOn>
  let gatewayUrlSpy: ReturnType<typeof spyOn>
  let handle401Spy: ReturnType<typeof spyOn>
  let apiKeyHelperSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    delete process.env.ANTHROPIC_AUTH_TOKEN
    axiosPostSpy = spyOn(axios, 'post').mockResolvedValue({
      data: { results: [] },
    } as any)
    isJoyshipActiveSpy = spyOn(
      joyshipAuth,
      'isJoyshipAuthActive',
    ).mockReturnValue(true)
    ensureFreshTokenSpy = spyOn(
      joyshipAuth,
      'ensureFreshJoyshipAccessToken',
    ).mockResolvedValue('jla_token')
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
  })

  afterEach(() => {
    axiosPostSpy.mockRestore()
    isJoyshipActiveSpy.mockRestore()
    ensureFreshTokenSpy.mockRestore()
    gatewayUrlSpy.mockRestore()
    handle401Spy.mockRestore()
    apiKeyHelperSpy.mockRestore()
    delete process.env.ANTHROPIC_AUTH_TOKEN
  })

  test('throws JoyshipAuthExpiredError when Joyship token is missing', async () => {
    ensureFreshTokenSpy.mockResolvedValueOnce(null)

    await expect(adapter.search('langcli', {})).rejects.toThrow(
      joyshipAuth.JoyshipAuthExpiredError,
    )
    expect(axiosPostSpy).not.toHaveBeenCalled()
  })

  test('keeps generic error when non-Joyship token is missing', async () => {
    isJoyshipActiveSpy.mockReturnValue(false)

    await expect(adapter.search('langcli', {})).rejects.toThrow(
      'No API token available for web search',
    )
    expect(axiosPostSpy).not.toHaveBeenCalled()
  })

  test('removes abort listener after both success and error', async () => {
    const controller = new AbortController()
    const addSpy = spyOn(controller.signal, 'addEventListener')
    const removeSpy = spyOn(controller.signal, 'removeEventListener')

    axiosPostSpy.mockResolvedValueOnce({
      data: {
        results: [
          {
            tool_use_id: '1',
            content: [{ title: 'Joyship', url: 'https://joyship.org' }],
          },
        ],
      },
    } as any)

    const results = await adapter.search('joyship', { signal: controller.signal })
    expect(results).toHaveLength(1)
    expect(addSpy).toHaveBeenCalledTimes(1)
    expect(removeSpy).toHaveBeenCalledTimes(1)
    expect(removeSpy.mock.calls[0]?.[1]).toBe(addSpy.mock.calls[0]?.[1])

    axiosPostSpy.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 402 },
    })
    await expect(
      adapter.search('joyship', { signal: controller.signal }),
    ).rejects.toThrow('Insufficient Joyship organization credits (402)')
    expect(addSpy).toHaveBeenCalledTimes(2)
    expect(removeSpy).toHaveBeenCalledTimes(2)
    expect(removeSpy.mock.calls[1]?.[1]).toBe(addSpy.mock.calls[1]?.[1])
  })
})
