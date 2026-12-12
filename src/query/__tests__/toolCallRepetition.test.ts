import { describe, expect, test } from 'bun:test'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import {
  buildToolBatchSignature,
  collectToolResultContents,
  stableStringify,
  TOOL_REPEAT_ABORT_THRESHOLD,
  TOOL_REPEAT_WARN_THRESHOLD,
  ToolCallRepetitionTracker,
} from '../toolCallRepetition'
import type { Message } from '../../types/message.js'

function toolUse(id: string, name: string, input: Record<string, unknown>) {
  return { type: 'tool_use', id, name, input } as unknown as ToolUseBlock
}

function toolResult(id: string, content: string, isError = false): Message {
  return {
    type: 'user',
    uuid: `u-${id}`,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: id, content, is_error: isError },
      ],
    },
  } as unknown as Message
}

function results(
  id: string,
  content: string,
  isError = false,
): Map<string, { isError: boolean; content: unknown }> {
  return new Map([[id, { isError, content }]])
}

describe('stableStringify', () => {
  test('sorts object keys', () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
  })

  test('handles nested arrays and objects', () => {
    expect(stableStringify({ b: [1, { d: 2, c: 3 }], a: 'x' })).toBe(
      '{"a":"x","b":[1,{"c":3,"d":2}]}',
    )
  })

  test('drops undefined object properties like JSON.stringify', () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}')
  })
})

describe('collectToolResultContents', () => {
  test('maps tool_use_id to normalized content and error flag', () => {
    const contents = collectToolResultContents([
      toolResult('call_1', 'hello'),
      toolResult('call_2', 'boom', true),
    ])
    expect(contents.get('call_1')).toEqual({
      isError: false,
      content: 'hello',
    })
    expect(contents.get('call_2')).toEqual({ isError: true, content: 'boom' })
  })

  test('normalizes persisted-output paths with unique ids', () => {
    const contents = collectToolResultContents([
      toolResult(
        'call_1',
        'Output too large (2.3 MB). Full output saved to: /session/tool-results/a.txt',
      ),
    ])
    expect(contents.get('call_1')!.content).toBe(
      'Output too large (2.3 MB). Full output saved to: <dynamic>',
    )
  })

  test('ignores non-user messages', () => {
    const assistant = {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hi' }] },
    } as unknown as Message
    expect(collectToolResultContents([assistant]).size).toBe(0)
  })
})

describe('buildToolBatchSignature', () => {
  test('is stable across key ordering', () => {
    const a = buildToolBatchSignature([
      toolUse('call_1', 'Bash', { command: 'ls', description: 'list' }),
    ])
    const b = buildToolBatchSignature([
      toolUse('call_1', 'Bash', { description: 'list', command: 'ls' }),
    ])
    expect(a).toBe(b)
  })

  test('changes when the result changes', () => {
    const block = [toolUse('call_1', 'Bash', { command: 'ls' })]
    const before = buildToolBatchSignature(block, results('call_1', 'same'))
    const after = buildToolBatchSignature(block, results('call_1', 'different'))
    expect(before).not.toBe(after)
  })

  test('changes when the error flag changes', () => {
    const block = [toolUse('call_1', 'Bash', { command: 'ls' })]
    const ok = buildToolBatchSignature(block, results('call_1', 'same', false))
    const err = buildToolBatchSignature(block, results('call_1', 'same', true))
    expect(ok).not.toBe(err)
  })

  test('changes when the input changes (same tool)', () => {
    const a = buildToolBatchSignature([
      toolUse('call_1', 'Bash', { command: 'ls' }),
    ])
    const b = buildToolBatchSignature([
      toolUse('call_1', 'Bash', { command: 'pwd' }),
    ])
    expect(a).not.toBe(b)
  })

  test('changes when the tool name changes (same input)', () => {
    const a = buildToolBatchSignature([
      toolUse('call_1', 'Bash', { command: 'ls' }),
    ])
    const b = buildToolBatchSignature([
      toolUse('call_1', 'Grep', { command: 'ls' }),
    ])
    expect(a).not.toBe(b)
  })

  test('ignores unique ids inside persisted-output paths', () => {
    const block = [toolUse('call_1', 'Bash', { command: 'cat big.log' })]
    const first = buildToolBatchSignature(
      block,
      collectToolResultContents([
        toolResult(
          'call_1',
          'Output too large (2.3 MB). Full output saved to: /s/tool-results/call_a.txt\nPreview: same',
        ),
      ]),
    )
    const second = buildToolBatchSignature(
      block,
      collectToolResultContents([
        toolResult(
          'call_1',
          'Output too large (2.3 MB). Full output saved to: /s/tool-results/call_b.txt\nPreview: same',
        ),
      ]),
    )
    expect(first).toBe(second)
  })

  test('ignores truncated-output paths (TaskOutput)', () => {
    const block = [toolUse('call_1', 'Bash', { command: 'tail -f app.log' })]
    const a = buildToolBatchSignature(
      block,
      collectToolResultContents([
        toolResult(
          'call_1',
          '\nOutput truncated (900KB total). Full output saved to: /a/out_1.log',
        ),
      ]),
    )
    const b = buildToolBatchSignature(
      block,
      collectToolResultContents([
        toolResult(
          'call_1',
          '\nOutput truncated (900KB total). Full output saved to: /b/out_2.log',
        ),
      ]),
    )
    expect(a).toBe(b)
  })

  test('ignores background task ids and paths', () => {
    const block = [toolUse('call_1', 'Bash', { command: 'npm run dev' })]
    const a = buildToolBatchSignature(
      block,
      collectToolResultContents([
        toolResult(
          'call_1',
          'Command running in background with ID: task_aaa. Output is being written to: /tmp/task_aaa.output',
        ),
      ]),
    )
    const b = buildToolBatchSignature(
      block,
      collectToolResultContents([
        toolResult(
          'call_1',
          'Command running in background with ID: task_bbb. Output is being written to: /tmp/task_bbb.output',
        ),
      ]),
    )
    expect(a).toBe(b)
  })

  test('ignores MCP large-output paths', () => {
    const block = [toolUse('call_1', 'mcp__thing', { q: 'x' })]
    const make = (path: string) =>
      collectToolResultContents([
        toolResult(
          'call_1',
          `Error: result (200,000 characters) exceeds maximum allowed tokens. Output has been saved to ${path}.\n` +
            `- You MUST read the content from the file at ${path} in sequential chunks until 100% of the content has been read.`,
        ),
      ])
    expect(buildToolBatchSignature(block, make('/a/1.json'))).toBe(
      buildToolBatchSignature(block, make('/b/2.json')),
    )
  })

  test('does not rewrite user output that mentions persistence phrases', () => {
    const block = [toolUse('call_1', 'Bash', { command: 'cat report' })]
    const a = buildToolBatchSignature(
      block,
      collectToolResultContents([
        toolResult('call_1', 'Full output saved to: /tmp/report-1.txt'),
      ]),
    )
    const b = buildToolBatchSignature(
      block,
      collectToolResultContents([
        toolResult('call_1', 'Full output saved to: /tmp/report-2.txt'),
      ]),
    )
    expect(a).not.toBe(b)
  })
})

describe('ToolCallRepetitionTracker', () => {
  test('counts consecutive identical signatures', () => {
    const tracker = new ToolCallRepetitionTracker()
    expect(tracker.observe('sig').count).toBe(1)
    expect(tracker.observe('sig').count).toBe(2)
    expect(tracker.observe('sig').count).toBe(3)
  })

  test('resets when the signature changes', () => {
    const tracker = new ToolCallRepetitionTracker()
    tracker.observe('a')
    tracker.observe('a')
    expect(tracker.observe('b').count).toBe(1)
    expect(tracker.observe('b').count).toBe(2)
  })

  test('warns once at the warning threshold', () => {
    const tracker = new ToolCallRepetitionTracker()
    const verdicts = []
    for (let i = 0; i < TOOL_REPEAT_WARN_THRESHOLD + 2; i++) {
      verdicts.push(tracker.observe('sig'))
    }
    const warned = verdicts.filter(v => v.shouldWarn)
    expect(warned).toHaveLength(1)
    expect(warned[0]!.count).toBe(TOOL_REPEAT_WARN_THRESHOLD)
  })

  test('aborts at the abort threshold and keeps aborting', () => {
    const tracker = new ToolCallRepetitionTracker()
    for (let i = 1; i < TOOL_REPEAT_ABORT_THRESHOLD; i++) {
      expect(tracker.observe('sig').shouldAbort).toBe(false)
    }
    expect(tracker.observe('sig').shouldAbort).toBe(true)
    expect(tracker.observe('sig').shouldAbort).toBe(true)
  })

  test('a changed signature clears a pending abort', () => {
    const tracker = new ToolCallRepetitionTracker()
    for (let i = 0; i < TOOL_REPEAT_ABORT_THRESHOLD; i++) {
      tracker.observe('sig')
    }
    const afterChange = tracker.observe('other')
    expect(afterChange.shouldAbort).toBe(false)
    expect(afterChange.count).toBe(1)
  })

  test('reset() starts a fresh streak', () => {
    const tracker = new ToolCallRepetitionTracker()
    tracker.observe('sig')
    tracker.observe('sig')
    tracker.reset()
    expect(tracker.observe('sig').count).toBe(1)
  })

  test('an empty signature (no tools) resets tracking', () => {
    const tracker = new ToolCallRepetitionTracker()
    tracker.observe('sig')
    tracker.observe('sig')
    expect(tracker.observe('').count).toBe(0)
    expect(tracker.observe('sig').count).toBe(1)
  })
})
