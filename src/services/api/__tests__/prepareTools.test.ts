import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { getEmptyToolPermissionContext, type Tools } from '../../../Tool.js'
import { FileReadTool } from '../../../tools/FileReadTool/FileReadTool.js'
import { ToolSearchTool } from '../../../tools/ToolSearchTool/ToolSearchTool.js'
import type { Message } from '../../../types/message.js'
import * as context from '../../../utils/analyzeContext.js'
import * as betas from '../../../utils/betas.js'
import { createUserMessage } from '../../../utils/messages.js'
import { prepareToolsForRequest } from '../prepareTools.js'

const base = [FileReadTool, ToolSearchTool]
const mcp = { ...FileReadTool, name: 'mcp__demo__lookup', isMcp: true }
const saved = new Map<string, string | undefined>()
beforeEach(() => {
  for (const key of [
    'ENABLE_TOOL_SEARCH',
    'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  ]) {
    saved.set(key, process.env[key])
  }
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  process.env.ENABLE_TOOL_SEARCH = 'true'
})
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

for (const model of ['claude-opus-5-5', 'deepseek-flash']) {
  describe(`ToolSearch in ${model} requests`, () => {
    async function prepare(
      tools: Tools,
      pending = false,
      messages: Message[] = [],
    ) {
      const result = await prepareToolsForRequest(messages, tools, {
        model,
        agents: [],
        hasPendingMcpServers: pending,
        getToolPermissionContext: async () => getEmptyToolPermissionContext(),
      })
      return result.toolSchemas.map(schema =>
        'name' in schema ? schema.name : schema.type,
      )
    }

    test('omits search when nothing can be discovered', async () => {
      expect(await prepare(base)).toEqual(['Read'])
    })

    test('keeps search while waiting for a server to connect', async () => {
      expect(await prepare(base, true)).toEqual(['Read', 'ToolSearch'])
    })

    test('sends inline tools without search below the auto threshold', async () => {
      process.env.ENABLE_TOOL_SEARCH = 'auto:95'
      const headers = spyOn(betas, 'getMergedBetas').mockReturnValue([])
      const tokens = spyOn(
        context,
        'countToolDefinitionTokens',
      ).mockResolvedValue(100)
      try {
        expect(await prepare([...base, mcp])).toEqual(['Read', mcp.name])
      } finally {
        tokens.mockRestore()
        headers.mockRestore()
      }
    })

    test('advertises deferred schemas only after discovery', async () => {
      const tools = [...base, mcp]
      expect(await prepare(tools)).toEqual(['Read', 'ToolSearch'])
      const discovery = ToolSearchTool.mapToolResultToToolResultBlockParam(
        { matches: [mcp.name], query: mcp.name, total_deferred_tools: 1 },
        'search',
      )
      expect(
        await prepare(tools, false, [
          createUserMessage({ content: [discovery] }),
        ]),
      ).toEqual(['Read', 'ToolSearch', mcp.name])
    })
  })
}
