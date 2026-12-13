-- Soft-delete for children: keep Child row so ExpenseChild / Expense / Document history survives.
ALTER TABLE "Child" ADD COLUMN "deletedAt" TIMESTAMP(3);
