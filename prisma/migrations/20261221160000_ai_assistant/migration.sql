-- CreateTable
CREATE TABLE "AiAssistantConsent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiAssistantConsent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiRewriteUsage" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "dayKey" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AiRewriteUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiAssistantConsent_userId_createdAt_idx" ON "AiAssistantConsent"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AiRewriteUsage_userId_dayKey_key" ON "AiRewriteUsage"("userId", "dayKey");

-- AddForeignKey
ALTER TABLE "AiAssistantConsent" ADD CONSTRAINT "AiAssistantConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiRewriteUsage" ADD CONSTRAINT "AiRewriteUsage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
