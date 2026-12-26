import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import * as secureStorageModule from '../../../utils/secureStorage/index.js'
import type { SecureStorageData } from '../../../utils/secureStorage/types.js'
import {
  ClaudeAuthProvider,
  clearStaleMcpOAuthDiscovery,
  getServerKey,
  hasMcpDiscoveryButNoToken,
  hasMcpOAuthEntry,
  hasRealOAuthDiscoveryMetadata,
  performMCPOAuthFlow,
} from '../auth.js'
import { removeMcpAuthCacheEntry } from '../client.js'
import { isKnownNoAuthBuiltinMcpServer } from '../noAuthBuiltins.js'
import type { McpHTTPServerConfig } from '../types.js'

function createInMemoryStorage(initial: SecureStorageData = {}) {
  let state: SecureStorageData = structuredClone(initial)
  return {
    name: 'memory',
    read: () => structuredClone(state),
    readAsync: async () => structuredClone(state),
    update: (data: SecureStorageData) => {
      state = structuredClone(data)
      return { success: true }
    },
    delete: () => {
      state = {}
      return true
    },
    snapshot: () => structuredClone(state),
  }
}

async function startPlain404Server(): Promise<{
  server: Server
  url: string
}> {
  const server = createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=UTF-8' })
    res.end('404 Not Found')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { server, url: `http://127.0.0.1:${port}/mcp` }
}

describe('mcp OAuth discovery safety', () => {
  const serverName = 'mcp-chrome'
  const serverConfig: McpHTTPServerConfig = {
    type: 'http',
    url: 'http://127.0.0.1:12306/mcp',
  }
  const serverKey = getServerKey(serverName, serverConfig)

  let memoryStorage: ReturnType<typeof createInMemoryStorage>
  let storageSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    memoryStorage = createInMemoryStorage()
    storageSpy = spyOn(secureStorageModule, 'getSecureStorage').mockReturnValue(
      memoryStorage,
    )
  })

  afterEach(() => {
    storageSpy.mockRestore()
  })

  test('hasRealOAuthDiscoveryMetadata rejects bare fallback origin URL', () => {
    expect(
      hasRealOAuthDiscoveryMetadata({
        authorizationServerUrl: 'http://127.0.0.1:12306/',
      }),
    ).toBe(false)
    expect(
      hasRealOAuthDiscoveryMetadata({
        authorizationServerUrl: 'https://auth.example.com/',
        resourceMetadataUrl:
          'https://api.example.com/.well-known/oauth-protected-resource',
      }),
    ).toBe(true)
    expect(
      hasRealOAuthDiscoveryMetadata({
        authorizationServerUrl: 'https://auth.example.com/',
        authorizationServerMetadata: {
          issuer: 'https://auth.example.com/',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          response_types_supported: ['code'],
        },
      }),
    ).toBe(true)
  })

  test('hasMcpDiscoveryButNoToken ignores legacy unconfirmed fallback entry', () => {
    memoryStorage.update({
      mcpOAuth: {
        [serverKey]: {
          serverName,
          serverUrl: serverConfig.url,
          accessToken: '',
          expiresAt: 0,
          discoveryState: {
            authorizationServerUrl: 'http://127.0.0.1:12306/',
          },
        },
      },
    })

    expect(hasMcpOAuthEntry(serverName, serverConfig)).toBe(true)
    expect(hasMcpDiscoveryButNoToken(serverName, serverConfig)).toBe(false)
  })

  test('hasMcpDiscoveryButNoToken returns true only for confirmed discovery or resourceMetadataUrl without tokens', () => {
    memoryStorage.update({
      mcpOAuth: {
        [serverKey]: {
          serverName,
          serverUrl: serverConfig.url,
          accessToken: '',
          expiresAt: 0,
          discoveryState: {
            authorizationServerUrl: 'https://example.com/',
            confirmed: true,
          },
        },
      },
    })
    expect(hasMcpDiscoveryButNoToken(serverName, serverConfig)).toBe(true)

    memoryStorage.update({
      mcpOAuth: {
        [serverKey]: {
          serverName,
          serverUrl: serverConfig.url,
          accessToken: '',
          expiresAt: 0,
          discoveryState: {
            authorizationServerUrl: 'https://auth.example.com/',
            resourceMetadataUrl:
              'https://example.com/.well-known/oauth-protected-resource',
          },
        },
      },
    })
    expect(hasMcpDiscoveryButNoToken(serverName, serverConfig)).toBe(true)

    memoryStorage.update({
      mcpOAuth: {
        [serverKey]: {
          serverName,
          serverUrl: serverConfig.url,
          accessToken: 'real-token',
          expiresAt: Date.now() + 60_000,
          discoveryState: {
            authorizationServerUrl: 'https://example.com/',
            confirmed: true,
          },
        },
      },
    })
    expect(hasMcpDiscoveryButNoToken(serverName, serverConfig)).toBe(false)

    memoryStorage.update({
      mcpOAuth: {
        [serverKey]: {
          serverName,
          serverUrl: serverConfig.url,
          accessToken: '',
          expiresAt: 0,
        },
      },
    })
    expect(hasMcpDiscoveryButNoToken(serverName, serverConfig)).toBe(false)
  })

  test('saveDiscoveryState skips persisting bare fallback when no creds exist', async () => {
    const provider = new ClaudeAuthProvider(
      serverName,
      serverConfig,
      'http://127.0.0.1:45678/callback',
      false,
    )

    await provider.saveDiscoveryState({
      authorizationServerUrl: 'http://127.0.0.1:12306/',
    })

    expect(memoryStorage.snapshot().mcpOAuth).toBeUndefined()
  })

  test('saveDiscoveryState marks real metadata discovery as confirmed and strips bulky blobs', async () => {
    const provider = new ClaudeAuthProvider(
      serverName,
      serverConfig,
      'http://127.0.0.1:45678/callback',
      false,
    )

    await provider.saveDiscoveryState({
      authorizationServerUrl: 'https://auth.example.com/',
      authorizationServerMetadata: {
        issuer: 'https://auth.example.com/',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        response_types_supported: ['code'],
      },
    })

    const saved = memoryStorage.snapshot().mcpOAuth?.[serverKey]
    expect(saved?.discoveryState).toEqual({
      authorizationServerUrl: 'https://auth.example.com/',
      resourceMetadataUrl: undefined,
      confirmed: true,
    })
    expect(hasMcpDiscoveryButNoToken(serverName, serverConfig)).toBe(true)
  })

  test('saveDiscoveryState keeps fallback update when entry already has credentials', async () => {
    memoryStorage.update({
      mcpOAuth: {
        [serverKey]: {
          serverName,
          serverUrl: serverConfig.url,
          accessToken: '',
          expiresAt: 0,
          clientId: 'client-123',
        },
      },
    })
    const provider = new ClaudeAuthProvider(
      serverName,
      serverConfig,
      'http://127.0.0.1:45678/callback',
      false,
    )

    await provider.saveDiscoveryState({
      authorizationServerUrl: 'http://127.0.0.1:12306/',
    })

    const saved = memoryStorage.snapshot().mcpOAuth?.[serverKey]
    expect(saved?.clientId).toBe('client-123')
    expect(saved?.discoveryState?.confirmed).toBeUndefined()
  })

  test('clearStaleMcpOAuthDiscovery removes only tokenless entries and honors preserveClientId', () => {
    memoryStorage.update({
      mcpOAuth: {
        [serverKey]: {
          serverName,
          serverUrl: serverConfig.url,
          accessToken: '',
          expiresAt: 0,
          clientId: 'client-123',
          discoveryState: {
            authorizationServerUrl: 'http://127.0.0.1:12306/',
          },
        },
      },
    })

    expect(
      clearStaleMcpOAuthDiscovery(serverName, serverConfig, {
        preserveClientId: true,
      }),
    ).toBe(false)
    expect(hasMcpOAuthEntry(serverName, serverConfig)).toBe(true)

    expect(clearStaleMcpOAuthDiscovery(serverName, serverConfig)).toBe(true)
    expect(hasMcpOAuthEntry(serverName, serverConfig)).toBe(false)

    memoryStorage.update({
      mcpOAuth: {
        [serverKey]: {
          serverName,
          serverUrl: serverConfig.url,
          accessToken: 'keep-me',
          expiresAt: Date.now() + 60_000,
        },
      },
    })
    expect(clearStaleMcpOAuthDiscovery(serverName, serverConfig)).toBe(false)
    expect(hasMcpOAuthEntry(serverName, serverConfig)).toBe(true)
  })

  test('performMCPOAuthFlow against plain-text 404 server fails without persisting discoveryState', async () => {
    const { server, url } = await startPlain404Server()
    try {
      const cfg: McpHTTPServerConfig = { type: 'http', url }
      const key = getServerKey('mcp-chrome-test', cfg)
      await expect(
        performMCPOAuthFlow('mcp-chrome-test', cfg, () => {}, undefined, {
          skipBrowserOpen: true,
        }),
      ).rejects.toThrow(/SDK auth failed: HTTP 404/)

      expect(memoryStorage.snapshot().mcpOAuth?.[key]).toBeUndefined()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  test('performMCPOAuthFlow against closed local port fails without persisting discoveryState', async () => {
    const { server, url } = await startPlain404Server()
    await new Promise<void>(resolve => server.close(() => resolve()))

    const cfg: McpHTTPServerConfig = { type: 'http', url }
    const key = getServerKey('mcp-chrome-offline', cfg)
    await expect(
      performMCPOAuthFlow('mcp-chrome-offline', cfg, () => {}, undefined, {
        skipBrowserOpen: true,
      }),
    ).rejects.toThrow(/SDK auth failed/)

    expect(memoryStorage.snapshot().mcpOAuth?.[key]).toBeUndefined()
  })

  test('isKnownNoAuthBuiltinMcpServer matches only http mcp-chrome', () => {
    expect(isKnownNoAuthBuiltinMcpServer('mcp-chrome', 'http')).toBe(true)
    expect(isKnownNoAuthBuiltinMcpServer('mcp-chrome', 'sse')).toBe(false)
    expect(isKnownNoAuthBuiltinMcpServer('mcp-chrome', 'stdio')).toBe(false)
    expect(isKnownNoAuthBuiltinMcpServer('mcp-chrome', undefined)).toBe(false)
    expect(isKnownNoAuthBuiltinMcpServer('other-server', 'http')).toBe(false)
  })

  test('removeMcpAuthCacheEntry removes only the specified server entry', async () => {
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const tempDir = mkdtempSync(join(tmpdir(), 'langcli-mcp-cache-test-'))
    const cachePath = join(tempDir, 'mcp-needs-auth-cache.json')
    process.env.CLAUDE_CONFIG_DIR = tempDir
    try {
      const now = Date.now()
      writeFileSync(
        cachePath,
        JSON.stringify({
          'mcp-chrome': { timestamp: now },
          'other-oauth': { timestamp: now },
        }),
      )

      removeMcpAuthCacheEntry('mcp-chrome')
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(JSON.parse(readFileSync(cachePath, 'utf-8'))).toEqual({
        'other-oauth': { timestamp: now },
      })

      // Calling again when absent should be a safe no-op
      removeMcpAuthCacheEntry('mcp-chrome')
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(JSON.parse(readFileSync(cachePath, 'utf-8'))).toEqual({
        'other-oauth': { timestamp: now },
      })
    } finally {
      if (prevConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
