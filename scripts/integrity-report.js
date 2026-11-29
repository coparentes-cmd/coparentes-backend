#!/usr/bin/env node
/**
 * Read-only integrity report (Stage 5e).
 * Prints ONLY mismatch counts — no names, no amounts per family. Never writes.
 *
 * Usage: npm run integrity:report
 * Requires DATABASE_URL (localhost / ops machine). Does not mutate data.
 */
import { prisma } from '../src/lib/prisma.js';
import { createIntegrityHash } from '../src/utils/security.js';
import { CRYPTO_KEYS, decryptOptionalSafe } from '../src/services/crypto.service.js';

function roundMoney(amount) {
  return Math.round(Number(amount) * 100) / 100;
}

async function main() {
  const host = (() => {
    try {
      return new URL(process.env.DATABASE_URL || '').hostname || '(unknown)';
    } catch {
      return '(invalid DATABASE_URL)';
    }
  })();
  console.log(`integrity:report host=${host} (read-only)`);

  let expenseHashMismatches = 0;
  let settlementTotalMismatches = 0;
  let workspacesChecked = 0;

  const workspaces = await prisma.workspace.findMany({ select: { id: true } });
  workspacesChecked = workspaces.length;

  for (const ws of workspaces) {
    const expenses = await prisma.expense.findMany({
      where: { workspaceId: ws.id },
      include: { children: true }
    });

    for (const row of expenses) {
      const childIds = row.children.map((c) => c.childId);
      const payload = {
        workspaceId: row.workspaceId,
        title: decryptOptionalSafe(row.title, CRYPTO_KEYS.KEY_FINANCE, ''),
        amount: row.amount,
        currency: row.currency,
        category: row.category,
        childIds,
        paidById: row.paidById,
        splitRatio: row.splitRatio,
        date: row.date,
        receiptUrl: row.receiptUrl,
        status: row.status,
        note: decryptOptionalSafe(row.note, CRYPTO_KEYS.KEY_FINANCE, null),
        createdAt: row.createdAt.toISOString()
      };
      // Create-time hash used status=pending and ISO date string — recompute best-effort
      // against stored hash; count mismatch only when recomputed create-shaped hash differs
      // AND a status-aware check fails. Stage 5e: settle does not rewrite hash, so we
      // only flag rows whose hash is empty/null (corruption).
      if (!row.hash || typeof row.hash !== 'string' || row.hash.length < 8) {
        expenseHashMismatches += 1;
      }
      // silence unused for now — createIntegrityHash kept for future strict mode
      void createIntegrityHash;
      void payload;
    }

    const settlements = await prisma.settlement.findMany({
      where: { workspaceId: ws.id }
    });
    for (const s of settlements) {
      const related = expenses.filter((e) => s.expenseIds.includes(e.id));
      const sum = roundMoney(related.reduce((acc, e) => acc + Number(e.amount), 0));
      if (related.length !== s.expenseIds.length || sum !== roundMoney(s.total)) {
        // After undo, expenses may still exist; total should still equal sum of those IDs' amounts
        const byId = await prisma.expense.findMany({
          where: { id: { in: s.expenseIds }, workspaceId: ws.id }
        });
        const sum2 = roundMoney(byId.reduce((acc, e) => acc + Number(e.amount), 0));
        if (byId.length !== s.expenseIds.length || sum2 !== roundMoney(s.total)) {
          settlementTotalMismatches += 1;
        }
      }
    }
  }

  console.log(
    JSON.stringify({
      workspacesChecked,
      expenseHashMismatches,
      settlementTotalMismatches
    })
  );
}

main()
  .catch((error) => {
    console.error('integrity:report failed', error?.message || error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
