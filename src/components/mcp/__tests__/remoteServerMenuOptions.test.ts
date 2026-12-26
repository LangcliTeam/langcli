import { describe, expect, test } from 'bun:test'
import { buildRemoteServerMenuOptions } from '../utils/remoteServerMenuOptions.js'

function optionValues(
  options: ReturnType<typeof buildRemoteServerMenuOptions>,
): string[] {
  return options.map(o => o.value)
}

describe('buildRemoteServerMenuOptions', () => {
  test('never shows Authenticate or Re-authenticate for mcp-chrome in any state', () => {
    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'mcp-chrome',
          configType: 'http',
          clientType: 'disabled',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: false,
        }),
      ),
    ).toEqual(['toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'mcp-chrome',
          configType: 'http',
          clientType: 'failed',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: false,
        }),
      ),
    ).toEqual(['reconnectMcpServer', 'toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'mcp-chrome',
          configType: 'http',
          clientType: 'connected',
          serverToolsCount: 5,
          isEffectivelyAuthenticated: true,
          hasStoredAuthState: false,
        }),
      ),
    ).toEqual(['tools', 'reconnectMcpServer', 'toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'mcp-chrome',
          configType: 'http',
          clientType: 'needs-auth',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: false,
        }),
      ),
    ).toEqual(['reconnectMcpServer', 'toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'mcp-chrome',
          configType: 'http',
          clientType: 'pending',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: false,
        }),
      ),
    ).toEqual(['reconnectMcpServer', 'toggle-enabled'])
  })

  test('exposes Clear authentication for mcp-chrome only when stored auth state exists', () => {
    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'mcp-chrome',
          configType: 'http',
          clientType: 'needs-auth',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: true,
        }),
      ),
    ).toEqual(['reconnectMcpServer', 'clear-auth', 'toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'mcp-chrome',
          configType: 'http',
          clientType: 'failed',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: true,
        }),
      ),
    ).toEqual(['clear-auth', 'reconnectMcpServer', 'toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'mcp-chrome',
          configType: 'http',
          clientType: 'disabled',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: true,
        }),
      ),
    ).toEqual(['toggle-enabled', 'clear-auth'])
  })

  test('puts Reconnect above Authenticate for generic HTTP/SSE servers in failed state', () => {
    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'custom-http',
          configType: 'http',
          clientType: 'failed',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: false,
        }),
      ),
    ).toEqual(['reconnectMcpServer', 'auth', 'toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'custom-http',
          configType: 'http',
          clientType: 'failed',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: true,
        }),
      ),
    ).toEqual(['reconnectMcpServer', 'auth', 'clear-auth', 'toggle-enabled'])
  })

  test('keeps Authenticate first and Reconnect available for generic HTTP/SSE servers in needs-auth', () => {
    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'custom-http',
          configType: 'http',
          clientType: 'needs-auth',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: true,
        }),
      ),
    ).toEqual(['auth', 'clear-auth', 'reconnectMcpServer', 'toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'custom-sse',
          configType: 'sse',
          clientType: 'needs-auth',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: false,
        }),
      ),
    ).toEqual(['auth', 'reconnectMcpServer', 'toggle-enabled'])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'custom-http',
          configType: 'http',
          clientType: 'disabled',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
          hasStoredAuthState: false,
        }),
      ),
    ).toEqual(['toggle-enabled', 'auth'])
  })

  test('preserves connected authenticated menu and claudeai-proxy needs-auth menu', () => {
    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'custom-http',
          configType: 'http',
          clientType: 'connected',
          serverToolsCount: 3,
          isEffectivelyAuthenticated: true,
          hasStoredAuthState: true,
        }),
      ),
    ).toEqual([
      'tools',
      'reauth',
      'clear-auth',
      'reconnectMcpServer',
      'toggle-enabled',
    ])

    expect(
      optionValues(
        buildRemoteServerMenuOptions({
          serverName: 'claude-connector',
          configType: 'claudeai-proxy',
          clientType: 'needs-auth',
          serverToolsCount: 0,
          isEffectivelyAuthenticated: false,
        }),
      ),
    ).toEqual(['claudeai-auth', 'toggle-enabled'])
  })
})
