import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import type { Message } from '../types/message.js'
import { hashContent } from '../utils/hash.js'

/**
 * Consecutive identical tool-call batches after which we inject a corrective
 * user message. "Identical" means same tool name, same input, AND same output
 * — polling a command whose output changes is therefore not flagged.
 */
export const TOOL_REPEAT_WARN_THRESHOLD = 4

/**
 * Consecutive identical tool-call batches after which the turn is terminated.
 * Weak models can get stuck re-issuing the same search that returns nothing;
 * without this a background subagent can burn until the user notices.
 * (Observed: one subagent issued the same grep 934 times over 71 minutes.)
 */
export const TOOL_REPEAT_ABORT_THRESHOLD = 8

/**
 * Harness notices that embed a unique tool_use_id / background task id / file
 * path. Without normalizing them, identical calls that produce large or
 * backgrounded output would look different every turn and bypass detection.
 * Patterns are anchored to harness-generated prefixes so user output that
 * happens to contain similar text is not rewritten.
 */
const DYNAMIC_PATH_PATTERNS = [
  // toolResultStorage.buildLargeToolResultMessage / TaskOutput
  /(Output (?:too large|truncated) \([^)]+\)\. Full output saved to: )[^\n]+/g,
  // BashTool / PowerShellTool backgroundInfo (task id)
  /((?:moved to the background|backgrounded by user|running in background) with ID: )[^\s.]+/g,
  // BashTool / PowerShellTool backgroundInfo (output path)
  /(Output is being written to: )[^\n]+/g,
  // MCP large output (mcpOutputStorage.getLargeOutputInstructions)
  /(Output has been saved to )[^\n]+/g,
  /(from the file at )[^\n]+?(?= in sequential chunks)/g,
]

/** Deterministic JSON stringification with sorted object keys. Mirrors
 * JSON.stringify semantics for undefined (object props dropped, array holes
 * become null) so equivalent payloads compare equal. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined'
  }
  if (Array.isArray(value)) {
    return `[${value
      .map(entry => (entry === undefined ? 'null' : stableStringify(entry)))
      .join(',')}]`
  }
  const record = value as Record<string, unknown>
  const entries: string[] = []
  for (const key of Object.keys(record).sort()) {
    if (record[key] === undefined) continue
    entries.push(`${JSON.stringify(key)}:${stableStringify(record[key])}`)
  }
  return `{${entries.join(',')}}`
}

/**
 * Normalize volatile values in tool INPUTS. Weak models get stuck bumping a
 * pagination counter (`head_limit: 51, 52, 53…`, `offset`, `limit`, `-n 10`,
 * `sed -n '51,60p'`) while the tool returns the exact same output every turn.
 * Exact input matching misses that loop. Results remain part of the signature,
 * so genuine iteration (paging through new content) hashes differently and is
 * not flagged.
 */
function normalizeVolatileInputs(value: unknown): unknown {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? 0 : value
  }
  if (typeof value === 'string') {
    return value.replace(/\d+/g, '#')
  }
  if (Array.isArray(value)) {
    return value.map(normalizeVolatileInputs)
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    let changed = false
    const next: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(record)) {
      const normalized = normalizeVolatileInputs(entry)
      next[key] = normalized
      if (normalized !== entry) changed = true
    }
    return changed ? next : value
  }
  return value
}

/** Replace dynamic filesystem paths in persisted-output notices so the same
 * large result compares equal across turns. */
function normalizeDynamicPaths(value: unknown): unknown {
  if (typeof value === 'string') {
    let normalized = value
    for (const pattern of DYNAMIC_PATH_PATTERNS) {
      normalized = normalized.replace(pattern, '$1<dynamic>')
    }
    return normalized
  }
  if (Array.isArray(value)) {
    return value.map(normalizeDynamicPaths)
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    let changed = false
    const next: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(record)) {
      const normalized = normalizeDynamicPaths(entry)
      next[key] = normalized
      if (normalized !== entry) changed = true
    }
    return changed ? next : value
  }
  return value
}

export type ToolResultContent = {
  isError: boolean
  content: unknown
}

/**
 * Map tool_use_id -> normalized tool result (content + error flag) for a batch
 * of tool results. Used to detect loops where both the call and its output
 * repeat.
 */
export function collectToolResultContents(
  messages: readonly Message[],
): Map<string, ToolResultContent> {
  const contents = new Map<string, ToolResultContent>()
  for (const message of messages) {
    if (message.type !== 'user') continue
    const content = message.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type === 'tool_result') {
        contents.set(block.tool_use_id, {
          isError: block.is_error === true,
          content: normalizeDynamicPaths(block.content),
        })
      }
    }
  }
  return contents
}

/**
 * Signature covering the tool name, its input (with volatile numeric values
 * normalized away), and the normalized result content of every block in the
 * batch. Two batches produce the same signature only if they called the same
 * tools with equivalent inputs and got the same outputs.
 */
export function buildToolBatchSignature(
  toolUseBlocks: readonly ToolUseBlock[],
  resultsByToolUseId?: ReadonlyMap<string, ToolResultContent>,
): string {
  return toolUseBlocks
    .map(block => {
      const result = resultsByToolUseId?.get(block.id)
      let resultHash = ''
      if (result !== undefined) {
        const serialized =
          typeof result.content === 'string'
            ? result.content
            : stableStringify(result.content)
        resultHash = hashContent(
          `${result.isError ? '1' : '0'}\u0000${serialized}`,
        )
      }
      return `${block.name}\u0000${stableStringify(normalizeVolatileInputs(block.input))}\u0000${resultHash}`
    })
    .join('\u0001')
}

export type RepetitionVerdict = {
  /** Consecutive repeats of the signature, or cycles of the repeating pattern. */
  count: number
  /** 1 for consecutive identical calls; >=2 for a short repeating cycle. */
  period: number
  /** True exactly once per streak, when the warning threshold is crossed. */
  shouldWarn: boolean
  /** True from the abort threshold onward. */
  shouldAbort: boolean
}

/** Cycles of a period-2..4 pattern before warning / aborting. */
export const TOOL_CYCLE_WARN_CYCLES = 3
export const TOOL_CYCLE_ABORT_CYCLES = 4
export const TOOL_CYCLE_MAX_PERIOD = 4
const HISTORY_LIMIT = TOOL_CYCLE_MAX_PERIOD * 4

/**
 * Detect a short repeating cycle at the tail of the history, e.g. models that
 * get stuck alternating Read(file) → Grep(pattern) → Read(file) → … with
 * identical results. Returns the cycle length and how many times it repeated.
 */
function detectCycle(
  history: readonly string[],
): { period: number; cycles: number } | null {
  const maxPeriod = Math.min(
    TOOL_CYCLE_MAX_PERIOD,
    Math.floor(history.length / TOOL_CYCLE_WARN_CYCLES),
  )
  for (let period = 2; period <= maxPeriod; period++) {
    let matches = 0
    for (let i = history.length - 1; i >= period; i--) {
      if (history[i] !== history[i - period]) break
      matches++
    }
    const cycles = Math.floor((matches + period) / period)
    if (cycles >= TOOL_CYCLE_WARN_CYCLES) {
      return { period, cycles }
    }
  }
  return null
}

/**
 * Tracks the signature of the most recent tool-call batches across query loop
 * iterations. Detects both consecutive identical calls (period 1) and short
 * repeating cycles (period 2..4) whose results never change.
 */
export class ToolCallRepetitionTracker {
  private lastSignature: string | null = null
  private count = 0
  private history: string[] = []
  private warned = false

  /** Forget the current streak (e.g. after new user input arrives). */
  reset(): void {
    this.lastSignature = null
    this.count = 0
    this.history = []
    this.warned = false
  }

  observe(signature: string): RepetitionVerdict {
    if (signature === '') {
      // No tool calls — nothing to track.
      this.reset()
      return { count: 0, period: 0, shouldWarn: false, shouldAbort: false }
    }

    if (signature === this.lastSignature) {
      this.count++
    } else {
      this.lastSignature = signature
      this.count = 1
    }
    this.history.push(signature)
    if (this.history.length > HISTORY_LIMIT) this.history.shift()

    const cycle = detectCycle(this.history)

    // Consecutive-identical (period 1) takes precedence once it reaches the
    // warning threshold; before that, a short cycle may already be obvious.
    let count: number
    let period: number
    if (this.count >= TOOL_REPEAT_WARN_THRESHOLD) {
      count = this.count
      period = 1
    } else if (cycle) {
      count = cycle.cycles
      period = cycle.period
    } else {
      count = this.count
      period = 1
    }

    const shouldAbort =
      (period === 1 && this.count >= TOOL_REPEAT_ABORT_THRESHOLD) ||
      (period > 1 && count >= TOOL_CYCLE_ABORT_CYCLES)

    const shouldWarn =
      !this.warned &&
      !shouldAbort &&
      ((period === 1 && count === TOOL_REPEAT_WARN_THRESHOLD) ||
        (period > 1 && count >= TOOL_CYCLE_WARN_CYCLES))

    if (shouldWarn) this.warned = true

    // No loop in progress — a future loop should warn again.
    if (this.count < 2 && !cycle) this.warned = false

    return { count, period, shouldWarn, shouldAbort }
  }
}
