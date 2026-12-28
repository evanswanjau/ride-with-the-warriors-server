-- Announcement messages: who asked for no more news, and what each event has announced.
-- announcementsOn starts off, so deploying this sends nothing.
ALTER TABLE "Event"
    ADD COLUMN "announcementsOn" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "openingSentAt" TIMESTAMP(3),
    ADD COLUMN "fewPlacesSentAt" TIMESTAMP(3),
    ADD COLUMN "thanksSentAt" TIMESTAMP(3);

CREATE TABLE "ContactOptOut" (
    "id" TEXT NOT NULL,
    "contact" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "optedOutAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContactOptOut_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContactOptOut_contact_key" ON "ContactOptOut"("contact");

-- Reached only through this server (see 20261228010000_back_end_fixes).
ALTER TABLE "ContactOptOut" ENABLE ROW LEVEL SECURITY;
