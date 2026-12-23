import { BridgeCallError } from '../bridge/client.js';
import { ToolCallError } from '../errors.js';

export interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface ToolErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

export function ok(value: unknown): ToolTextResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

export function errorResult(payload: ToolErrorPayload): ToolTextResult {
  const body: ToolErrorPayload = { code: payload.code, message: payload.message };
  if (payload.details !== undefined) body.details = payload.details;
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
  };
}

export function toolError(code: string, message: string, details?: unknown): ToolTextResult {
  return errorResult({ code, message, details });
}

export function mapToolError(error: unknown): ToolTextResult {
  if (error instanceof BridgeCallError) {
    return errorResult({ code: error.code, message: error.message, details: error.details });
  }
  if (error instanceof ToolCallError) {
    return errorResult({ code: error.code, message: error.message, details: error.details });
  }
  const message = error instanceof Error ? error.message : String(error);
  return errorResult({ code: 'internal', message });
}
