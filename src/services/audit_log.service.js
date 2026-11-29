import { prisma } from '../lib/prisma.js';

/**
 * Append-only audit row. Never throws to callers — settle/undo must not fail on audit write.
 * Prefer awaiting inside the same transaction when `tx` is provided.
 */
export async function writeAuditLog(
  { workspaceId = null, actorUserId = null, action, entityType, entityId = null, meta = null },
  tx = prisma
) {
  try {
    await tx.auditLog.create({
      data: {
        workspaceId,
        actorUserId,
        action,
        entityType,
        entityId,
        meta: meta ?? undefined
      }
    });
  } catch (error) {
    console.error('audit_log_write_failed', action, error?.message || error);
  }
}
