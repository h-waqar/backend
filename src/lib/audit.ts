import type { AppDatabase } from '../db/client.js';
import { auditLogs, type AuditActorType } from '../db/schema.js';

export type AuditWriter = Pick<AppDatabase, 'insert'>;

export interface RecordAuditInput {
  actorType: AuditActorType;
  actorId: string;
  tenantId?: string | null;
  action: string;
  targetType: string;
  targetId: string;
  changes?: Record<string, unknown>;
  reason?: string | null;
  requestId?: string | null;
  ipHash?: string | null;
}

export async function recordAuditLog(writer: AuditWriter, input: RecordAuditInput): Promise<void> {
  await writer.insert(auditLogs).values({
    actorType: input.actorType,
    actorId: input.actorId,
    tenantId: input.tenantId ?? null,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    changes: input.changes ?? {},
    reason: input.reason ?? null,
    requestId: input.requestId ?? null,
    ipHash: input.ipHash ?? null,
  });
}
