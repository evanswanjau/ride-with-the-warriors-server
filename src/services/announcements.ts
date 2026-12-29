/**
 * When the 2027 announcements go out. "Registration is open" and "few places left" (or "one week
 * left") go by themselves, once each, when an admin has switched announcements on for the event;
 * "thank you" goes when an admin asks for it.
 *
 * Nobody gets one twice: every message has a key made from the year, the announcement and the
 * contact, and the outbox takes each key once. When all of them are queued, the event is marked
 * (openingSentAt and so on), and a marked announcement is never queued again. A run that stops half
 * way sets no mark, so the next one queues the rest.
 */
import { createHash } from 'crypto';
import { prisma } from '../storage/prisma.js';
import { createShortLink } from '../utils/shortLinkService.js';
import { websiteUrl } from '../utils/siteUrl.js';
import { confirmedRiders, everyone, type Contact } from './announcementPeople.js';
import { announcementEmail, announcementSms, type AnnouncementFacts, type AnnouncementKind } from './announcementTexts.js';
import { EMAIL_FROM, mailEvent } from './emailLayout.js';
import { currentEvent, registrationOpen, type EventRow } from './events.js';
import { optOutLinks, type OptOutLink } from './optOut.js';
import { enqueueMany, newsHours, queuedKeys, serializeMail, type KeyedInput } from './outbox.js';
import { paidRiders, ridersLeft } from './riderCap.js';

/** The approved text is about this year: nothing goes out for any other. */
export const ANNOUNCEMENT_YEAR = 2027;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Time to close registration again when it was opened by mistake. */
const WAIT_AFTER_OPENING = 15 * MINUTE;
const OPENING_WITHIN = 3 * DAY;
/** An announcement without an end of its own is not sent later than this. */
const KEEP_TRYING = 3 * DAY;
/** Messages written and queued at a time: few enough that payments are not held up while they are written. */
const CHUNK = 100;

/** "Few places left" and "one week left" are one announcement: whoever got the first never gets the second. */
const SLOTS = {
    opening: { slot: 'opening', mark: 'openingSentAt' },
    fewPlaces: { slot: 'few', mark: 'fewPlacesSentAt' },
    lastWeek: { slot: 'few', mark: 'fewPlacesSentAt' },
    thanks: { slot: 'thanks', mark: 'thanksSentAt' },
} as const satisfies Record<AnnouncementKind, { slot: string; mark: keyof EventRow }>;

/** Which announcement must go out now, if any. `paid`: the riders who have a place. */
export function dueAnnouncement(event: EventRow, paid: number, now: Date): 'opening' | 'fewPlaces' | 'lastWeek' | null {
    if (!event.announcementsOn || event.year !== ANNOUNCEMENT_YEAR || !newsHours(now)) return null;
    // The event's own dates only: REGISTRATION_OPEN forces it open on local and test runs.
    if (!registrationOpen(event, now, {}) || !event.registrationOpensAt) return null;
    const openFor = now.getTime() - event.registrationOpensAt.getTime();
    if (openFor < WAIT_AFTER_OPENING) return null;
    if (!event.openingSentAt && openFor <= OPENING_WITHIN) return 'opening';

    const { riderCap, registrationClosesAt: closesAt } = event;
    if (event.fewPlacesSentAt || (riderCap !== null && paid >= riderCap)) return null;
    // 80% of the places: 1,600 of 2,000.
    if (riderCap !== null && paid >= Math.ceil(riderCap * 4 / 5)) return 'fewPlaces';
    return closesAt && closesAt.getTime() - now.getTime() <= 7 * DAY ? 'lastWeek' : null;
}

/** Every minute (services/jobs.ts): queues the announcement that is due, at most one a run. */
export async function runAnnouncements(now: Date = new Date()): Promise<void> {
    const event = await currentEvent(now);
    if (!event.announcementsOn) return;
    const kind = dueAnnouncement(event, await paidRiders(prisma, event.year), now);
    if (!kind) return;
    const { emails, sms } = await sendAnnouncement(kind, event, now);
    console.log(`[Announcements] ${kind}: ${emails} emails, ${sms} SMS`);
}

/**
 * Queues an announcement for everyone who should get it, then marks the event. Does not look at
 * the switch or the time: dueAnnouncement does that, and an admin decides about "thanks".
 * One that is marked already is not queued again.
 *
 * Returns how many people it went to in all: queued now, and before by a run that stopped.
 * (0 for one that went out so long ago that the outbox has forgotten it.)
 */
export async function sendAnnouncement(kind: AnnouncementKind, { year }: Pick<EventRow, 'year'>, now: Date = new Date()): Promise<{ emails: number; sms: number }> {
    if (year !== ANNOUNCEMENT_YEAR) throw new Error(`The announcements are written for ${ANNOUNCEMENT_YEAR}, not ${year}`);
    const { slot, mark } = SLOTS[kind];
    const prefix = `announce:${year}:${slot}`;
    // Read again: another run may have finished it since.
    const event = await prisma.event.findUniqueOrThrow({ where: { year } });
    if (!event[mark]) {
        await queueForEveryone(kind, event, prefix, now);
        // Last: only when every message is safely queued. The first of two runs sets it.
        await prisma.event.updateMany({ where: { year, [mark]: null }, data: { [mark]: now } });
    }
    const queued = (channel: string) => prisma.notification.count({ where: { dedupeKey: { startsWith: `${prefix}:${channel}:` } } });
    return { emails: await queued('email'), sms: await queued('sms') };
}

function recipients(kind: AnnouncementKind, year: number): Promise<Contact[]> {
    if (kind === 'thanks') return confirmedRiders(year);
    return everyone(kind === 'opening' ? {} : { withoutConfirmed: year });
}

async function queueForEveryone(kind: AnnouncementKind, event: EventRow, prefix: string, now: Date): Promise<void> {
    const { year, riderCap, registrationClosesAt: closesAt } = event;
    const aboutPlaces = kind === 'fewPlaces' || kind === 'lastWeek';
    const placesLeft = await ridersLeft(event);
    if ((aboutPlaces && placesLeft === 0) || (kind === 'fewPlaces' && placesLeft === null)) throw new Error(`${kind} is not sent: there is no rider limit, or no places are left`);

    const keyed = (await recipients(kind, year)).map(contact => ({ ...contact, dedupeKey: keyOf(prefix, contact) }));
    const before = await queuedKeys(keyed.map(c => c.dedupeKey));
    const people = keyed.filter(c => !before.has(c.dedupeKey));
    if (!people.length) return;

    const links = await optOutLinks(people.map(({ to, channel }) => ({ contact: to, channel })));
    const missing = people.filter(p => !links.has(p.to)).length;
    if (missing) throw new Error(`${kind} is not sent: ${missing} contacts have no unsubscribe link`);

    const facts: AnnouncementFacts = { event: await mailEvent(year), closesAt, riderCap, placesLeft };
    const page = kind === 'thanks' ? websiteUrl() : `${websiteUrl()}/register`;
    const smsLink = people.some(p => p.channel === 'SMS') ? await createShortLink(page) : '';
    const expiresAt = (aboutPlaces && closesAt) || new Date(now.getTime() + KEEP_TRYING);

    for (let i = 0; i < people.length; i += CHUNK) {
        await enqueueMany(people.slice(i, i + CHUNK).map(person => ({
            ...message(kind, person, facts, links.get(person.to)!, smsLink), recipient: person.to, dedupeKey: person.dedupeKey, expiresAt,
        })));
    }
}

const keyOf = (prefix: string, { channel, to }: Contact) => `${prefix}:${channel.toLowerCase()}:${createHash('sha256').update(to).digest('hex').slice(0, 32)}`;

/** One person's message, as the outbox sends it. */
function message(kind: AnnouncementKind, { channel, to, firstName }: Contact, facts: AnnouncementFacts, stop: OptOutLink, smsLink: string): Pick<KeyedInput, 'channel' | 'template' | 'payload'> {
    if (channel === 'SMS') return { channel, template: 'sms:announcement', payload: { message: announcementSms(kind, firstName, facts, smsLink, stop.page) } };
    // The mail app's own unsubscribe button uses the headers.
    const headers = { 'List-Unsubscribe': `<${stop.oneClick}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
    return { channel, template: 'email:announcement', payload: serializeMail({ from: EMAIL_FROM, to, ...announcementEmail(kind, firstName, facts, stop.page), headers }) };
}
