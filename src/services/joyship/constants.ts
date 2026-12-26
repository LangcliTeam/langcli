export const JOYSHIP_CLIENT_ID = 'langcli' as const

export const JOYSHIP_DEFAULT_AUTH_BASE_URL = 'https://joyship.org'
export const JOYSHIP_DEFAULT_GATEWAY_BASE_URL = 'https://api.joyship.org'
export const JOYSHIP_DEFAULT_MODEL = 'deepseek-flash'
export const JOYSHIP_TRIAL_MODEL = 'langrouter/auto'
export const JOYSHIP_ACCESS_TOKEN_PREFIX = 'jla_'
export const JOYSHIP_REFRESH_TOKEN_PREFIX = 'jlr_'

export const JOYSHIP_OAUTH_SCOPES = [
  'llm:invoke',
  'web:search',
  'web:fetch',
  'profile:read',
] as const

export const JOYSHIP_ACCESS_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000

export function getJoyshipAuthBaseUrl(): string {
  return (
    process.env.JOYSHIP_AUTH_URL?.trim() || JOYSHIP_DEFAULT_AUTH_BASE_URL
  ).replace(/\/+$/, '')
}

export function getJoyshipApiBaseUrl(authBaseUrl?: string): string {
  const override = process.env.JOYSHIP_API_URL?.trim()
  if (override) {
    return override.replace(/\/+$/, '')
  }
  return `${(authBaseUrl || getJoyshipAuthBaseUrl()).replace(/\/+$/, '')}/api`
}

export function getJoyshipGatewayBaseUrl(): string {
  return (
    process.env.JOYSHIP_GATEWAY_URL?.trim() || JOYSHIP_DEFAULT_GATEWAY_BASE_URL
  ).replace(/\/+$/, '')
}
