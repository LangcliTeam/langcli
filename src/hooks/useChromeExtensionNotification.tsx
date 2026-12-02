import * as React from 'react'
import { getChromeFlagOverride } from '../bootstrap/state.js'
import { Text } from '../ink.js'
import { isClaudeAISubscriber } from '../utils/auth.js'
import { shouldEnableClaudeInChrome } from '../utils/claudeInChrome/setup.js'
import { isRunningOnHomespace } from '../utils/envUtils.js'
import { useStartupNotification } from './notifs/useStartupNotification.js'

const NATIVE_HOST_PORT = 12306
const NATIVE_HOST_PING_TIMEOUT_MS = 1500
const NATIVE_HOST_PING_ATTEMPTS = 6
const NATIVE_HOST_PING_INTERVAL_MS = 500

async function pingNativeHost(): Promise<boolean> {
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), NATIVE_HOST_PING_TIMEOUT_MS)
    const res = await fetch(`http://127.0.0.1:${NATIVE_HOST_PORT}/ping`, {
      method: 'GET',
      signal: controller.signal,
    })
    clearTimeout(timeout)
    return res.ok
  } catch {
    return false
  }
}

/**
 * The mcp-chrome bridge is spawned by the browser extension, so on startup it
 * may take a moment to come up. Retry briefly before concluding it is absent.
 */
async function isNativeHostReachable(): Promise<boolean> {
  for (let attempt = 0; attempt < NATIVE_HOST_PING_ATTEMPTS; attempt++) {
    if (await pingNativeHost()) return true
    if (attempt < NATIVE_HOST_PING_ATTEMPTS - 1) {
      await new Promise(resolve =>
        setTimeout(resolve, NATIVE_HOST_PING_INTERVAL_MS),
      )
    }
  }
  return false
}

function getChromeFlag(): boolean | undefined {
  if (process.argv.includes('--no-chrome')) {
    return false
  }
  if (
    process.argv.includes('--chrome') ||
    process.argv.includes('--chromium')
  ) {
    return true
  }
  return undefined
}

type RequestedBrowsers = { chrome: boolean; chromium: boolean }

function getRequestedBrowsers(): RequestedBrowsers {
  const override = getChromeFlagOverride()
  if (override) {
    return {
      chrome: override.chrome === true,
      chromium: override.chromium === true,
    }
  }
  return {
    chrome: process.argv.includes('--chrome'),
    chromium: process.argv.includes('--chromium'),
  }
}

function getBrowserLabel(browsers: RequestedBrowsers): string {
  if (browsers.chrome && browsers.chromium) return 'Chrome/Chromium'
  if (browsers.chromium) return 'Chromium'
  return 'Chrome'
}

export function useChromeExtensionNotification(): void {
  useStartupNotification(async () => {
    const chromeFlag = getChromeFlag()
    if (!shouldEnableClaudeInChrome(chromeFlag)) return null

    const browserLabel = getBrowserLabel(getRequestedBrowsers())
    const reachable = await isNativeHostReachable()
    if (!reachable && !isRunningOnHomespace()) {
      // Skip notification on Homespace since browser setup requires different steps (see go/hsproxy)
      return {
        key: 'chrome-extension-not-detected',
        jsx: (
          <Text color="warning">
            {`${browserLabel} extension not detected or ${browserLabel} not started yet? · https://langcli.com/docs/chrome_use to install`}
          </Text>
        ),
        priority: 'immediate',
        timeoutMs: 30000,
      }
    }

    if (chromeFlag === undefined) {
      // Show low priority notification only when the integration is enabled by default
      // (not explicitly enabled with --chrome/--chromium or disabled with --no-chrome)
      return {
        key: 'claude-in-chrome-default-enabled',
        text: `${browserLabel} Use mcp enabled · /chrome`,
        priority: 'low',
      }
    }
    if (chromeFlag && reachable) {
      return {
        key: 'claude-in-chrome-default-enabled',
        jsx: (
          <Text color="warning">
            {`${browserLabel} Use mcp connected · /chrome`}
          </Text>
        ),
        priority: 'immediate',
        timeoutMs: 30000,
      }
    }

    return null
  })
}
