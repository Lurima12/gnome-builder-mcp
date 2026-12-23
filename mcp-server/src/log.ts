// stderr-only logger: stdout is reserved for the MCP stdio protocol.
export function log(message: string): void {
  process.stderr.write(`[gnome-builder-mcp] ${message}\n`);
}
