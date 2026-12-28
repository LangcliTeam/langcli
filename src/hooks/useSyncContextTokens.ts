import { useEffect } from 'react'
import { useSetAppState } from '../state/AppState.js'
import type { Message } from '../types/message.js'
import { getMessagesAfterCompactBoundary } from '../utils/messages.js'
import { tokenCountWithEstimation } from '../utils/tokens.js'

// Model selection also runs after resume, rewind, /compact and /clear. Those
// paths can replace the conversation without completing a model request.
export function useSyncContextTokens(messages: Message[], isLoading: boolean) {
  const setAppState = useSetAppState()
  useEffect(() => {
    if (isLoading) return
    const active = getMessagesAfterCompactBoundary(messages)
    const currentContextTokens = active.length
      ? tokenCountWithEstimation(active)
      : null
    setAppState(prev =>
      prev.currentContextTokens === currentContextTokens
        ? prev
        : { ...prev, currentContextTokens },
    )
  }, [messages, isLoading, setAppState])
}
