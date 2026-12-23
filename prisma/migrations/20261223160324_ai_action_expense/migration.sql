-- AlterTable
ALTER TABLE "AiAction" ADD COLUMN     "expenseId" TEXT;

-- CreateIndex
CREATE INDEX "AiAction_expenseId_idx" ON "AiAction"("expenseId");

-- AddForeignKey
ALTER TABLE "AiAction" ADD CONSTRAINT "AiAction_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE SET NULL ON UPDATE CASCADE;
