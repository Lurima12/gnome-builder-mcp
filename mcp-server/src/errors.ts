// Domain/tool error with an MCP error code and optional details.
export class ToolCallError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ToolCallError';
    this.code = code;
    this.details = details;
  }
}
