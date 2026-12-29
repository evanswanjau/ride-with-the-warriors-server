-- Military entries are free only once an admin approves them. Additive only: existing entries
-- keep NULL (no review), so 2026 military entries stay exactly as they are.
ALTER TABLE "RegistrationGroup" ADD COLUMN "militaryReview" TEXT;
ALTER TABLE "RegistrationGroup" ADD COLUMN "militaryReviewedAt" TIMESTAMP(3);
ALTER TABLE "RegistrationGroup" ADD COLUMN "militaryReviewedBy" TEXT;
ALTER TABLE "RegistrationGroup" ADD COLUMN "militaryReviewNote" TEXT;

CREATE INDEX "RegistrationGroup_eventYear_militaryReview_idx" ON "RegistrationGroup"("eventYear", "militaryReview");
