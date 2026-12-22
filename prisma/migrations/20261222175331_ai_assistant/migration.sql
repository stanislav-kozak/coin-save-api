-- CreateEnum
CREATE TYPE "AiConversationKind" AS ENUM ('ADVISOR', 'ASSISTANT');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AiActionType" ADD VALUE 'CREATE_CATEGORY';
ALTER TYPE "AiActionType" ADD VALUE 'CREATE_WALLET';
ALTER TYPE "AiActionType" ADD VALUE 'CREATE_RECURRING';
ALTER TYPE "AiActionType" ADD VALUE 'SET_BALANCE';
ALTER TYPE "AiActionType" ADD VALUE 'ADD_INCOME';

-- DropIndex
DROP INDEX "AiConversation_spaceId_userId_updatedAt_idx";

-- AlterTable
ALTER TABLE "AiAction" ADD COLUMN     "walletId" TEXT,
ALTER COLUMN "categoryName" DROP NOT NULL,
ALTER COLUMN "reason" DROP NOT NULL;

-- AlterTable
ALTER TABLE "AiConversation" ADD COLUMN     "kind" "AiConversationKind" NOT NULL DEFAULT 'ADVISOR',
ALTER COLUMN "periodFrom" DROP NOT NULL,
ALTER COLUMN "periodTo" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "AiAction_walletId_idx" ON "AiAction"("walletId");

-- CreateIndex
CREATE INDEX "AiConversation_spaceId_userId_kind_updatedAt_idx" ON "AiConversation"("spaceId", "userId", "kind", "updatedAt");

-- AddForeignKey
ALTER TABLE "AiAction" ADD CONSTRAINT "AiAction_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "Wallet"("id") ON DELETE SET NULL ON UPDATE CASCADE;
