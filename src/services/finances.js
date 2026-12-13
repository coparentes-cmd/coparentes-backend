import { prisma } from '../lib/prisma.js';
import { createIntegrityHash } from '../utils/security.js';
import {
  CRYPTO_KEYS,
  decryptOptional,
  decryptOptionalSafe,
  encryptOptional
} from './crypto.service.js';
import { serializeExpense } from './calendar.js';
import { validateReceiptBase64 } from './receiptOcr.js';

const expenseChildrenInclude = { children: true };

/** Round monetary amounts to 2 decimal places (float debt: prefer Int grosze later). */
function roundMoney(amount) {
  return Math.round(Number(amount) * 100) / 100;
}

function forbiddenStatusTransition() {
  const error = new Error('forbidden_status_transition');
  error.code = 'forbidden_status_transition';
  return error;
}

export async function listExpensesInRange(workspaceId, fromDate, toDate) {
  const from = new Date(fromDate);
  const to = new Date(toDate);

  const rows = await prisma.expense.findMany({
    where: {
      workspaceId,
      date: { gte: from, lte: to }
    },
    include: expenseChildrenInclude,
    orderBy: { date: 'desc' }
  });

  return rows.map(serializeExpense);
}

export async function listExpenses(workspaceId) {
  const rows = await prisma.expense.findMany({
    where: { workspaceId },
    include: expenseChildrenInclude,
    orderBy: { date: 'desc' }
  });

  return rows.map(serializeExpense);
}

async function assertChildrenInWorkspace(workspaceId, childIds) {
  const uniqueIds = [...new Set(childIds)];
  if (uniqueIds.length === 0) {
    return [];
  }

  const found = await prisma.child.findMany({
    where: { workspaceId, id: { in: uniqueIds }, deletedAt: null },
    select: { id: true }
  });

  if (found.length !== uniqueIds.length) {
    const error = new Error('child_not_found');
    error.code = 'child_not_found';
    throw error;
  }

  return uniqueIds;
}

export async function createExpense({
  workspaceId,
  title,
  amount,
  currency,
  category,
  childIds = [],
  paidBy,
  splitRatio,
  date,
  receiptUrl,
  receiptContentBase64,
  receiptMimeType,
  note,
  clientExpenseId
}) {
  // Idempotent replay after client timeout: same client id → same row.
  if (clientExpenseId) {
    const existing = await prisma.expense.findFirst({
      where: { id: clientExpenseId, workspaceId },
      include: expenseChildrenInclude
    });
    if (existing) {
      return serializeExpense(existing);
    }
  }

  const payer = await prisma.user.findFirst({
    where: { id: paidBy, workspaceId }
  });
  if (!payer) {
    const error = new Error('invalid_paid_by');
    error.code = 'invalid_paid_by';
    throw error;
  }

  const resolvedChildIds = await assertChildrenInWorkspace(
    workspaceId,
    Array.isArray(childIds) ? childIds : []
  );

  if (receiptContentBase64) {
    validateReceiptBase64(receiptContentBase64);
  }

  // Always pending — never trust a client-supplied status (route also omits it).
  const status = 'pending';
  const roundedAmount = roundMoney(amount);

  const payload = {
    workspaceId,
    title,
    amount: roundedAmount,
    currency: currency ?? 'PLN',
    category,
    childIds: resolvedChildIds,
    paidById: paidBy,
    splitRatio,
    date,
    receiptUrl: receiptUrl ?? null,
    status,
    note: note ?? null,
    createdAt: new Date().toISOString()
  };

  const row = await prisma.$transaction(async (tx) => {
    if (clientExpenseId) {
      const raced = await tx.expense.findFirst({
        where: { id: clientExpenseId, workspaceId },
        include: expenseChildrenInclude
      });
      if (raced) {
        return raced;
      }
    }

    const created = await tx.expense.create({
      data: {
        ...(clientExpenseId ? { id: clientExpenseId } : {}),
        workspaceId,
        title: encryptOptional(title, CRYPTO_KEYS.KEY_FINANCE),
        amount: roundedAmount,
        currency: currency ?? 'PLN',
        category,
        // Legacy column kept until drop migration; new API uses ExpenseChild only.
        childId: null,
        paidById: paidBy,
        splitRatio,
        date: new Date(date),
        receiptUrl: receiptContentBase64 ? null : receiptUrl ?? null,
        receiptContentBase64: receiptContentBase64
          ? encryptOptional(receiptContentBase64, CRYPTO_KEYS.KEY_FINANCE)
          : null,
        receiptMimeType: receiptContentBase64
          ? (receiptMimeType ?? 'image/jpeg')
          : null,
        status,
        note: encryptOptional(note ?? null, CRYPTO_KEYS.KEY_FINANCE),
        hash: createIntegrityHash(payload)
      }
    });

    if (resolvedChildIds.length > 0) {
      await tx.expenseChild.createMany({
        data: resolvedChildIds.map((childId) => ({
          expenseId: created.id,
          childId
        }))
      });
    }

    if (receiptContentBase64) {
      await tx.expense.update({
        where: { id: created.id },
        data: {
          receiptUrl: `finances/expenses/${created.id}/receipt`
        }
      });
    }

    return tx.expense.findUniqueOrThrow({
      where: { id: created.id },
      include: expenseChildrenInclude
    });
  });

  return serializeExpense(row);
}

export async function getExpenseReceipt(workspaceId, expenseId) {
  const row = await prisma.expense.findFirst({
    where: { id: expenseId, workspaceId },
    select: {
      id: true,
      receiptContentBase64: true,
      receiptMimeType: true
    }
  });

  if (!row?.receiptContentBase64) {
    return null;
  }

  return {
    expenseId: row.id,
    contentBase64: decryptOptional(row.receiptContentBase64, CRYPTO_KEYS.KEY_FINANCE),
    mimeType: row.receiptMimeType ?? 'image/jpeg'
  };
}

/**
 * Shared settle fields — exactly what today's accepted→settled path writes.
 * Hash is NOT recomputed (historical behaviour). No settledAt column.
 * Optional `note` preserved for legacy POST …/status contract.
 */
export function settleStatusUpdateData(note) {
  const data = { status: 'settled' };
  if (note !== undefined) {
    data.note = encryptOptional(note, CRYPTO_KEYS.KEY_FINANCE);
  }
  return data;
}

/**
 * FSM gate for accepted→settled: only the payer. Throws forbidden_status_transition.
 * Used by the legacy status endpoint and by settle-batch (payer-only rule).
 */
export function assertActorMaySettleExpense(expense, actorUserId) {
  if (!expense || expense.status !== 'accepted') {
    throw forbiddenStatusTransition();
  }
  if (actorUserId !== expense.paidById) {
    throw forbiddenStatusTransition();
  }
}

/**
 * Apply settle inside an optional transaction client (defaults to prisma).
 * Same update payload as the historical status endpoint (status + optional note).
 * Re-checks status under FOR UPDATE so a parallel settle-batch cannot both "win"
 * and then bump updatedAt after the batch post-snapshot (undo would 409).
 */
export async function applySettleToExpense(expenseId, tx = prisma, { note } = {}) {
  const locked = await tx.$queryRaw`
    SELECT id, status FROM "Expense" WHERE id = ${expenseId} FOR UPDATE
  `;
  const row = locked[0];
  if (!row || row.status !== 'accepted') {
    throw forbiddenStatusTransition();
  }
  return tx.expense.update({
    where: { id: expenseId },
    data: settleStatusUpdateData(note),
    include: expenseChildrenInclude
  });
}

export async function updateExpenseStatus({
  workspaceId,
  expenseId,
  actorUserId,
  status,
  note
}) {
  const existing = await prisma.expense.findFirst({
    where: { id: expenseId, workspaceId }
  });

  if (!existing) {
    return null;
  }

  const from = existing.status;
  const to = status;
  const isPayer = actorUserId === existing.paidById;

  // disputed is terminal — no further transitions.
  if (from === 'disputed') {
    throw forbiddenStatusTransition();
  }

  // settled is terminal — no further transitions.
  if (from === 'settled') {
    throw forbiddenStatusTransition();
  }

  // pending -> accepted: only the other parent (not the payer who created it).
  if (from === 'pending' && to === 'accepted') {
    if (isPayer) {
      throw forbiddenStatusTransition();
    }
  }
  // pending -> disputed: same — only the non-payer may dispute.
  else if (from === 'pending' && to === 'disputed') {
    if (isPayer) {
      throw forbiddenStatusTransition();
    }
  }
  // accepted -> settled: only the payer confirms they received reimbursement.
  else if (from === 'accepted' && to === 'settled') {
    assertActorMaySettleExpense(existing, actorUserId);
  }
  // Everything else (pending->settled, accepted->pending, same->same, …) is forbidden.
  else {
    throw forbiddenStatusTransition();
  }

  if (to === 'settled') {
    // Must be one transaction: FOR UPDATE + update. Otherwise the lock is
    // released between statements and parallel legacy/batch settles can all 200.
    const updated = await prisma.$transaction(async (tx) =>
      applySettleToExpense(existing.id, tx, { note })
    );
    return serializeExpense(updated);
  }

  const data = { status: to };
  const incomingNote = typeof note === 'string' ? note.trim() : '';
  if (incomingNote) {
    // Never overwrite the original expense note: append the status note with a prefix.
    // Same KEY_FINANCE encrypt path as createExpense; serialize uses decryptOptionalSafe
    // which falls back to plaintext for any legacy rows written before this fix.
    const previousNote = (
      decryptOptionalSafe(existing.note, CRYPTO_KEYS.KEY_FINANCE, '') ?? ''
    ).trim();
    const prefix = to === 'disputed' ? 'Spór: ' : 'Uwagi: ';
    const merged = previousNote
      ? `${previousNote}\n\n${prefix}${incomingNote}`
      : incomingNote;
    data.note = encryptOptional(merged, CRYPTO_KEYS.KEY_FINANCE);
  }

  const updated = await prisma.expense.update({
    where: { id: existing.id },
    data,
    include: expenseChildrenInclude
  });

  return serializeExpense(updated);
}
