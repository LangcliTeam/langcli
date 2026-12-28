import type {
  BetaContentBlockParam,
  BetaToolResultBlockParam,
  BetaToolUseBlock,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
  ChatCompletionSystemMessageParam,
  ChatCompletionToolMessageParam,
  ChatCompletionUserMessageParam,
} from 'openai/resources/chat/completions/completions.mjs'
import type { AssistantMessage, UserMessage } from '../types/message.js'
import type { SystemPrompt } from '../types/systemPrompt.js'

export interface ConvertMessagesOptions {
  /** When true, preserve thinking blocks as reasoning_content on assistant messages
   *  (required for DeepSeek thinking mode with tool calls). */
  enableThinking?: boolean
  /** When false, omit reasoning_content entirely (both real thinking blocks and
   *  placeholder spaces) for strict OpenAI endpoints (e.g. GPT-6.x). Defaults to true. */
  includeReasoningContent?: boolean
  /** When true (default), insert a single-space reasoning_content placeholder on
   *  assistant messages without thinking blocks (required by DeepSeek/Kimi/GLM).
   *  Set false for strict OpenAI endpoints (e.g. GPT-6.x). */
  padEmptyReasoningContent?: boolean
}

/**
 * Convert internal (UserMessage | AssistantMessage)[] to OpenAI-format messages.
 *
 * Key conversions:
 * - system prompt → role: "system" message prepended
 * - tool_use blocks → tool_calls[] on assistant message
 * - tool_result blocks → role: "tool" messages
 * - thinking blocks → preserved as reasoning_content (DeepSeek requires passing it back)
 * - cache_control → stripped
 */
export function anthropicMessagesToOpenAI(
  messages: (UserMessage | AssistantMessage)[],
  systemPrompt: SystemPrompt,
  options?: ConvertMessagesOptions,
): ChatCompletionMessageParam[] {
  const result: ChatCompletionMessageParam[] = []
  const includeReasoningContent = options?.includeReasoningContent ?? true
  const padEmptyReasoningContent =
    includeReasoningContent && (options?.padEmptyReasoningContent ?? true)

  // Prepend system prompt as system message
  const systemText = systemPromptToText(systemPrompt)
  if (systemText) {
    result.push({
      role: 'system',
      content: systemText,
    } satisfies ChatCompletionSystemMessageParam)
  }

  for (const msg of messages) {
    switch (msg.type) {
      case 'user':
        result.push(...convertInternalUserMessage(msg))
        break
      case 'assistant':
        result.push(
          ...convertInternalAssistantMessage(
            msg,
            includeReasoningContent,
            padEmptyReasoningContent,
          ),
        )
        break
      default:
        break
    }
  }

  return result
}

function systemPromptToText(systemPrompt: SystemPrompt): string {
  if (!systemPrompt || systemPrompt.length === 0) return ''
  return systemPrompt.filter(Boolean).join('\n\n')
}

function convertInternalUserMessage(
  msg: UserMessage,
): ChatCompletionMessageParam[] {
  const result: ChatCompletionMessageParam[] = []
  const content = msg.message.content

  if (typeof content === 'string') {
    result.push({
      role: 'user',
      content,
    } satisfies ChatCompletionUserMessageParam)
  } else if (Array.isArray(content)) {
    type ContentPart =
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string } }
    // 按原始顺序收集内容块，保留图文混排次序
    const parts: ContentPart[] = []
    const toolResults: BetaToolResultBlockParam[] = []
    const toolResultImages: Array<{
      type: 'image_url'
      image_url: { url: string }
    }> = []

    for (const block of content) {
      if (typeof block === 'string') {
        parts.push({ type: 'text', text: block })
      } else if (block.type === 'text') {
        parts.push({ type: 'text', text: block.text })
      } else if (block.type === 'tool_result') {
        toolResults.push(block as BetaToolResultBlockParam)
      } else if (block.type === 'image') {
        const imagePart = convertImageBlockToOpenAI(
          block as unknown as Record<string, unknown>,
        )
        if (imagePart) {
          parts.push(imagePart)
        }
      }
    }

    // CRITICAL: tool messages must come BEFORE any user message in the result.
    // OpenAI API requires that a tool message immediately follows the assistant
    // message with tool_calls. If we emit a user message first, the API will
    // reject the request with "insufficient tool messages following tool_calls".
    for (const tr of toolResults) {
      const { toolMessage, images } = convertToolResult(tr)
      result.push(toolMessage)
      // tool 消息不允许携带 image_url（OpenAI 规范），图片改挂到紧随其后的 user 消息；
      // tool_result 在原始消息中先于其余块出现，插到最前以保持图文对应关系
      toolResultImages.push(...images)
    }

    const hasImage =
      toolResultImages.length > 0 || parts.some(p => p.type === 'image_url')

    if (hasImage) {
      // 多模态消息：保持原始顺序输出（空文本块部分网关会拒绝，过滤掉）
      const multiContent = [...toolResultImages, ...parts].filter(
        p => p.type !== 'text' || p.text,
      )
      result.push({
        role: 'user',
        content: multiContent,
      } satisfies ChatCompletionUserMessageParam)
    } else {
      const text = parts
        .map(p => (p.type === 'text' ? p.text : ''))
        .filter(Boolean)
        .join('\n')
      if (text) {
        result.push({
          role: 'user',
          content: text,
        } satisfies ChatCompletionUserMessageParam)
      }
    }
  }

  return result
}

/**
 * 将 tool_result 转为 OpenAI tool 消息，并提取其中的 image 块。
 * （OpenAI 规范不允许 tool 消息携带 image_url，图片由调用方挂到后续 user 消息上）
 */
function convertToolResult(
  block: BetaToolResultBlockParam,
): {
  toolMessage: ChatCompletionToolMessageParam
  images: Array<{ type: 'image_url'; image_url: { url: string } }>
} {
  let content: string
  const images: Array<{ type: 'image_url'; image_url: { url: string } }> = []
  if (typeof block.content === 'string') {
    content = block.content
  } else if (Array.isArray(block.content)) {
    const textParts: string[] = []
    for (const c of block.content) {
      if (typeof c === 'string') {
        textParts.push(c)
      } else if ('text' in c) {
        textParts.push(c.text)
      } else if ((c as { type?: string }).type === 'image') {
        const imagePart = convertImageBlockToOpenAI(
          c as unknown as Record<string, unknown>,
        )
        if (imagePart) {
          images.push(imagePart)
        }
      }
    }
    content = textParts.filter(Boolean).join('\n')
  } else {
    content = ''
  }

  return {
    toolMessage: {
      role: 'tool',
      tool_call_id: block.tool_use_id,
      content,
    },
    images,
  }
}

function convertInternalAssistantMessage(
  msg: AssistantMessage,
  includeReasoningContent: boolean,
  padEmptyReasoningContent: boolean,
): ChatCompletionMessageParam[] {
  const content = msg.message.content

  if (typeof content === 'string') {
    return [
      {
        role: 'assistant',
        content,
      } satisfies ChatCompletionAssistantMessageParam,
    ]
  }

  if (!Array.isArray(content)) {
    return [
      {
        role: 'assistant',
        content: '',
      } satisfies ChatCompletionAssistantMessageParam,
    ]
  }

  const textParts: string[] = []
  const toolCalls: NonNullable<
    ChatCompletionAssistantMessageParam['tool_calls']
  > = []
  const reasoningParts: string[] = []

  for (const block of content) {
    if (typeof block === 'string') {
      textParts.push(block)
    } else if (block.type === 'text') {
      textParts.push(block.text)
    } else if (block.type === 'tool_use') {
      const tu = block as BetaToolUseBlock
      toolCalls.push({
        id: tu.id,
        type: 'function',
        function: {
          name: tu.name,
          arguments:
            typeof tu.input === 'string' ? tu.input : JSON.stringify(tu.input),
        },
      })
    } else if (block.type === 'thinking') {
      if (includeReasoningContent) {
        // DeepSeek thinking mode: always preserve reasoning_content.
        // DeepSeek requires reasoning_content to be passed back in subsequent requests,
        // especially when tool calls are involved (returns 400 if missing).
        const thinkingText = (block as unknown as Record<string, unknown>)
          .thinking
        if (typeof thinkingText === 'string' && thinkingText) {
          reasoningParts.push(thinkingText)
        }
      }
    }
    // Skip redacted_thinking, server_tool_use, etc.
  }

  if (reasoningParts.length === 0 && padEmptyReasoningContent) {
    reasoningParts.push(" ");
  }
  const result: ChatCompletionAssistantMessageParam = {
    role: 'assistant',
    content: textParts.length > 0 ? textParts.join('\n') : null,
    ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
    ...(reasoningParts.length > 0 && {
      reasoning_content: reasoningParts.join('\n'),
    }),
  }

  return [result]
}

/**
 * 将 Anthropic image 块转换为 OpenAI image_url 格式。
 *
 * Anthropic 格式: { type: "image", source: { type: "base64", media_type: "image/png", data: "..." } }
 * OpenAI 格式: { type: "image_url", image_url: { url: "data:image/png;base64,..." } }
 */
function convertImageBlockToOpenAI(
  block: Record<string, unknown>,
): { type: 'image_url'; image_url: { url: string } } | null {
  const source = block.source as Record<string, unknown> | undefined
  if (!source) return null

  if (source.type === 'base64' && typeof source.data === 'string') {
    // 去除 base64 中的空白字符（换行/空格），空数据会产生非法 data URL，直接丢弃
    const data = source.data.replace(/\s+/g, '')
    if (!data) return null
    const mediaType = (source.media_type as string) || 'image/png'
    return {
      type: 'image_url',
      image_url: {
        url: `data:${mediaType};base64,${data}`,
      },
    }
  }

  // url 类型的图片直接传递
  if (source.type === 'url' && typeof source.url === 'string') {
    return {
      type: 'image_url',
      image_url: {
        url: source.url,
      },
    }
  }

  return null
}
