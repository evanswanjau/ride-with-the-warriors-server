-- What riders send with "I paid, but got no confirmation" (src/services/paymentReports). Adds one table only.
-- CreateEnum
CREATE TYPE "PaymentReportStatus" AS ENUM ('OPEN', 'APPROVED', 'REJECTED', 'CLOSED');

-- CreateTable
CREATE TABLE "PaymentReport" (
    "id" TEXT NOT NULL,
    "itemKey" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "registrationGroupId" TEXT,
    "registrationId" TEXT,
    "riderShare" BOOLEAN NOT NULL DEFAULT false,
    "raffleTicketIds" TEXT[],
    "donationId" TEXT,
    "bikeHireId" TEXT,
    "eventYear" INTEGER NOT NULL,
    "accountId" TEXT,
    "mpesaCode" TEXT NOT NULL,
    "amountKes" INTEGER NOT NULL,
    "phone" TEXT NOT NULL,
    "note" TEXT,
    "status" "PaymentReportStatus" NOT NULL DEFAULT 'OPEN',
    "reason" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "paymentId" TEXT,
    "claimedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentReport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PaymentReport_status_createdAt_idx" ON "PaymentReport"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentReport_itemKey_createdAt_idx" ON "PaymentReport"("itemKey", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentReport_registrationGroupId_idx" ON "PaymentReport"("registrationGroupId");


-- One open report per item, whatever the server does.
CREATE UNIQUE INDEX "PaymentReport_one_open_per_item" ON "PaymentReport"("itemKey") WHERE "status" = 'OPEN';

-- As on every other table: only the server, which owns it, may read it.
ALTER TABLE "PaymentReport" ENABLE ROW LEVEL SECURITY;
