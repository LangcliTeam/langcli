import * as React from 'react'
import { Box, Text } from '../ink.js'
import type { EffortLevel } from '../utils/effort.js'

export type EffortSliderProps = {
  levels: readonly EffortLevel[]
  value: EffortLevel
  focused: boolean
  trackSegment?: string
}

/**
 * Discrete terminal slider for effort levels (e.g. ●━━━━━━━●━━━━━━━◉    xhigh).
 * Renders exactly the stops supported by the selected model.
 */
export function EffortSlider({
  levels,
  value,
  focused,
  trackSegment = '━━━━━━━',
}: EffortSliderProps): React.ReactNode {
  if (levels.length === 0) {
    return <Text dimColor>not supported</Text>
  }

  const activeIdx = Math.max(0, levels.indexOf(value))
  const label = levels[activeIdx] ?? value

  return (
    <Box>
      {levels.map((level, idx) => {
        const isCurrent = idx === activeIdx
        const isFilled = idx < activeIdx
        const node = isCurrent ? '◉' : '●'
        return (
          <React.Fragment key={level}>
            {idx > 0 && (
              <Text
                color={focused && isFilled ? 'claude' : undefined}
                dimColor={!focused || !isFilled}
              >
                {trackSegment}
              </Text>
            )}
            <Text
              color={isCurrent ? (focused ? 'claude' : 'remember') : undefined}
              bold={focused && isCurrent}
              dimColor={!isCurrent && (!focused || !isFilled)}
            >
              {node}
            </Text>
          </React.Fragment>
        )
      })}
      <Text> </Text>
      <Text bold={focused} color={focused ? 'claude' : undefined} dimColor={!focused}>
        {label}
      </Text>
    </Box>
  )
}
