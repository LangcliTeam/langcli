import { beforeEach, describe, expect, test } from 'bun:test'
import { clearBundledSkills, getBundledSkills } from '../../bundledSkills.js'
import { registerUpdateConfigSkill } from '../updateConfig.js'

async function getUpdateConfigPrompt(args = ''): Promise<string> {
  registerUpdateConfigSkill()
  const command = getBundledSkills().find(c => c.name === 'update-config')
  if (!command || command.type !== 'prompt') {
    throw new Error('update-config skill not registered')
  }
  const blocks = await command.getPromptForCommand(
    args,
    {} as unknown as Parameters<typeof command.getPromptForCommand>[1],
  )
  const text = blocks.find(b => b.type === 'text')
  if (!text || text.type !== 'text') {
    throw new Error('update-config produced no text prompt')
  }
  return text.text
}

// Guards the regression where toJSONSchema() threw
// "Undefined cannot be represented in JSON Schema" on SettingsSchema's
// z.undefined() union member, making /update-config fail to load.
describe('update-config bundled skill', () => {
  beforeEach(() => {
    clearBundledSkills()
  })

  test('generates the prompt with the full settings schema', async () => {
    const prompt = await getUpdateConfigPrompt()
    expect(prompt).toContain('# Update Config Skill')
    expect(prompt).toContain('## Full Settings JSON Schema')
    expect(prompt).toContain('"enabledPlugins"')
  })

  test('references the langcli user settings path', async () => {
    const prompt = await getUpdateConfigPrompt()
    expect(prompt).toContain('~/.langcli/settings.json')
  })

  test('hooks-only mode returns the hooks docs without the full schema', async () => {
    const prompt = await getUpdateConfigPrompt(
      '[hooks-only] add a prettier hook',
    )
    expect(prompt).toContain('## Hooks Configuration')
    expect(prompt).toContain('## Task')
    expect(prompt).not.toContain('## Full Settings JSON Schema')
  })
})
