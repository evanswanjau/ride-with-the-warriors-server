-- What a military entry looked like when an admin approved it (type, circuit, riders and their
-- military details), so a later change sends it back for approval. Additive only.
ALTER TABLE "RegistrationGroup" ADD COLUMN "militaryApprovedFor" TEXT;
