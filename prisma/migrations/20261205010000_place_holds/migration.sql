-- Phase 7: riders hold their places while their M-Pesa prompt is out, so a burst of payments
-- cannot take more places than the rider cap. Additive only.
ALTER TABLE "RegistrationGroup" ADD COLUMN "placeHeldUntil" TIMESTAMP(3);

CREATE INDEX "RegistrationGroup_eventYear_placeHeldUntil_idx" ON "RegistrationGroup"("eventYear", "placeHeldUntil");
