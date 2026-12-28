import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type {
  AssistantMessage,
  Message,
  StreamEvent,
} from '../types/message.js'

/**
 * Some providers restart tool IDs at zero for every response. Allocate IDs
 * before the SDK, tools and transcript see a call, so pairing can still
 * discard real duplicates in replayed history.
 */
export class ToolUseIdTracker {
  private readonly used = new Set<string>()
  private readonly nextSuffix = new Map<string, number>()
  private readonly pending = new Map<string, string[]>()

  constructor(history: readonly Message[]) {
    for (const message of history) {
      const content = message.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block.type === 'tool_use') this.used.add(block.id)
        if (block.type === 'tool_result') this.used.add(block.tool_use_id)
      }
    }
  }

  private allocate(raw: string): string {
    let id = raw
    if (this.used.has(raw)) {
      let suffix = this.nextSuffix.get(raw) ?? 2
      do {
        id = `${raw}_${suffix++}`
      } while (this.used.has(id))
      this.nextSuffix.set(raw, suffix)
    }
    this.used.add(id)
    return id
  }

  startResponse(): void {
    this.pending.clear()
  }

  // The SDK can publish block starts before the assembled assistant message.
  // OpenAI may assemble several calls at once, including repeated raw IDs.
  trackStreamEvent(message: StreamEvent): StreamEvent {
    const event = message.event as BetaRawMessageStreamEvent
    if (
      event.type !== 'content_block_start' ||
      event.content_block.type !== 'tool_use'
    ) {
      return message
    }
    const block = event.content_block
    const id = this.allocate(block.id)
    const queue = this.pending.get(block.id)
    if (queue) queue.push(id)
    else this.pending.set(block.id, [id])
    if (id === block.id) return message
    return {
      ...message,
      event: { ...event, content_block: { ...block, id } },
    }
  }

  assignIds(message: AssistantMessage): void {
    const content = message.message.content
    if (!Array.isArray(content)) return
    for (const [index, block] of content.entries()) {
      if (block.type !== 'tool_use') continue
      const id = this.pending.get(block.id)?.shift() ?? this.allocate(block.id)
      // Preserve the message reference for later usage/stop_reason deltas.
      if (id !== block.id) content[index] = { ...block, id }
    }
  }
}
