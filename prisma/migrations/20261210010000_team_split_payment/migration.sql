-- Team split payment: each rider pays their own share. Additive only; existing entries are
-- CAPTAIN (the captain pays for everyone), as before.
ALTER TABLE "RegistrationGroup" ADD COLUMN "payMode" TEXT NOT NULL DEFAULT 'CAPTAIN';
ALTER TABLE "RegistrationGroup" ADD COLUMN "splitStartedAt" TIMESTAMP(3);

ALTER TABLE "Registration" ADD COLUMN "payLinkHash" TEXT;
ALTER TABLE "Registration" ADD COLUMN "payLinkSentAt" TIMESTAMP(3);
ALTER TABLE "Registration" ADD COLUMN "placeHeldUntil" TIMESTAMP(3);
CREATE UNIQUE INDEX "Registration_payLinkHash_key" ON "Registration"("payLinkHash");
CREATE INDEX "Registration_eventYear_placeHeldUntil_idx" ON "Registration"("eventYear", "placeHeldUntil");

ALTER TABLE "Payment" ADD COLUMN "riderShare" BOOLEAN NOT NULL DEFAULT false;
