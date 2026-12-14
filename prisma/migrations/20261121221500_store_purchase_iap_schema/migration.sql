-- CreateEnum
CREATE TYPE "StorePurchasePlatform" AS ENUM ('apple', 'google');

-- CreateEnum
CREATE TYPE "StorePurchaseStatus" AS ENUM ('pending', 'active', 'expired', 'refunded', 'revoked');

-- CreateTable
CREATE TABLE "StorePurchase" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "platform" "StorePurchasePlatform" NOT NULL,
    "productId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "originalTransactionId" TEXT,
    "status" "StorePurchaseStatus" NOT NULL DEFAULT 'pending',
    "purchasedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "rawPayload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StorePurchase_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StorePurchase_transactionId_key" ON "StorePurchase"("transactionId");

-- CreateIndex
CREATE INDEX "StorePurchase_userId_idx" ON "StorePurchase"("userId");

-- CreateIndex
CREATE INDEX "StorePurchase_originalTransactionId_idx" ON "StorePurchase"("originalTransactionId");

-- CreateIndex
CREATE INDEX "StorePurchase_status_idx" ON "StorePurchase"("status");

-- AddForeignKey
ALTER TABLE "StorePurchase" ADD CONSTRAINT "StorePurchase_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
