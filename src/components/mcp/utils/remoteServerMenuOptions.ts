import { isKnownNoAuthBuiltinMcpServer } from '../../../services/mcp/noAuthBuiltins.js'

export { isKnownNoAuthBuiltinMcpServer }

export type RemoteServerMenuOption = {
  label: string
  value: string
}

export function buildRemoteServerMenuOptions(params: {
  serverName: string
  configType: 'http' | 'sse' | 'claudeai-proxy'
  clientType: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  serverToolsCount: number
  isEffectivelyAuthenticated: boolean
  hasStoredAuthState?: boolean
}): RemoteServerMenuOption[] {
  const {
    serverName,
    configType,
    clientType,
    serverToolsCount,
    isEffectivelyAuthenticated,
    hasStoredAuthState = false,
  } = params
  const menuOptions: RemoteServerMenuOption[] = []

  // If server is disabled, show Enable first as the primary action
  if (clientType === 'disabled') {
    menuOptions.push({
      label: 'Enable',
      value: 'toggle-enabled',
    })
  }

  if (clientType === 'connected' && serverToolsCount > 0) {
    menuOptions.push({
      label: 'View tools',
      value: 'tools',
    })
  }

  const isKnownNoAuthBuiltin = isKnownNoAuthBuiltinMcpServer(
    serverName,
    configType,
  )

  if (configType === 'claudeai-proxy') {
    if (clientType === 'connected') {
      menuOptions.push({
        label: 'Clear authentication',
        value: 'claudeai-clear-auth',
      })
    } else if (clientType !== 'disabled') {
      menuOptions.push({
        label: 'Authenticate',
        value: 'claudeai-auth',
      })
    }
  } else if (isKnownNoAuthBuiltin) {
    // Built-in no-auth HTTP servers (e.g. mcp-chrome) should never expose
    // Authenticate / Re-authenticate. Keep Clear authentication solely as a
    // cleanup escape hatch when a legacy Keychain entry is present.
    if (hasStoredAuthState) {
      menuOptions.push({
        label: 'Clear authentication',
        value: 'clear-auth',
      })
    }
  } else {
    if (isEffectivelyAuthenticated) {
      menuOptions.push({
        label: 'Re-authenticate',
        value: 'reauth',
      })
      menuOptions.push({
        label: 'Clear authentication',
        value: 'clear-auth',
      })
    } else {
      if (clientType === 'failed') {
        // Put Reconnect above Authenticate when a connection failed so
        // Enter -> Enter retries the connection instead of launching OAuth.
        menuOptions.push({
          label: 'Reconnect',
          value: 'reconnectMcpServer',
        })
      }
      menuOptions.push({
        label: 'Authenticate',
        value: 'auth',
      })
      if (hasStoredAuthState) {
        menuOptions.push({
          label: 'Clear authentication',
          value: 'clear-auth',
        })
      }
    }
  }

  if (clientType !== 'disabled') {
    const canReconnect =
      clientType !== 'needs-auth' || configType !== 'claudeai-proxy'
    const alreadyAddedReconnect = menuOptions.some(
      opt => opt.value === 'reconnectMcpServer',
    )
    if (canReconnect && !alreadyAddedReconnect) {
      if (isKnownNoAuthBuiltin && clientType === 'needs-auth') {
        menuOptions.unshift({
          label: 'Reconnect',
          value: 'reconnectMcpServer',
        })
      } else {
        menuOptions.push({
          label: 'Reconnect',
          value: 'reconnectMcpServer',
        })
      }
    }
    menuOptions.push({
      label: 'Disable',
      value: 'toggle-enabled',
    })
  }

  // If there are no other options, add a back option so Select handles escape
  if (menuOptions.length === 0) {
    menuOptions.push({
      label: 'Back',
      value: 'back',
    })
  }

  return menuOptions
}
