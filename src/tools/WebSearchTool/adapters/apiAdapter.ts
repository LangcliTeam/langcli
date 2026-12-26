/**
 * API-based search adapter — delegates to LangRouter's web_search API.
 */

import axios, { type AxiosResponse } from 'axios'
import { AbortError } from '../../../utils/errors.js'
import { getApiKeyFromApiKeyHelper } from '../../../utils/auth.js'
import {
  JoyshipAuthExpiredError,
  ensureFreshJoyshipAccessToken,
  getJoyshipGatewayBaseUrlForActiveSession,
  handleJoyship401Error,
  isJoyshipAuthActive,
} from '../../../services/joyship/auth.js'
import type { SearchResult, SearchOptions, WebSearchAdapter } from './types.js'

const FETCH_TIMEOUT_MS = 60_000
const DEFAULT_SEARCH_API_URL = 'https://api.langrouter.ai/v1/web_search'

function resolveSearchApiUrl(): string {
  if (isJoyshipAuthActive()) {
    return `${getJoyshipGatewayBaseUrlForActiveSession()}/v1/web_search`
  }
  return DEFAULT_SEARCH_API_URL
}

interface WebSearchHit {
  title: string
  url: string
  snippet?: string
}

interface WebSearchResultItem {
  tool_use_id: string
  content: WebSearchHit[]
}

interface WebSearchResponse {
  id: string
  object: string
  created: number
  model: string
  query: string
  results: (WebSearchResultItem | string)[]
  durationSeconds: number
}

async function getApiToken(): Promise<{
  token: string | undefined
  isJoyship: boolean
}> {
  if (isJoyshipAuthActive()) {
    const token = await ensureFreshJoyshipAccessToken()
    return { token: token ?? undefined, isJoyship: true }
  }
  return {
    token:
      process.env.ANTHROPIC_AUTH_TOKEN ||
      (await getApiKeyFromApiKeyHelper(false)) ||
      undefined,
    isJoyship: false,
  }
}

export class ApiSearchAdapter implements WebSearchAdapter {
  async search(
    query: string,
    options: SearchOptions,
  ): Promise<SearchResult[]> {
    const { signal, onProgress, allowedDomains, blockedDomains } = options

    if (signal?.aborted) {
      throw new AbortError()
    }

    onProgress?.({ type: 'query_update', query })

    const { token, isJoyship } = await getApiToken()
    if (!token) {
      if (isJoyship) {
        throw new JoyshipAuthExpiredError()
      }
      throw new Error('No API token available for web search')
    }

    const abortController = new AbortController()
    const onAbort = () => abortController.abort()
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const executeRequest = (bearerToken: string) =>
      axios.post<WebSearchResponse>(
        resolveSearchApiUrl(),
        {
          query,
          ...(allowedDomains?.length && { allowed_domains: allowedDomains }),
          ...(blockedDomains?.length && { blocked_domains: blockedDomains }),
        },
        {
          headers: {
            Authorization: `Bearer ${bearerToken}`,
            'Content-Type': 'application/json',
          },
          signal: abortController.signal,
          timeout: FETCH_TIMEOUT_MS,
        },
      )

    let response: AxiosResponse<WebSearchResponse>
    try {
      try {
        response = await executeRequest(token)
      } catch (e) {
        if (axios.isCancel(e) || abortController.signal.aborted) {
          throw new AbortError()
        }
        if (isJoyship && axios.isAxiosError(e) && e.response?.status === 401) {
          const refreshed = await handleJoyship401Error(token)
          if (!refreshed) {
            throw new JoyshipAuthExpiredError()
          }
          const nextToken = await ensureFreshJoyshipAccessToken()
          if (!nextToken) {
            throw new JoyshipAuthExpiredError()
          }
          try {
            response = await executeRequest(nextToken)
          } catch (retryErr) {
            if (axios.isCancel(retryErr) || abortController.signal.aborted) {
              throw new AbortError()
            }
            if (
              axios.isAxiosError(retryErr) &&
              retryErr.response?.status === 402
            ) {
              throw new Error(
                'Insufficient Joyship organization credits (402). Add credits at https://joyship.org.',
              )
            }
            throw retryErr
          }
        } else if (
          isJoyship &&
          axios.isAxiosError(e) &&
          e.response?.status === 402
        ) {
          throw new Error(
            'Insufficient Joyship organization credits (402). Add credits at https://joyship.org.',
          )
        } else {
          throw e
        }
      }

      if (abortController.signal.aborted) {
        throw new AbortError()
      }
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    const results = this.parseSearchResults(response.data)

    onProgress?.({
      type: 'search_results_received',
      resultCount: results.length,
      query,
    })

    return results
  }

  private parseSearchResults(response: WebSearchResponse): SearchResult[] {
    const searchResults: SearchResult[] = []

    for (const item of response.results) {
      if (typeof item === 'string') continue
      if (!item.content || !Array.isArray(item.content)) continue

      for (const hit of item.content) {
        searchResults.push({
          title: hit.title,
          url: hit.url,
          snippet: hit.snippet,
        })
      }
    }

    return searchResults
  }
}
