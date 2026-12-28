import OpenAI from 'openai'
import { getUserAgent } from 'src/utils/http.js'
import { getCustomModelConfig, isCustomModel, getCustomModelId } from 'src/utils/model/model.js'
import { getInitialSettings } from 'src/utils/settings/settings.js'
import type { ModelProviders } from 'src/utils/settings/types.js'
import { getProxyFetchOptions } from 'src/utils/proxy.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { isBuiltInOpenAIModel, stripModelContextSuffix } from 'src/utils/model/configs.js'
import { getSessionId } from '../../../bootstrap/state.js'
import {
  getJoyshipGatewayBaseUrlForActiveSession,
  getJoyshipTokens,
  isJoyshipAuthActive,
} from '../../joyship/auth.js'

/**
 * langrouter models that require an `x-opencode-session` header carrying the
 * current langcli session id so the upstream provider can correlate requests.
 * Values are the langrouter provider `modelName`s (lowercased for matching).
 */
const OPENCODE_SESSION_MODELS = new Set([
  'langrouter/auto',
	"kimi-k2.7-code",
	"glm-5.2",
	"glm-5.3",
	"glm-5.3-flash",
	"minimax-m3",
	"mimo-v2.6-pro",
	"mimo-v2.6-flash",
	"kimi-k2.5",
	"kimi-k2.6",
	"kimi-k3.1-pro",
])

/**
 * Environment variables:
 *
 * OPENAI_API_KEY: Required. API key for the OpenAI-compatible endpoint.
 * OPENAI_BASE_URL: Recommended. Base URL for the endpoint (e.g. http://localhost:11434/v1).
 * OPENAI_ORG_ID: Optional. Organization ID.
 * OPENAI_PROJECT_ID: Optional. Project ID.
 *
 * For built-in OpenAI-protocol models (defined in configs.ts), if OPENAI_BASE_URL
 * is not set, we fall back to ANTHROPIC_BASE_URL so the request goes to the same
 * host but uses the OpenAI-compatible /v1/chat/completions endpoint.
 */

let cachedClient: OpenAI | null = null

function getCustomProviderConfig(model?: string): {
  apiKey?: string
  baseURL?: string
  timeout?: number
  maxRetries?: number
  customHeaders?: Record<string, string>
} | null {
  if (!model || !isCustomModel(model)) return null
  const config = getCustomModelConfig(model)
  if (!config) return null
  return {
    apiKey: config.envKey ? process.env[config.envKey] : undefined,
    baseURL: config.baseUrl,
    timeout: config.generationConfig?.timeout,
    maxRetries: config.generationConfig?.maxRetries,
    customHeaders: config.generationConfig?.customHeaders,
  }
}

/**
 * Resolve the base URL for OpenAI-compatible requests.
 *
 * Priority:
 * 1. Custom model config baseUrl (from settings.json modelProviders)
 * 2. OPENAI_BASE_URL environment variable
 * 3. For built-in OpenAI-protocol models: ANTHROPIC_BASE_URL with /v1 suffix
 */
function resolveOpenAIBaseURL(model?: string): string | undefined {
  const customConfig = model ? getCustomProviderConfig(model) : null
  if (customConfig?.baseURL) {
    return customConfig.baseURL
  }

  // Built-in OpenAI-protocol models route to Joyship gateway when Joyship OAuth is active
  if (model && isBuiltInOpenAIModel(model) && isJoyshipAuthActive()) {
    let url = getJoyshipGatewayBaseUrlForActiveSession().replace(/\/$/, '')
    if (!url.endsWith('/v1')) {
      url += '/v1'
    }
    return url
  }

  // Built-in OpenAI-protocol models fall back to ANTHROPIC_BASE_URL
  if (model && isBuiltInOpenAIModel(model) && process.env.ANTHROPIC_BASE_URL) {
    let url = process.env.ANTHROPIC_BASE_URL
    // Anthropic SDK expects baseURL without /v1 (it adds /v1/messages internally),
    // but OpenAI SDK expects baseURL *with* /v1 (it adds /chat/completions).
    // Ensure the URL ends with /v1 so the final endpoint becomes
    // ${ANTHROPIC_BASE_URL}/v1/chat/completions.
    if (!url.endsWith('/v1')) {
      url = url.replace(/\/$/, '') + '/v1'
    }
    return url
  }
  if (process.env.OPENAI_BASE_URL) {
    return process.env.OPENAI_BASE_URL
  }
  
  return undefined
}

/**
 * Resolve the API key for OpenAI-compatible requests.
 *
 * Priority:
 * 1. Custom model config envKey (from settings.json modelProviders)
 * 2. OPENAI_API_KEY environment variable
 * 3. For built-in OpenAI-protocol models: ANTHROPIC_AUTH_TOKEN
 */
function resolveOpenAIApiKey(
  model?: string,
  joyshipAccessToken?: string,
): string {
  const customConfig = model ? getCustomProviderConfig(model) : null
  if (customConfig?.apiKey) {
    return customConfig.apiKey
  }

  // Built-in OpenAI-protocol models use Joyship OAuth token when active
  if (model && isBuiltInOpenAIModel(model) && isJoyshipAuthActive()) {
    return joyshipAccessToken || getJoyshipTokens()?.accessToken || ''
  }

  // Built-in OpenAI-protocol models fall back to ANTHROPIC_AUTH_TOKEN
  if (model && isBuiltInOpenAIModel(model) && process.env.ANTHROPIC_AUTH_TOKEN) {
    return process.env.ANTHROPIC_AUTH_TOKEN
  }

  if (process.env.OPENAI_API_KEY) {
    return process.env.OPENAI_API_KEY
  }

  return ''
}

/**
 * Joyship gateway's global Hono error handler emits
 * `{ error: true, status, message, code? }` instead of OpenAI's
 * `{ error: { message, type, code? } }`. Without normalizing this before
 * the OpenAI SDK parses the response, `APIError.makeMessage` stringifies the
 * boolean `true` and discards `message`/`code` (producing e.g. `"403 true"`).
 */
export async function normalizeJoyshipErrorResponse(
  response: Response,
): Promise<Response> {
  if (response.ok) {
    return response
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('application/json')) {
    return response
  }
  let body: unknown
  try {
    body = await response.clone().json()
  } catch {
    return response
  }
  if (
    !body ||
    typeof body !== 'object' ||
    (body as { error?: unknown }).error !== true ||
    typeof (body as { message?: unknown }).message !== 'string'
  ) {
    return response
  }
  const payload = body as {
    error: true
    message: string
    code?: unknown
    type?: unknown
  }
  const errorType =
    typeof payload.type === 'string'
      ? payload.type
      : response.status === 401
        ? 'authentication_error'
        : response.status === 403
          ? 'permission_error'
          : response.status === 429
            ? 'rate_limit_error'
            : response.status >= 500
              ? 'server_error'
              : 'invalid_request_error'
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  headers.set('content-type', 'application/json')
  return new Response(
    JSON.stringify({
      error: {
        message: payload.message,
        type: errorType,
        ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
      },
      status: response.status,
    }),
    {
      status: response.status,
      statusText: response.statusText,
      headers,
    },
  )
}

export function getOpenAIClient(options?: {
  maxRetries?: number
  fetchOverride?: typeof fetch
  source?: string
  model?: string
  joyshipAccessToken?: string
}): OpenAI {
  const customConfig = options?.model ? getCustomProviderConfig(options.model) : null

  const apiKey = resolveOpenAIApiKey(options?.model, options?.joyshipAccessToken)
  const baseURL = resolveOpenAIBaseURL(options?.model)

  // For langrouter/joyship models, carry the langcli session id so the gateway
  // and upstream provider can correlate the request. Joyship gateway requires
  // `x-opencode-session` for User-Agent matching `langcli/*`.
  const opencodeSessionHeader: Record<string, string> = {}
  const isCustomModelRequest = (options?.model ?? '').startsWith('custom:')
  const normalizedModel = stripModelContextSuffix(options?.model ?? '')
    .replace(/^custom:/, '')
    .toLowerCase()
  const useJoyshipForModel =
    !isCustomModelRequest &&
    Boolean(options?.model && isBuiltInOpenAIModel(options.model)) &&
    isJoyshipAuthActive()
  if (
    isCustomModelRequest ||
    useJoyshipForModel ||
    OPENCODE_SESSION_MODELS.has(normalizedModel)
  ) {
    opencodeSessionHeader['x-opencode-session'] = getSessionId()
  }

  const baseFetch = options?.fetchOverride ?? globalThis.fetch
  const resolvedFetch = useJoyshipForModel
    ? (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await baseFetch(input, init)
        return normalizeJoyshipErrorResponse(response)
      }) as typeof fetch
    : options?.fetchOverride

  const client = new OpenAI({
    apiKey,
    ...(baseURL && { baseURL }),
    maxRetries: customConfig?.maxRetries ?? options?.maxRetries ?? 0,
    timeout: customConfig?.timeout ?? parseInt(process.env.API_TIMEOUT_MS || String(600 * 1000), 10),
    dangerouslyAllowBrowser: true,
    ...(process.env.OPENAI_ORG_ID && { organization: process.env.OPENAI_ORG_ID }),
    ...(process.env.OPENAI_PROJECT_ID && { project: process.env.OPENAI_PROJECT_ID }),
    defaultHeaders: {
      'User-Agent': getUserAgent(),
      ...(customConfig?.customHeaders ?? {}),
      ...opencodeSessionHeader,
    },
    fetchOptions: getProxyFetchOptions({ forAnthropicAPI: false }),
    ...(resolvedFetch && { fetch: resolvedFetch }),
  })

  if (!options?.fetchOverride && !customConfig) {
    cachedClient = client
  }

  return client
}

/** Clear the cached client (useful when env vars change). */
export function clearOpenAIClientCache(): void {
  cachedClient = null
}
