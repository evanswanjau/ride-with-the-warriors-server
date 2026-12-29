/**
 * When the 2027 announcements go out. "Registration is open" and "few places left" (or "one week
 * left") go by themselves, once each, when an admin has switched announcements on for the event;
 * "thank you" goes when an admin asks for it.
 *
 * Nobody gets one twice: every message has a key made from the year, the announcement and the
 * contact, and the outbox takes each key once. When all of them are queued, the event is marked
 * (openingSentAt and so on), and a marked announcement is never queued again. A run that stops half
 * way sets no mark, so the next one queues the rest.
 *
 * Each of the automatic ones waits until the event has been left alone for 15 minutes, so a limit or
 * date typed wrong can be corrected before anything goes out. (Only admins and the marks change the event.)
 *
 * What is queued can still be stopped: see services/announcementHold.ts. While messages are switched
 * off on this server nothing is queued at all, because the outbox would throw it away.
 */
import { createHash } from 'crypto';
import { prisma } from '../storage/prisma.js';
import { createShortLink } from '../utils/shortLinkService.js';
import { messagingDisabled, messagingLock } from '../utils/messaging.js';
import { websiteUrl } from '../utils/siteUrl.js';
import { ANNOUNCEMENT_YEAR, newsHours, slotPrefix } from './announcementHold.js';
import { confirmedRiders, everyone, type Contact } from './announcementPeople.js';
import { announcementEmail, announcementSms, type AnnouncementFacts, type AnnouncementKind } from './announcementTexts.js';
import { EMAIL_FROM, mailEvent } from './emailLayout.js';
import { currentEvent, registrationOpen, type EventRow } from './events.js';
import { optOutLinks, type OptOutLink } from './optOut.js';
import { enqueueMany, queuedKeys, serializeMail, type KeyedInput } from './outbox.js';
import { paidRiders, ridersLeft } from './riderCap.js';
import { alertAnnouncementStuck } from './smsAlerts.js';

export { ANNOUNCEMENT_YEAR };

/** Answered as 409 MESSAGING_OFF. */
export class MessagingOffError extends Error {
    status = 409;
    code = 'MESSAGING_OFF';
    constructor() {
        super('Messages are switched off on this server, so nothing was sent.');
    }
}

const messagesOff = () => messagingDisabled('email') || messagingDisabled('sms');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Time to correct a mistake: after registration opened, and after any change of the event. */
const WAIT = 15 * MINUTE;
/** The opening message does not go later than this after registration opened. */
export const OPENING_WITHIN = 3 * DAY;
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

/** "Few places left" goes once this many riders have a place: 80% of the limit, 1,600 of 2,000. */
export const fewPlacesFrom = (riderCap: number) => Math.ceil(riderCap * 4 / 5);

/** Which announcement must go out now, if any. `paid`: the riders who have a place. */
export function dueAnnouncement(event: EventRow, paid: number, now: Date): 'opening' | 'fewPlaces' | 'lastWeek' | null {
    if (!event.announcementsOn || event.year !== ANNOUNCEMENT_YEAR || !newsHours(now)) return null;
    // The event's own dates only: REGISTRATION_OPEN forces it open on local and test runs.
    if (!registrationOpen(event, now, {}) || !event.registrationOpensAt) return null;
    const openFor = now.getTime() - event.registrationOpensAt.getTime();
    if (openFor < WAIT || now.getTime() - event.updatedAt.getTime() < WAIT) return null;
    if (!event.openingSentAt && openFor <= OPENING_WITHIN) return 'opening';

    const { riderCap, registrationClosesAt: closesAt } = event;
    if (event.fewPlacesSentAt || (riderCap !== null && paid >= riderCap)) return null;
    if (riderCap !== null && paid >= fewPlacesFrom(riderCap)) return 'fewPlaces';
    return closesAt && closesAt.getTime() - now.getTime() <= 7 * DAY ? 'lastWeek' : null;
}

/** Said once, not every minute. */
let saidMessagesOff = false;

/**
 * Every minute (services/jobs.ts): queues the announcement that is due, at most one a run. One that
 * is due but cannot go is told to the organisers by email, once a day (services/smsAlerts.ts).
 */
export async function runAnnouncements(now: Date = new Date()): Promise<void> {
    const event = await currentEvent(now);
    if (!event.announcementsOn) return;
    const kind = dueAnnouncement(event, await paidRiders(prisma, event.year), now);
    if (!kind) return;
    const off = messagesOff();
    if (off && !saidMessagesOff) {
        const noAlert = messagingDisabled('email') ? ' (email is off too, so no alert email can go out either)' : '';
        console.warn(`[Announcements] ${kind} is due, but messages are switched off on this server: it waits${noAlert}`);
    }
    saidMessagesOff = off;
    if (off) return alertAnnouncementStuck(kind, 'off', messagingLock('sms') ?? 'MESSAGING_DISABLED', now);
    const { emails, sms } = await sendAnnouncement(kind, event, now).catch(async (err: unknown) => {
        await alertAnnouncementStuck(kind, 'failed', err instanceof Error ? err.message : String(err), now);
        throw err;
    });
    console.log(`[Announcements] ${kind}: ${emails} emails, ${sms} SMS`);
}

/**
 * Queues an announcement for everyone who should get it, then marks the event. Does not look at
 * the switch or the time: dueAnnouncement does that, and an admin decides about "thanks".
 * One that is marked already is not queued again. Throws MessagingOffError while messages are off.
 *
 * Returns how many people it went to in all: queued now, and before by a run that stopped.
 * (0 for one that went out so long ago that the outbox has forgotten it.)
 */
export async function sendAnnouncement(kind: AnnouncementKind, { year }: Pick<EventRow, 'year'>, now: Date = new Date()): Promise<{ emails: number; sms: number }> {
    if (year !== ANNOUNCEMENT_YEAR) throw new Error(`The announcements are written for ${ANNOUNCEMENT_YEAR}, not ${year}`);
    if (messagesOff()) throw new MessagingOffError();
    const { slot, mark } = SLOTS[kind];
    const prefix = slotPrefix(slot);
    // Read again: another run may have finished it since.
    const event = await prisma.event.findUniqueOrThrow({ where: { year } });
    if (!event[mark]) {
        await queueForEveryone(kind, event, prefix, now);
        // Last: only when every message is safely queued. The first of two runs sets it.
        await prisma.event.updateMany({ where: { year, [mark]: null }, data: { [mark]: now } });
    }
    const queued = (channel: string) => prisma.notification.count({ where: { dedupeKey: { startsWith: `${prefix}${channel}:` } } });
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

const keyOf = (prefix: string, { channel, to }: Contact) => `${prefix}${channel.toLowerCase()}:${createHash('sha256').update(to).digest('hex').slice(0, 32)}`;

/** One person's message, as the outbox sends it. */
function message(kind: AnnouncementKind, { channel, to, firstName }: Contact, facts: AnnouncementFacts, stop: OptOutLink, smsLink: string): Pick<KeyedInput, 'channel' | 'template' | 'payload'> {
    if (channel === 'SMS') return { channel, template: 'sms:announcement', payload: { message: announcementSms(kind, firstName, facts, smsLink, stop.page) } };
    // The mail app's own unsubscribe button uses the headers.
    const headers = { 'List-Unsubscribe': `<${stop.oneClick}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
    return { channel, template: 'email:announcement', payload: serializeMail({ from: EMAIL_FROM, to, ...announcementEmail(kind, firstName, facts, stop.page), headers }) };
}
