import { type Tool, type Tools, toolMatchesName } from '../../Tool.js'
import {
  isDeferredTool,
  TOOL_SEARCH_TOOL_NAME,
} from '../../tools/ToolSearchTool/prompt.js'
import type { Message } from '../../types/message.js'
import { toolToAPISchema } from '../../utils/api.js'
import {
  extractDiscoveredToolNames,
  isToolSearchEnabled,
} from '../../utils/toolSearch.js'
import { getInitializationStatus } from '../lsp/manager.js'
import type { Options } from './claude.js'

/**
 * Determines if an LSP tool should be deferred (tool appears with defer_loading: true)
 * because LSP initialization is not yet complete.
 */
function shouldDeferLspTool(tool: Tool): boolean {
  if (!('isLsp' in tool) || !tool.isLsp) {
    return false
  }
  const status = getInitializationStatus()
  // Defer when pending or not started
  return status.status === 'pending' || status.status === 'not-started'
}

// Decide once per request. The full pool is still needed to describe deferred
// tools, but only the selected schemas may be exposed to either provider.
export async function prepareToolsForRequest(
  messages: Message[],
  tools: Tools,
  options: Pick<
    Options,
    | 'model'
    | 'getToolPermissionContext'
    | 'agents'
    | 'allowedAgentTypes'
    | 'hasPendingMcpServers'
  >,
) {
  const enabled = await isToolSearchEnabled(
    options.model,
    tools,
    options.getToolPermissionContext,
    options.agents,
    'query',
  )
  const deferredToolNames = new Set<string>()
  if (enabled) {
    for (const tool of tools) {
      if (isDeferredTool(tool)) deferredToolNames.add(tool.name)
    }
  }

  // Pending MCP servers may still supply deferred tools between turns.
  const useToolSearch =
    enabled && (deferredToolNames.size > 0 || !!options.hasPendingMcpServers)
  const discovered = useToolSearch ? extractDiscoveredToolNames(messages) : null
  const filteredTools = tools.filter(tool => {
    if (toolMatchesName(tool, TOOL_SEARCH_TOOL_NAME)) return useToolSearch
    return !deferredToolNames.has(tool.name) || discovered?.has(tool.name)
  })
  const willDefer = (tool: Tool) =>
    useToolSearch &&
    (deferredToolNames.has(tool.name) || shouldDeferLspTool(tool))
  const toolSchemas = await Promise.all(
    filteredTools.map(tool =>
      toolToAPISchema(tool, {
        getToolPermissionContext: options.getToolPermissionContext,
        tools,
        agents: options.agents,
        allowedAgentTypes: options.allowedAgentTypes,
        model: options.model,
        deferLoading: willDefer(tool),
      }),
    ),
  )
  return {
    useToolSearch,
    deferredToolNames,
    filteredTools,
    toolSchemas,
    willDefer,
  }
}

export type PreparedTools = Awaited<ReturnType<typeof prepareToolsForRequest>>
