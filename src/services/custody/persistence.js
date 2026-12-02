import { prisma } from '../../lib/prisma.js';

/**
 * Latest ACTIVE schedule only (ignores a pendingApproval proposal).
 * Use for operations that must act on the schedule currently in force
 * (e.g. applying an accepted swap to the calendar).
 */
export async function getActiveSchedule(workspaceId) {
  return prisma.custodySchedule.findFirst({
    where: { workspaceId, status: 'active' },
    orderBy: { createdAt: 'desc' }
  });
}

/**
 * Snapshot / approval UI: a pending proposal wins over the active schedule.
 * Behaviour unchanged — do NOT use for swap application (see getActiveSchedule).
 */
export async function getActiveOrPendingSchedule(workspaceId) {
  const pending = await prisma.custodySchedule.findFirst({
    where: { workspaceId, status: 'pendingApproval' },
    orderBy: { createdAt: 'desc' }
  });
  if (pending) {
    return pending;
  }

  return getActiveSchedule(workspaceId);
}
