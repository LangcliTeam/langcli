export function isKnownNoAuthBuiltinMcpServer(
  serverName: string,
  configType: string | undefined,
): boolean {
  return configType === 'http' && serverName === 'mcp-chrome'
}
