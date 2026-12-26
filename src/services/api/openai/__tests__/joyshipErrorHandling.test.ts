import { describe, expect, test } from 'bun:test'
import OpenAI from 'openai'
import { normalizeJoyshipErrorResponse } from '../client.js'
import { formatOpenAIError } from '../index.js'

describe('normalizeJoyshipErrorResponse', () => {
  test('converts Joyship { error: true, message, code } 403 body into OpenAI APIError shape', async () => {
    const raw = new Response(
      JSON.stringify({
        error: true,
        status: 403,
        message:
          "Unrecharged organizations using Langcli OAuth can only use 'langrouter/auto'. Top up credits at https://joyship.org to unlock all models.",
        code: 'model_restricted_unrecharged_org',
      }),
      {
        status: 403,
        statusText: 'Forbidden',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': '999',
          'content-encoding': 'gzip',
          'x-request-id': 'req_123',
        },
      },
    )

    const normalized = await normalizeJoyshipErrorResponse(raw)
    expect(normalized.status).toBe(403)
    expect(normalized.headers.get('x-request-id')).toBe('req_123')
    expect(normalized.headers.get('content-length')).toBeNull()
    expect(normalized.headers.get('content-encoding')).toBeNull()

    const json = (await normalized.json()) as Record<string, unknown>
    expect(json).toEqual({
      error: {
        message:
          "Unrecharged organizations using Langcli OAuth can only use 'langrouter/auto'. Top up credits at https://joyship.org to unlock all models.",
        type: 'permission_error',
        code: 'model_restricted_unrecharged_org',
      },
      status: 403,
    })

    const sdkError = OpenAI.APIError.generate(
      403,
      json,
      undefined,
      normalized.headers,
    )
    expect(sdkError.message).toBe(
      "403 Unrecharged organizations using Langcli OAuth can only use 'langrouter/auto'. Top up credits at https://joyship.org to unlock all models.",
    )
    expect(sdkError.message).not.toBe('403 true')
    expect(sdkError.code).toBe('model_restricted_unrecharged_org')
    expect(sdkError.type).toBe('permission_error')
  })

  test('maps status-derived error types for 401, 429, 500, and 402', async () => {
    const cases = [
      [401, 'authentication_error'],
      [429, 'rate_limit_error'],
      [500, 'server_error'],
      [402, 'invalid_request_error'],
    ] as const

    for (const [status, expectedType] of cases) {
      const res = await normalizeJoyshipErrorResponse(
        new Response(JSON.stringify({ error: true, status, message: `err ${status}` }), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      )
      const json = (await res.json()) as { error: { type: string; message: string } }
      expect(json.error.type).toBe(expectedType)
      expect(json.error.message).toBe(`err ${status}`)
    }
  })

  test('leaves ok, non-JSON, invalid JSON, and OpenAI-shaped responses untouched', async () => {
    const okRes = new Response('data: hi\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
    expect(await normalizeJoyshipErrorResponse(okRes)).toBe(okRes)

    const htmlRes = new Response('<html>bad</html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    })
    expect(await normalizeJoyshipErrorResponse(htmlRes)).toBe(htmlRes)

    const invalidJsonRes = new Response('{not json', {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
    expect(await normalizeJoyshipErrorResponse(invalidJsonRes)).toBe(invalidJsonRes)

    const openaiRes = new Response(
      JSON.stringify({ error: { message: 'Already OpenAI', type: 'invalid_request_error' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )
    expect(await normalizeJoyshipErrorResponse(openaiRes)).toBe(openaiRes)
  })
})

describe('formatOpenAIError', () => {
  test('expands APIConnectionError cause code via formatAPIError', () => {
    const cause = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
    })
    const err = new OpenAI.APIConnectionError({ cause })
    expect(formatOpenAIError(err, true)).toBe(
      'API Error: Unable to connect to API (ECONNRESET)',
    )
  })

  test('formats timeout and SSL connection errors clearly', () => {
    const timeoutErr = new OpenAI.APIConnectionError({
      cause: Object.assign(new Error('connect ETIMEDOUT'), {
        code: 'ETIMEDOUT',
      }),
    })
    expect(formatOpenAIError(timeoutErr, false)).toBe(
      'API Error: Request timed out. Check your internet connection and proxy settings',
    )

    const sslErr = new OpenAI.APIConnectionError({
      cause: Object.assign(new Error('certificate has expired'), {
        code: 'CERT_HAS_EXPIRED',
      }),
    })
    expect(formatOpenAIError(sslErr, false)).toBe(
      'API Error: Unable to connect to API: SSL certificate has expired',
    )
  })

  test('formats normalized 403 and 402 errors accurately', () => {
    const err403 = OpenAI.APIError.generate(
      403,
      {
        error: {
          message: 'Unrecharged org restricted.',
          type: 'permission_error',
          code: 'model_restricted_unrecharged_org',
        },
      },
      undefined,
      new Headers(),
    )
    expect(formatOpenAIError(err403, true)).toBe(
      'API Error: 403 Unrecharged org restricted.',
    )

    const err402 = OpenAI.APIError.generate(
      402,
      { error: { message: 'Insufficient credits' } },
      undefined,
      new Headers(),
    )
    expect(formatOpenAIError(err402, true)).toBe(
      'Insufficient Joyship credits: 402 Insufficient credits. Add credits at https://joyship.org.',
    )
    expect(formatOpenAIError(err402, false)).toBe(
      'API Error: 402 Insufficient credits',
    )
  })
})
