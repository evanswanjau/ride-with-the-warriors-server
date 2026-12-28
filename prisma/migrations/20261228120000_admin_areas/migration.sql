-- What each admin may open (src/services/adminAreas.ts). Adds columns only.
ALTER TABLE "Admin" ADD COLUMN "areas" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "AdminInvite" ADD COLUMN "areas" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Accounts and waiting invites from before: an admin keeps the work with riders and money, and a
-- super admin ticks Messages or Events and pricing on purpose. Someone who only looks still sees all.
UPDATE "Admin" SET "areas" = CASE WHEN "role" = 'admin' THEN ARRAY['checkin', 'bikes', 'registrations', 'money']
    ELSE ARRAY['checkin', 'bikes', 'registrations', 'money', 'messages', 'events'] END;
UPDATE "AdminInvite" SET "areas" = CASE WHEN "role" = 'admin' THEN ARRAY['checkin', 'bikes', 'registrations', 'money']
    ELSE ARRAY['checkin', 'bikes', 'registrations', 'money', 'messages', 'events'] END;
