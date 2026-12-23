import { randomUUID } from 'node:crypto';
import { ToolCallError } from './errors.js';

export interface PendingApproval {
  approval_id: string;
  tool: string;
  params: Record<string, unknown>;
  preview: unknown;
  binding: unknown;
  expires_at_ms: number;
  expires_at: string;
}

export interface ApprovalSummary {
  approval_id: string;
  tool: string;
  expires_at: string;
  preview: unknown;
}

export interface ApprovalProposalInput {
  tool: string;
  params: Record<string, unknown>;
  preview: unknown;
  binding: unknown;
}

// In-memory, single-use, TTL-bound approval store owned by one MCP server process.
export class ApprovalEngine {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now
  ) {}

  propose(input: ApprovalProposalInput): PendingApproval {
    this.prune();
    const id = randomUUID();
    const expiresMs = this.now() + this.ttlMs;
    const record: PendingApproval = {
      approval_id: id,
      tool: input.tool,
      params: input.params,
      preview: input.preview,
      binding: input.binding,
      expires_at_ms: expiresMs,
      expires_at: new Date(expiresMs).toISOString(),
    };
    this.pending.set(id, record);
    return record;
  }

  take(id: string): PendingApproval {
    const record = this.pending.get(id);
    if (!record) {
      throw new ToolCallError('not_found', `No pending approval with id ${id}.`, { approval_id: id });
    }
    this.pending.delete(id);
    if (record.expires_at_ms <= this.now()) {
      throw new ToolCallError('approval_expired', `Approval ${id} expired at ${record.expires_at}.`, {
        approval_id: id,
        expires_at: record.expires_at,
      });
    }
    return record;
  }

  discard(id: string): PendingApproval {
    const record = this.pending.get(id);
    if (!record) {
      throw new ToolCallError('not_found', `No pending approval with id ${id}.`, { approval_id: id });
    }
    this.pending.delete(id);
    if (record.expires_at_ms <= this.now()) {
      throw new ToolCallError('approval_expired', `Approval ${id} expired at ${record.expires_at}.`, {
        approval_id: id,
        expires_at: record.expires_at,
      });
    }
    return record;
  }

  list(): ApprovalSummary[] {
    this.prune();
    return [...this.pending.values()]
      .sort((a, b) => a.expires_at_ms - b.expires_at_ms)
      .map((r) => ({
        approval_id: r.approval_id,
        tool: r.tool,
        expires_at: r.expires_at,
        preview: r.preview,
      }));
  }

  pendingCount(): number {
    this.prune();
    return this.pending.size;
  }

  clear(): void {
    this.pending.clear();
  }

  private prune(): void {
    const now = this.now();
    for (const [id, record] of this.pending) {
      if (record.expires_at_ms <= now) this.pending.delete(id);
    }
  }
}
