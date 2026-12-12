export const AGENT_TOOL_NAME = 'Agent'
// Legacy wire name for backward compat (permission rules, hooks, resumed sessions)
export const LEGACY_AGENT_TOOL_NAME = 'Task'
export const VERIFICATION_AGENT_TYPE = 'verification'

// Hard safety cap for a subagent run when neither the caller nor the agent
// definition specifies maxTurns. Subagents can run unattended (background),
// so an unbounded loop can burn tokens for as long as the process lives.
// Matches the fork subagent's cap.
export const DEFAULT_SUBAGENT_MAX_TURNS = 200

/** Default maxTurns with an env override for unusually long agent runs. */
export function getDefaultSubagentMaxTurns(): number {
  const raw = Number.parseInt(
    process.env.CLAUDE_CODE_SUBAGENT_MAX_TURNS ?? '',
    10,
  )
  return Number.isInteger(raw) && raw > 0
    ? raw
    : DEFAULT_SUBAGENT_MAX_TURNS
}

// Built-in agents that run once and return a report — the parent never
// SendMessages back to continue them. Skip the agentId/SendMessage/usage
// trailer for these to save tokens (~135 chars × 34M Explore runs/week).
export const ONE_SHOT_BUILTIN_AGENT_TYPES: ReadonlySet<string> = new Set([
  'Explore',
  'Plan',
])
