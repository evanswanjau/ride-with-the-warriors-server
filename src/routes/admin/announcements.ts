/**
 * Admin: the 2027 announcements (services/announcements.ts).
 *
 *   GET    /api/v1/admin/announcements                       the switch, when each went, and how many would get it now
 *   GET    /api/v1/admin/announcements/:kind/preview         opening | fewPlaces | lastWeek | thanks, as Jane would get it
 *   POST   /api/v1/admin/announcements/thanks/send           "thank you" to the confirmed riders, after the ride day
 *
 * All three need the Messages area (middleware/adminAccess.ts). ?year= must be 2027 (the words say
 * so); without it, the current event's year. The switch is part of the event (routes/admin/events.ts).
 */
import { Router, type Request, type Response } from 'express';
import { prisma } from '../../storage/prisma.js';
import { requireAdmin } from '../../middleware/auth.js';
import { ANNOUNCEMENT_YEAR, fewPlacesFrom, sendAnnouncement } from '../../services/announcements.js';
import { confirmedRiders, everyone, type Contact } from '../../services/announcementPeople.js';
import { announcementEmail, announcementSms, type AnnouncementKind } from '../../services/announcementTexts.js';
import { mailEvent } from '../../services/emailLayout.js';
import { currentEvent, rideDayOver, type EventRow } from '../../services/events.js';
import { ridersLeft } from '../../services/riderCap.js';
import { websiteUrl } from '../../utils/siteUrl.js';

export const adminAnnouncementsRouter = Router();

const KINDS: readonly string[] = ['opening', 'fewPlaces', 'lastWeek', 'thanks'] satisfies AnnouncementKind[];

const refuse = (res: Response, status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });

/** The event asked for, when it has announcements. Otherwise answers 404 and returns null. */
async function announcementEvent(req: Request, res: Response): Promise<EventRow | null> {
    const asked = req.query.year ?? (await currentEvent()).year;
    const event = Number(asked) === ANNOUNCEMENT_YEAR ? await prisma.event.findUnique({ where: { year: ANNOUNCEMENT_YEAR } }) : null;
    if (!event) refuse(res, 404, 'NOT_FOUND', `There are no announcements for ${asked}.`);
    return event;
}

const counts = (people: Contact[]) => ({
    emails: people.filter(p => p.channel === 'EMAIL').length,
    sms: people.filter(p => p.channel === 'SMS').length,
});

adminAnnouncementsRouter.get('/', requireAdmin, async (req, res, next) => {
    try {
        const event = await announcementEvent(req, res);
        if (!event) return;
        // One after another: these are big reads, and payments need the database too.
        const opening = counts(await everyone());
        const fewPlaces = counts(await everyone({ withoutConfirmed: event.year }));
        const thanks = counts(await confirmedRiders(event.year));
        res.json({
            on: event.announcementsOn,
            items: [
                { kind: 'opening', sentAt: event.openingSentAt, ...opening },
                { kind: 'fewPlaces', sentAt: event.fewPlacesSentAt, ...fewPlaces },
                { kind: 'thanks', sentAt: event.thanksSentAt, ...thanks },
            ],
        });
    } catch (err) {
        next(err);
    }
});

/** The places the preview names: the real ones once "few places left" is due, before that the number it goes out at. */
async function previewPlaces(kind: AnnouncementKind, event: EventRow): Promise<number | null> {
    const left = await ridersLeft(event);
    if (kind !== 'fewPlaces' || left === null || event.riderCap === null) return left;
    const atStart = event.riderCap - fewPlacesFrom(event.riderCap);
    return left > 0 && left <= atStart ? left : atStart;
}

// Writes nothing: the links are made up, so no unsubscribe row or short link is needed.
adminAnnouncementsRouter.get('/:kind/preview', requireAdmin, async (req, res, next) => {
    try {
        if (!KINDS.includes(req.params.kind)) return refuse(res, 404, 'NOT_FOUND', 'There is no such announcement.');
        const kind = req.params.kind as AnnouncementKind;
        const event = await announcementEvent(req, res);
        if (!event) return;
        const facts = { event: await mailEvent(event.year), closesAt: event.registrationClosesAt, riderCap: event.riderCap, placesLeft: await previewPlaces(kind, event) };
        const stop = `${websiteUrl()}/unsubscribe/example`;
        const { subject, html } = announcementEmail(kind, 'Jane', facts, stop);
        res.json({ subject, html, sms: announcementSms(kind, 'Jane', facts, `${websiteUrl()}/s/example1`, stop) });
    } catch (err) {
        next(err);
    }
});

// The only one an admin sends: the others go by themselves.
adminAnnouncementsRouter.post('/thanks/send', requireAdmin, async (req, res, next) => {
    try {
        const event = await announcementEvent(req, res);
        if (!event) return;
        if (!rideDayOver(event.date)) return refuse(res, 409, 'RIDE_NOT_OVER', 'Send "thank you" after the ride day.');
        if (event.thanksSentAt) return refuse(res, 409, 'ALREADY_SENT', '"Thank you" has already been sent.');
        res.json(await sendAnnouncement('thanks', event));
    } catch (err) {
        next(err);
    }
});
