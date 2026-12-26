import type { Command } from '../../commands.js'

const provider = {
  type: 'local-jsx',
  name: 'provider',
  description: 'Switch between configured providers (joyship / langrouter / custom)',
  load: () => import('./provider.js'),
} satisfies Command

export default provider
