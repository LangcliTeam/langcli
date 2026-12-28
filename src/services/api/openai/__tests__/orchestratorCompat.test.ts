import { describe, expect, test } from 'bun:test'
import { anthropicMessagesToOpenAI } from '../../../../../packages/@ant/model-provider/src/shared/openaiConvertMessages.js'
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { asSystemPrompt } from '../../../../utils/systemPromptType.js'
import {
  createAssistantMessage,
  createUserMessage,
  hasTrailingUnthoughtToolUse,
  sanitizeToolIdsForAnthropic,
  stripUnsignedThinkingBlocks,
} from '../../../../utils/messages.js'
import { buildOpenAIRequestBody } from '../requestBody.js'

function makeAssistantMsg(content: BetaContentBlock[]) {
  return createAssistantMessage({ content })
}

function readCall(id: string) {
  return {
    type: 'tool_use',
    id,
    name: 'Read',
    input: {},
    caller: { type: 'direct' },
  } as const
}

function readResult(tool_use_id: string) {
  return { type: 'tool_result', tool_use_id, content: 'ok' } as const
}

describe('Orchestrator cross-protocol compatibility', () => {
  test('stripUnsignedThinkingBlocks drops empty-signature thinking and keeps signed blocks', () => {
    const messages = [
      makeAssistantMsg([
        { type: 'thinking', thinking: 'from openai', signature: '' },
        { type: 'thinking', thinking: 'whitespace sig', signature: '   ' },
        { type: 'thinking', thinking: 'from claude', signature: 'sig-123' },
        { type: 'text', text: 'hello', citations: [] },
      ]),
      makeAssistantMsg([
        { type: 'thinking', thinking: 'only unsigned', signature: '' },
      ]),
    ]

    const stripped = stripUnsignedThinkingBlocks(messages)
    expect(stripped[0]!.message.content).toEqual([
      { type: 'thinking', thinking: 'from claude', signature: 'sig-123' },
      { type: 'text', text: 'hello', citations: [] },
    ])
    expect(stripped[1]!.message.content).toEqual([
      { type: 'text', text: '(continued)', citations: [] },
    ])

    const whitespaceAfterStrip = stripUnsignedThinkingBlocks([
      makeAssistantMsg([
        { type: 'thinking', thinking: 'unsigned', signature: '' },
        { type: 'text', text: '\n\n  ', citations: [] },
      ]),
    ])
    expect(whitespaceAfterStrip[0]!.message.content).toEqual([
      { type: 'text', text: '(continued)', citations: [] },
    ])
  })

  test('hasTrailingUnthoughtToolUse detects unthought trailing tool_use turns accurately', () => {
    const toolResultMsg = createUserMessage({ content: [readResult('tu-1')] })
    const userTextMsg = createUserMessage({ content: 'follow up question' })

    expect(
      hasTrailingUnthoughtToolUse([
        makeAssistantMsg([readCall('tu-1')]),
        toolResultMsg,
      ]),
    ).toBe(true)

    expect(
      hasTrailingUnthoughtToolUse([
        makeAssistantMsg([
          { type: 'thinking', thinking: 'plan', signature: 'sig-1' },
          readCall('tu-1'),
        ]),
        toolResultMsg,
      ]),
    ).toBe(false)

    expect(
      hasTrailingUnthoughtToolUse([
        makeAssistantMsg([readCall('tu-1')]),
        toolResultMsg,
        userTextMsg,
      ]),
    ).toBe(false)

    const mergedAutoEscalateMsg = createUserMessage({
      content: [
        readResult('tu-1'),
        {
          type: 'text',
          text: 'Orchestrator auto-escalated execution back to the Planner',
        },
      ],
    })

    expect(
      hasTrailingUnthoughtToolUse([
        makeAssistantMsg([readCall('tu-1')]),
        mergedAutoEscalateMsg,
      ]),
    ).toBe(true)
  })

  test('sanitizeToolIdsForAnthropic rewrites invalid OpenAI IDs consistently and avoids collisions', () => {
    const pair = (ids: string[]) => [
      makeAssistantMsg(ids.map(readCall)),
      createUserMessage({ content: ids.map(readResult) }),
    ]
    const cleanMsgs = pair(['toolu_valid-123'])
    expect(sanitizeToolIdsForAnthropic(cleanMsgs)).toBe(cleanMsgs)

    const sanitized = sanitizeToolIdsForAnthropic(
      pair(['functions.Read:0', 'a.b', 'a:b']),
    )
    const blocks = sanitized.flatMap(msg =>
      Array.isArray(msg.message.content) ? msg.message.content : [],
    )
    const ids = blocks.filter(b => b.type === 'tool_use').map(b => b.id)
    const resultIds = blocks
      .filter(b => b.type === 'tool_result')
      .map(b => b.tool_use_id)

    expect(ids).toEqual(resultIds)
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]+$/)
    expect(new Set(ids).size).toBe(3)
  })

  test('anthropicMessagesToOpenAI omits reasoning_content completely when includeReasoningContent is false', () => {
    const msg = makeAssistantMsg([
      {
        type: 'thinking',
        thinking: 'deepseek chain of thought',
        signature: '',
      },
      { type: 'text', text: 'done', citations: [] },
    ])

    const stripped = anthropicMessagesToOpenAI([msg], asSystemPrompt([]), {
      includeReasoningContent: false,
      padEmptyReasoningContent: false,
    })
    expect(stripped[0]).not.toHaveProperty('reasoning_content')
  })

  test('anthropicMessagesToOpenAI gates placeholder reasoning_content via padEmptyReasoningContent', () => {
    const msg = makeAssistantMsg([
      { type: 'text', text: 'done', citations: [] },
    ])

    const padded = anthropicMessagesToOpenAI([msg], asSystemPrompt([]), {
      padEmptyReasoningContent: true,
    })
    expect(padded[0]).toHaveProperty('reasoning_content', ' ')

    const unpadded = anthropicMessagesToOpenAI([msg], asSystemPrompt([]), {
      padEmptyReasoningContent: false,
    })
    expect(unpadded[0]).not.toHaveProperty('reasoning_content')
  })

  test('buildOpenAIRequestBody omits DeepSeek thinking fields for gpt-6.3-astra and kimi-k3.1-pro', () => {
    const base = {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolChoice: undefined,
      enableThinking: true,
      maxTokens: 1024,
      temperatureOverride: 0.2,
    }

    for (const model of ['gpt-6.3-astra', 'kimi-k3.1-pro']) {
      const body = buildOpenAIRequestBody({
        ...base,
        model,
        effortValue: 'high',
      })
      expect(body.thinking).toBeUndefined()
      expect(body.chat_template_kwargs).toBeUndefined()
      expect(body.reasoning_effort).toBe('high')
      expect(body.temperature).toBeUndefined()

      const noEffortBody = buildOpenAIRequestBody({
        ...base,
        model,
        effortValue: undefined,
      })
      expect(noEffortBody.temperature).toBe(0.2)
    }

    for (const model of ['deepseek-flash', 'glm-5.3', 'glm-5.3-flash']) {
      const body = buildOpenAIRequestBody({
        ...base,
        model,
        effortValue: 'max',
      })
      expect(body.thinking).toEqual({ type: 'enabled' })
      expect(body.chat_template_kwargs).toEqual({ thinking: true })
      expect(body.reasoning_effort).toBe('max')
      expect(body.temperature).toBeUndefined()
    }
  })
})
