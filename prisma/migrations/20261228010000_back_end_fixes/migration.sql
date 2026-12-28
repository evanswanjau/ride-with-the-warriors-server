-- Back end fixes before the 2027 launch (docs/BACK_END_FIXES_2027.md). Adds columns and tables only.

-- AlterTable
ALTER TABLE "AdminInvite" ADD COLUMN     "adminId" TEXT;

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "remindersOn" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "eventYear" INTEGER,
ADD COLUMN     "method" TEXT NOT NULL DEFAULT 'MPESA',
ADD COLUMN     "problem" TEXT,
ADD COLUMN     "problemAt" TIMESTAMP(3),
ADD COLUMN     "problemNote" TEXT,
ADD COLUMN     "problemResolution" TEXT,
ADD COLUMN     "problemResolvedAt" TIMESTAMP(3),
ADD COLUMN     "problemResolvedBy" TEXT,
ADD COLUMN     "askedKes" INTEGER,
ADD COLUMN     "refundedKes" INTEGER,
ADD COLUMN     "recordedBy" TEXT;

-- AlterTable
ALTER TABLE "RaffleTicket" ADD COLUMN     "priceKes" INTEGER,
ADD COLUMN     "voidedAt" TIMESTAMP(3),
ADD COLUMN     "voidedBy" TEXT;

-- AlterTable
ALTER TABLE "Registration" ADD COLUMN     "cancelledProfileId" TEXT;

-- CreateTable
CREATE TABLE "UnmatchedCallback" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "success" BOOLEAN NOT NULL,
    "receipt" TEXT,
    "amountKes" INTEGER,
    "phone" TEXT,
    "payload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,
    "note" TEXT,

    CONSTRAINT "UnmatchedCallback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Enquiry" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "subject" TEXT,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "doneAt" TIMESTAMP(3),
    "doneBy" TEXT,

    CONSTRAINT "Enquiry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UnmatchedCallback_reference_key" ON "UnmatchedCallback"("reference");

-- CreateIndex
CREATE INDEX "UnmatchedCallback_resolvedAt_createdAt_idx" ON "UnmatchedCallback"("resolvedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Enquiry_doneAt_createdAt_idx" ON "Enquiry"("doneAt", "createdAt");

-- CreateIndex
CREATE INDEX "Payment_eventYear_createdAt_idx" ON "Payment"("eventYear", "createdAt");

-- CreateIndex
CREATE INDEX "Payment_problem_problemResolvedAt_idx" ON "Payment"("problem", "problemResolvedAt");


-- A payment keeps its event year even when its item is deleted later.
CREATE OR REPLACE FUNCTION public.rwtw_payment_year()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    IF NEW."eventYear" IS NULL THEN
        NEW."eventYear" := COALESCE(
            (SELECT g."eventYear" FROM "RegistrationGroup" g WHERE g."id" = NEW."registrationGroupId"),
            (SELECT b."eventYear" FROM "BikeHire" b WHERE b."id" = NEW."bikeHireId"),
            (SELECT d."eventYear" FROM "Donation" d WHERE d."id" = NEW."donationId"),
            (SELECT MIN(t."eventYear") FROM "RaffleTicket" t WHERE t."id" = ANY (NEW."raffleTicketIds")));
    END IF;
    RETURN NEW;
END $function$;

-- Triggers run in name order: after the one that fills registrationGroupId.
CREATE TRIGGER "rwtw_payment_year" BEFORE INSERT OR UPDATE ON "Payment"
    FOR EACH ROW EXECUTE FUNCTION rwtw_payment_year();

UPDATE "Payment" SET "eventYear" = NULL WHERE "eventYear" IS NULL;

-- Tickets keep the price they were sold at.
UPDATE "RaffleTicket" t SET "priceKes" = e."rafflePrice" FROM "Event" e WHERE e."year" = t."eventYear" AND t."priceKes" IS NULL;

-- Riders already cancelled let go of their saved rider, so they can enter that year again.
UPDATE "Registration" SET "cancelledProfileId" = "riderProfileId", "riderProfileId" = NULL
    WHERE "status" = 'CANCELLED' AND "riderProfileId" IS NOT NULL;

-- The database is reached only through this server. With row level security on and no policies,
-- the public keys of a Supabase project read nothing; the tables' owner, which the server
-- connects as, is not affected.
DO $$
DECLARE t RECORD;
BEGIN
    FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind = 'r' AND pg_get_userbyid(c.relowner) = current_user LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
    END LOOP;
END $$;
