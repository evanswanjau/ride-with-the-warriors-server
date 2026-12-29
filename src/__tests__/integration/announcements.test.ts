/**
 * When the announcements go out (src/services/announcements.ts): what is due, everyone once, and
 * never at night or after someone asked to stop. Needs a local test database. Nothing is sent:
 * the tests look at the outbox rows, or replace the delivery.
 */
import { createHash, randomUUID } from 'crypto';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi, type MockInstance } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import * as announcements from '../../services/announcements.js';
import { ANNOUNCEMENT_YEAR, dueAnnouncement, runAnnouncements, sendAnnouncement } from '../../services/announcements.js';
import { FALLBACK_EVENT, type EventRow } from '../../services/events.js';
import { runMinuteJobs } from '../../services/jobs.js';
import * as hold from '../../services/announcementHold.js';
import * as optOut from '../../services/optOut.js';
import * as outbox from '../../services/outbox.js';
import { enqueue, enqueueMany, hideLinks, MAX_ATTEMPTS, processOutbox, registerDeliverer, retryNotification } from '../../services/outbox.js';
import { websiteUrl } from '../../utils/siteUrl.js';
import { cleanEntries, request } from '../fixtures/entryFlows.js';

const YEAR = 2027;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Monday 11 January 2027, 10:00 in Kenya. */
const NOW = new Date('2027-01-11T07:00:00Z');
const at = (iso: string) => new Date(iso);
const before = (ms: number, from = NOW) => new Date(from.getTime() - ms);
const after = (ms: number, from = NOW) => new Date(from.getTime() + ms);

const OPEN = {
    year: YEAR, name: 'Ride With The Warriors 2027', date: at('2027-05-09T00:00:00Z'), location: 'Ulinzi Sports Complex, Langata',
    riderCap: 2000, announcementsOn: true, registrationOpensAt: before(60 * MINUTE), registrationClosesAt: null as Date | null,
    updatedAt: before(60 * MINUTE),
};
const event = (over: Partial<EventRow> = {}): EventRow => ({ ...FALLBACK_EVENT, ...OPEN, ...over });

describe('dueAnnouncement', () => {
    /** The opening message has gone. */
    const later = (over: Partial<EventRow> = {}) => event({ openingSentAt: before(DAY), registrationOpensAt: before(20 * DAY), ...over });

    it('is for 2027', () => expect(ANNOUNCEMENT_YEAR).toBe(2027));

    it('nothing when switched off, in another year, or when registration is not open', () => {
        expect(dueAnnouncement(event(), 0, NOW)).toBe('opening');
        expect(dueAnnouncement(event({ announcementsOn: false }), 0, NOW)).toBeNull();
        for (const year of [2026, 2028]) expect(dueAnnouncement(event({ year }), 0, NOW)).toBeNull();
        // The test run forces registration open (REGISTRATION_OPEN); only the event's own dates count here.
        expect(dueAnnouncement(event({ registrationOpensAt: null }), 0, NOW)).toBeNull();
        expect(dueAnnouncement(event({ registrationOpensAt: after(MINUTE) }), 0, NOW)).toBeNull();
        expect(dueAnnouncement(event({ registrationClosesAt: NOW }), 0, NOW)).toBeNull();
        expect(dueAnnouncement(event({ date: at('2027-01-10T00:00:00Z') }), 0, NOW)).toBeNull();
    });

    it('only from 08:00 up to 19:00 in Kenya', () => {
        const on = (time: string) => dueAnnouncement(event({ registrationOpensAt: at('2027-01-10T21:00:00Z'), updatedAt: at('2027-01-10T21:00:00Z') }), 0, at(`2027-01-11T${time}+03:00`));
        expect([on('00:30:00'), on('07:59:59'), on('08:00:00'), on('18:59:59'), on('19:00:00'), on('23:59:00')]).toEqual([null, null, 'opening', 'opening', null, null]);
    });

    it('opening: from 15 minutes up to 3 days after registration opened, once', () => {
        const opened = (ms: number) => dueAnnouncement(event({ registrationOpensAt: before(ms) }), 0, NOW);
        expect([opened(14 * MINUTE), opened(15 * MINUTE - 1), opened(15 * MINUTE), opened(3 * DAY), opened(3 * DAY + 1)]).toEqual([null, null, 'opening', 'opening', null]);
        expect(dueAnnouncement(event({ openingSentAt: NOW }), 0, NOW)).toBeNull();
    });

    it('few places left: from 1,600 of 2,000 paid, until the ride is full, once', () => {
        const paid = (n: number, over = {}) => dueAnnouncement(later(over), n, NOW);
        expect([paid(1599), paid(1600), paid(1999), paid(2000), paid(2001)]).toEqual([null, 'fewPlaces', 'fewPlaces', null, null]);
        expect(paid(1600, { fewPlacesSentAt: NOW })).toBeNull();
        expect([paid(2, { riderCap: 3 }), paid(3, { riderCap: 4 })]).toEqual([null, null]);
        expect(paid(4, { riderCap: 5 })).toBe('fewPlaces');
    });

    it('last week: from 7 days before closing, unless few places left has gone or the ride is full', () => {
        const closing = (ms: number, paid = 0, over = {}) => dueAnnouncement(later({ registrationClosesAt: after(ms), ...over }), paid, NOW);
        expect([closing(7 * DAY + MINUTE), closing(7 * DAY), closing(MINUTE)]).toEqual([null, 'lastWeek', 'lastWeek']);
        expect(closing(DAY, 0, { fewPlacesSentAt: before(DAY) })).toBeNull();
        expect(closing(DAY, 2000)).toBeNull();
        expect(closing(DAY, 1600)).toBe('fewPlaces');
    });

    it('without a rider limit, places never run out, but the last week still comes', () => {
        expect(dueAnnouncement(later({ riderCap: null }), 0, NOW)).toBeNull();
        expect(dueAnnouncement(later({ riderCap: null }), 5000, NOW)).toBeNull();
        expect(dueAnnouncement(later({ riderCap: null, registrationClosesAt: after(DAY) }), 5000, NOW)).toBe('lastWeek');
    });

    it('the opening message comes before the others, and none of them in the first 15 minutes', () => {
        const over = { registrationClosesAt: after(DAY) };
        expect(dueAnnouncement(event(over), 1600, NOW)).toBe('opening');
        expect(dueAnnouncement(event({ ...over, registrationOpensAt: before(5 * MINUTE) }), 1600, NOW)).toBeNull();
    });

    it('any change of the event starts a wait of 15 minutes, for each of them', () => {
        const lastWeek = later({ registrationClosesAt: after(DAY) });
        for (const [kind, due, paid] of [['opening', event(), 0], ['fewPlaces', later(), 1600], ['lastWeek', lastWeek, 0]] as const) {
            const changed = (ms: number) => dueAnnouncement({ ...due, updatedAt: before(ms) }, paid, NOW);
            expect([changed(0), changed(14 * MINUTE), changed(15 * MINUTE - 1), changed(15 * MINUTE)]).toEqual([null, null, null, kind]);
        }
    });
});

describe.skipIf(!process.env.DATABASE_URL)('the announcements', () => {
    const delivered: { recipient: string; payload: unknown }[] = [];
    let broken = false;
    const clean = async () => {
        await cleanEntries();
        await prisma.raffleTicket.deleteMany({});
        await prisma.donation.deleteMany({});
        await prisma.enquiry.deleteMany({});
        await prisma.referral.deleteMany({});
        await prisma.notifyInterest.deleteMany({});
        await prisma.contactOptOut.deleteMany({});
        // A 2027 event left behind would be the current event of the next test files.
        await prisma.pricingCategory.deleteMany({ where: { eventYear: YEAR } });
        await prisma.eventCircuit.deleteMany({ where: { eventYear: YEAR } });
        await prisma.event.deleteMany({ where: { year: YEAR } });
    };
    beforeEach(async () => {
        vi.restoreAllMocks();
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        // Messaging is "on", but the delivery is replaced, and the lock would only reach Mailpit.
        delivered.length = 0;
        broken = false;
        for (const channel of ['SMS', 'EMAIL'] as const) {
            registerDeliverer(channel, async ({ recipient, payload }) => {
                if (broken) throw new Error('provider down');
                delivered.push({ recipient, payload });
            });
        }
        vi.stubEnv('MESSAGING_DISABLED', 'false');
        vi.stubEnv('SMTP_HOST', 'localhost');
        vi.stubEnv('SMS_DRIVER', 'mailpit');
        await clean();
    });
    afterEach(() => { vi.unstubAllEnvs(); });
    afterAll(async () => {
        vi.restoreAllMocks();
        await clean();
    });

    const create = (over: object = {}) => prisma.event.create({ data: { ...OPEN, ...over } });
    /** `updatedAt`: when it was changed. Long ago, unless the test is about the wait after a change. */
    const change = (data: object, updatedAt = before(60 * MINUTE)) => prisma.event.update({ where: { year: YEAR }, data: { ...data, updatedAt } });
    const saved = () => prisma.event.findUniqueOrThrow({ where: { year: YEAR } });
    /** People of last year, each with an email and a phone. */
    const people = (n: number) => prisma.enquiry.createMany({
        data: Array.from({ length: n }, (_, i) => ({ name: `Jane ${i}`, email: `p${i}@example.com`, phone: `07110${String(i).padStart(5, '0')}`, message: 'Hi' })),
    });
    const riders = (n: number, over: object = {}) => prisma.registration.createMany({
        data: Array.from({ length: n }, () => ({ id: randomUUID(), eventYear: YEAR, circuitId: 'blitz', type: 'individual', status: 'PAID' as const, firstName: 'Ada', lastName: 'Rider', totalAmount: 0, ...over })),
    });
    const rows = () => prisma.notification.findMany({ orderBy: [{ channel: 'asc' }, { recipient: 'asc' }] });
    const keyOf = (slot: string, channel: string, contact: string) => `announce:2027:${slot}:${channel}:${createHash('sha256').update(contact).digest('hex').slice(0, 32)}`;
    const oneEach = async (messages: number) => {
        const all = await rows();
        expect(all).toHaveLength(messages);
        expect(new Set(all.map(r => r.recipient)).size).toBe(messages);
    };
    const later = { openingSentAt: before(DAY), registrationOpensAt: before(20 * DAY) };

    it('a new event starts switched off, and then nothing is queued', async () => {
        const { announcementsOn: _on, ...rest } = OPEN;
        expect((await prisma.event.create({ data: rest })).announcementsOn).toBe(false);
        await people(2);
        await runAnnouncements(NOW);
        expect(await rows()).toEqual([]);
        expect((await saved()).openingSentAt).toBeNull();
    });

    it('the opening message: one email and one SMS each, ready for the outbox', async () => {
        await create();
        await people(1);
        await runAnnouncements(NOW);
        const [email, sms] = await rows();
        expect(await rows()).toHaveLength(2);
        const link = (await optOut.optOutLinks([{ contact: 'p0@example.com', channel: 'EMAIL' }])).get('p0@example.com')!;
        const stop = (await optOut.optOutLinks([{ contact: '254711000000', channel: 'SMS' }])).get('254711000000')!;

        const expiresAt = after(3 * DAY).toISOString();
        expect(email).toMatchObject({
            channel: 'EMAIL', recipient: 'p0@example.com', template: 'email:announcement', status: 'PENDING', attempts: 0,
            dedupeKey: keyOf('opening', 'email', 'p0@example.com'), meta: { expiresAt },
        });
        expect(email.payload).toEqual({
            from: expect.stringContaining('@'), to: 'p0@example.com', subject: 'We are back: registration for RWTW 2027 is open',
            html: expect.stringContaining(link.page), text: expect.stringContaining(`Unsubscribe: ${link.page}`),
            headers: { 'List-Unsubscribe': `<${link.oneClick}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
        });

        expect(sms).toMatchObject({ channel: 'SMS', recipient: '254711000000', template: 'sms:announcement', dedupeKey: keyOf('opening', 'sms', '254711000000'), meta: { expiresAt } });
        const { message } = sms.payload as { message: string };
        expect(sms.payload).toEqual({ message });
        const [short] = await prisma.shortLink.findMany();
        expect(short.url).toBe(`${websiteUrl()}/register`);
        expect(message).toContain('Hi Jane, we are back!');
        expect(message).toContain(`/s/${short.id} Stop: ${stop.page}`);
        expect((await saved()).openingSentAt).toEqual(NOW);
    });

    it('one short link for everyone, and one log line without contacts', async () => {
        await create();
        await people(3);
        await runAnnouncements(NOW);
        await oneEach(6);
        expect(await prisma.shortLink.count()).toBe(1);
        const lines = vi.mocked(console.log).mock.calls.map(c => c.join(' ')).filter(l => l.includes('[Announcements]'));
        expect(lines).toEqual(['[Announcements] opening: 3 emails, 3 SMS']);
    });

    it('opened and closed again within 15 minutes sends nothing', async () => {
        await create({ registrationOpensAt: NOW });
        await people(2);
        await runAnnouncements(after(14 * MINUTE));
        await change({ registrationClosesAt: after(14 * MINUTE) });
        for (const minutes of [15, 60, 24 * 60]) await runAnnouncements(after(minutes * MINUTE));
        expect(await rows()).toEqual([]);
        expect((await saved()).openingSentAt).toBeNull();
    });

    it.each([
        ['a limit typed 350 instead of 3,500', 300, { riderCap: 3500 }, { riderCap: 350 }],
        ['a closing date typed in the wrong month', 0, { registrationClosesAt: after(60 * DAY) }, { registrationClosesAt: after(5 * DAY) }],
    ])('%s, corrected within 15 minutes, sends nothing', async (_name, paid, right, wrong) => {
        await create({ ...later, ...right });
        await people(2);
        await riders(paid);
        await change(wrong, NOW);
        for (const minutes of [0, 1, 14]) await runAnnouncements(after(minutes * MINUTE));
        await change(right, after(14 * MINUTE));
        for (const minutes of [15, 29, 60]) await runAnnouncements(after(minutes * MINUTE));
        expect(await rows()).toEqual([]);
        expect((await saved()).fewPlacesSentAt).toBeNull();
        // Left as it is, it goes after 15 minutes.
        await change(wrong, after(60 * MINUTE));
        await runAnnouncements(after(74 * MINUTE));
        expect(await rows()).toEqual([]);
        await runAnnouncements(after(75 * MINUTE));
        await oneEach(4);
    });

    it('an opening time typed an hour back does not skip the 15 minutes', async () => {
        await create({ registrationOpensAt: null });
        await people(1);
        await change({ registrationOpensAt: before(60 * MINUTE) }, NOW);
        await runAnnouncements(after(14 * MINUTE));
        expect(await rows()).toEqual([]);
        await runAnnouncements(after(15 * MINUTE));
        await oneEach(2);
    });

    // Random, so that the database cannot make it small enough.
    const digits = (n: number) => Array.from({ length: n }, () => 1 + Math.floor(Math.random() * 9)).join('');
    it.each([
        ['phone from a donor', () => prisma.donation.create({ data: { amount: 500, eventYear: 2026, name: 'Dan', email: 'dan@example.com', phone: digits(20_000) } }), 'dan@example.com'],
        // The Donation table itself refuses a much longer email; the contact form's table does not.
        ['email from a donor', () => prisma.donation.create({ data: { amount: 500, eventYear: 2026, name: 'Dan', email: `${digits(2000)}@example.com`, phone: '0711000055' } }), '254711000055'],
        ['email from the contact form', () => prisma.enquiry.create({ data: { name: 'Dan', email: `${digits(20_000)}@example.com`, phone: '0711000055', message: 'Hi' } }), '254711000055'],
    ])('an oversized %s does not stop it for everyone else', async (_name, junk, rest) => {
        await create();
        await people(2);
        await junk();
        await runAnnouncements(NOW);
        expect((await rows()).map(r => r.recipient).sort()).toEqual(['p0@example.com', 'p1@example.com', '254711000000', '254711000001', rest].sort());
        expect((await saved()).openingSentAt).toEqual(NOW);
    });

    it('runs twice, sends once, also after the outbox has forgotten the rows', async () => {
        await create();
        await people(2);
        await runAnnouncements(NOW);
        await change({}); // the mark is a change too: without this the wait would stop the second run
        await runAnnouncements(after(MINUTE));
        await oneEach(4);
        await prisma.notification.deleteMany({});
        await runAnnouncements(after(2 * MINUTE));
        // Also when it is asked for directly, with an event read before the first run.
        expect(await sendAnnouncement('opening', event())).toEqual({ emails: 0, sms: 0 });
        expect(await rows()).toEqual([]);
        expect((await saved()).openingSentAt).toEqual(NOW);
    });

    it('two copies running at the same moment send once', async () => {
        await create();
        await people(300);
        await Promise.all([runAnnouncements(NOW), runAnnouncements(NOW)]);
        await oneEach(600);
        expect((await saved()).openingSentAt).toEqual(NOW);
    });

    it('a stopped run is finished without doubles', async () => {
        await create();
        await people(4);
        for (const [channel, to] of [['EMAIL', 'p0@example.com'], ['EMAIL', 'p1@example.com'], ['SMS', '254711000000'], ['SMS', '254711000001']] as const) {
            await enqueue({ channel, recipient: to, template: 'by-hand', payload: {}, dedupeKey: keyOf('opening', channel.toLowerCase(), to) });
        }
        expect(await sendAnnouncement('opening', await saved(), NOW)).toEqual({ emails: 4, sms: 4 });
        await oneEach(8);
        expect(await prisma.notification.count({ where: { template: 'by-hand' } })).toBe(4);
        // Nothing is said about each message that was there already.
        expect(vi.mocked(console.log)).not.toHaveBeenCalled();
    });

    it('a run that fails half way sets no mark, and the next one finishes it', async () => {
        await create();
        await people(300);
        const real = outbox.enqueueMany;
        let calls = 0;
        const spy = vi.spyOn(outbox, 'enqueueMany').mockImplementation(inputs => (++calls === 3 ? Promise.reject(new Error('database gone')) : real(inputs)));
        await expect(runAnnouncements(NOW)).rejects.toThrow('database gone');
        const half = (await rows()).length;
        expect(half).toBeGreaterThan(0);
        expect(half).toBeLessThan(600);
        expect((await saved()).openingSentAt).toBeNull();
        spy.mockRestore();
        await runAnnouncements(after(MINUTE));
        await oneEach(600);
        expect((await saved()).openingSentAt).toEqual(after(MINUTE));
    });

    it('no short link is made when no SMS is left to queue', async () => {
        await create();
        await people(1);
        await enqueue({ channel: 'SMS', recipient: '254711000000', template: 'by-hand', payload: {}, dedupeKey: keyOf('opening', 'sms', '254711000000') });
        await runAnnouncements(NOW);
        await oneEach(2);
        expect(await prisma.shortLink.count()).toBe(0);
    });

    it('someone who asked to stop gets nothing, and without a stop link nothing is queued', async () => {
        await create();
        await people(2);
        await optOut.optOutLinks([{ contact: 'p0@example.com', channel: 'EMAIL' }]);
        await prisma.contactOptOut.updateMany({ data: { optedOutAt: before(DAY) } });
        const links = vi.spyOn(optOut, 'optOutLinks').mockResolvedValue(new Map());
        await expect(runAnnouncements(NOW)).rejects.toThrow('no unsubscribe link');
        expect(await rows()).toEqual([]);
        expect((await saved()).openingSentAt).toBeNull();
        links.mockRestore();
        await runAnnouncements(NOW);
        expect((await rows()).map(r => r.recipient)).toEqual(['p1@example.com', '254711000000', '254711000001']);
    });

    it('few places left goes once: at 1,600 paid, and not again a week before closing', async () => {
        const closesAt = after(30 * DAY);
        await create({ ...later, registrationClosesAt: closesAt });
        await people(3);
        await riders(1599);
        await runAnnouncements(NOW);
        expect(await rows()).toEqual([]);
        await riders(1, { email: 'p0@example.com', phoneNumber: '0711000000' });
        await riders(1, { email: 'unpaid@example.com', phoneNumber: '0722000009', status: 'UNPAID' });
        await runAnnouncements(NOW);
        await oneEach(6); // not the rider who has a place
        const [email] = await rows();
        expect((await rows()).map(r => r.recipient)).toEqual(['p1@example.com', 'p2@example.com', 'unpaid@example.com', '254711000001', '254711000002', '254722000009']);
        expect(email).toMatchObject({ recipient: 'p1@example.com', dedupeKey: keyOf('few', 'email', 'p1@example.com'), meta: { expiresAt: closesAt.toISOString() } });
        expect((email.payload as { subject: string }).subject).toBe('Only 400 places left for RWTW 2027');
        expect((await saved()).fewPlacesSentAt).toEqual(NOW);

        await change({}); // the mark is a change too: without this the wait would stop the next run
        await runAnnouncements(before(7 * DAY, closesAt));
        await oneEach(6);
        // Not even if the mark were lost: both use the same key.
        await change({ fewPlacesSentAt: null, riderCap: null });
        await runAnnouncements(before(7 * DAY, closesAt));
        await oneEach(6);
    });

    it('one week left goes to those without a place', async () => {
        const closesAt = after(6 * DAY);
        await create({ ...later, riderCap: null, registrationClosesAt: closesAt });
        await people(2);
        await riders(1, { email: 'p0@example.com', phoneNumber: '0711000000' });
        await runAnnouncements(NOW);
        const all = await rows();
        expect(all.map(r => [r.recipient, r.dedupeKey])).toEqual([
            ['p1@example.com', keyOf('few', 'email', 'p1@example.com')], ['254711000001', keyOf('few', 'sms', '254711000001')],
        ]);
        expect(all[0].payload).toMatchObject({ subject: 'One week left to register for RWTW 2027' });
        expect(all[1].meta).toEqual({ expiresAt: closesAt.toISOString() });
    });

    it('thanks goes to the confirmed riders; the numbers count what a stopped run had queued', async () => {
        await create({ announcementsOn: false });
        await people(2);
        await riders(1, { email: 'r1@example.com', phoneNumber: '0722000001' });
        await riders(1, { email: 'r2@example.com' });
        await riders(1, { email: 'unpaid@example.com', status: 'UNPAID' });
        await enqueue({ channel: 'EMAIL', recipient: 'r1@example.com', template: 'by-hand', payload: {}, dedupeKey: keyOf('thanks', 'email', 'r1@example.com') });
        expect(await sendAnnouncement('thanks', await saved(), NOW)).toEqual({ emails: 2, sms: 1 });
        expect((await rows()).map(r => r.recipient)).toEqual(['r1@example.com', 'r2@example.com', '254722000001']);
        expect((await rows())[2].meta).toEqual({ expiresAt: after(3 * DAY).toISOString() });
        expect((await prisma.shortLink.findFirstOrThrow()).url).toBe(websiteUrl());
        expect((await saved()).thanksSentAt).toEqual(NOW);
    });

    it('refuses another year, and few places left without a limit or without a place', async () => {
        await create({ riderCap: null });
        await people(1);
        await riders(1);
        const wrong = await prisma.event.findUniqueOrThrow({ where: { year: 2026 } });
        for (const kind of ['opening', 'fewPlaces', 'lastWeek', 'thanks'] as const) await expect(sendAnnouncement(kind, wrong, NOW)).rejects.toThrow('2027');
        await expect(sendAnnouncement('fewPlaces', await saved(), NOW)).rejects.toThrow('places');
        await change({ riderCap: 1 });
        await expect(sendAnnouncement('fewPlaces', await saved(), NOW)).rejects.toThrow('places');
        await expect(sendAnnouncement('lastWeek', await saved(), NOW)).rejects.toThrow('places');
        expect(await rows()).toEqual([]);
        expect(await saved()).toMatchObject({ openingSentAt: null, fewPlacesSentAt: null, thanksSentAt: null });
    });

    it('enqueueMany keeps the row of a key that is there already', async () => {
        const make = (recipient: string, message: string) => ({ channel: 'SMS' as const, recipient, template: 'sms:announcement', payload: { message }, dedupeKey: recipient });
        await enqueue(make('254711000001', 'first'));
        await enqueueMany([make('254711000001', 'second'), make('254711000002', 'second')]);
        expect((await rows()).map(r => r.payload)).toEqual([{ message: 'first' }, { message: 'second' }]);
    });

    it('a failing announcement does not hold up the other messages', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(announcements, 'runAnnouncements').mockRejectedValue(new Error('database gone'));
        const { id } = await enqueue({ channel: 'SMS', recipient: '254711000001', template: 'sms:x', payload: { message: 'Hi' } });
        await runMinuteJobs();
        expect(error).toHaveBeenCalledWith('[Jobs] announcements failed:', expect.any(Error));
        expect((await prisma.notification.findUniqueOrThrow({ where: { id } })).status).toBe('SENT');
    });

    it('with messaging off nothing starts and nothing is lost: it goes when messaging is on again', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await create();
        await people(1);
        for (const [name, value, back] of [['MESSAGING_DISABLED', 'true', 'false'], ['SMTP_HOST', 'smtp.example.com', 'localhost'], ['SMS_DRIVER', 'textsms', 'mailpit']]) {
            vi.stubEnv(name, value);
            await runAnnouncements(NOW);
            await runAnnouncements(NOW);
            await expect(sendAnnouncement('thanks', await saved(), NOW)).rejects.toMatchObject({ status: 409, code: 'MESSAGING_OFF', message: 'Messages are switched off on this server, so nothing was sent.' });
            vi.stubEnv(name, back);
        }
        expect(await rows()).toEqual([]);
        expect(await prisma.shortLink.count()).toBe(0);
        expect(await saved()).toMatchObject({ openingSentAt: null, thanksSentAt: null });
        expect(warn.mock.calls.filter(([line]) => String(line).startsWith('[Announcements]'))).toHaveLength(1); // not once a minute
        await runAnnouncements(after(MINUTE));
        await oneEach(2);
        expect((await saved()).openingSentAt).toEqual(after(MINUTE));
    });

    describe('the alert email when one is due but cannot go', () => {
        const ALERT = 'organiser@example.com';
        const alerts = () => delivered.filter(d => d.recipient === ALERT).map(d => d.payload as { subject: string; text: string });
        const alertRows = () => prisma.notification.findMany({ where: { template: 'email:alert' } });
        const noLinks = () => vi.spyOn(optOut, 'optOutLinks').mockResolvedValue(new Map());
        const run = (now = NOW) => runAnnouncements(now).catch((err: Error) => err.message);
        let warn: MockInstance<typeof console.warn>;
        beforeEach(async () => {
            vi.stubEnv('ALERT_EMAIL', ALERT);
            warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            await create();
            await people(2);
        });

        it('says which one, what is wrong and what to do, and the error still reaches the log', async () => {
            noLinks();
            await expect(runAnnouncements(NOW)).rejects.toThrow('no unsubscribe link');
            expect(alerts()).toHaveLength(1);
            const [{ subject, text }] = alerts();
            expect(subject).toBe('RWTW: the "Registration is open" announcement is not going out');
            expect(text).toContain('Reason: opening is not sent: 4 contacts have no unsubscribe link');
            expect(text).toContain('What to do:');
            expect(text).toContain('within 3 days after registration opens');
            expect((await saved()).openingSentAt).toBeNull();
        });

        it('goes once a day for the same announcement, not every minute, to every address', async () => {
            vi.stubEnv('ALERT_EMAIL', `${ALERT}, second@example.com`);
            noLinks();
            for (const minutes of [0, 1, 2]) await run(after(minutes * MINUTE));
            expect(delivered.map(d => d.recipient).sort()).toEqual([ALERT, 'second@example.com']);
            await run(after(DAY));
            expect(alerts()).toHaveLength(2);
        });

        it('another announcement has its own alert', async () => {
            noLinks();
            await run();
            await change({ ...later, registrationClosesAt: after(DAY) });
            await run();
            expect(alerts().map(a => a.subject)).toEqual([
                'RWTW: the "Registration is open" announcement is not going out',
                'RWTW: the "One week left" announcement is not going out',
            ]);
            expect(alerts()[1].text).not.toContain('within 3 days');
        });

        it('with only SMS switched off: one alert, and one more when it then fails for another reason', async () => {
            vi.stubEnv('SMS_DRIVER', 'textsms');
            await run();
            await run(after(MINUTE));
            expect(alerts()).toHaveLength(1);
            expect(alerts()[0].text).toContain('Text messages (SMS) are switched off on the server');
            vi.stubEnv('SMS_DRIVER', 'mailpit');
            noLinks();
            await run(after(2 * MINUTE));
            expect(alerts()).toHaveLength(2);
        });

        it('with email switched off: only the server log says it, and the alert of that day is not used up', async () => {
            vi.stubEnv('MESSAGING_DISABLED', 'true');
            await run();
            await run(after(MINUTE));
            expect(await alertRows()).toEqual([]);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('no alert email can go out either'));
            vi.stubEnv('MESSAGING_DISABLED', 'false');
            vi.stubEnv('SMS_DRIVER', 'textsms');
            await run(after(2 * MINUTE));
            expect(alerts()).toHaveLength(1);
        });

        it('without an address the log says so once, not every minute', async () => {
            vi.stubEnv('ALERT_EMAIL', '');
            vi.stubEnv('SUPPORT_EMAIL', '');
            noLinks();
            // Another day than the other tests: it is said once a day.
            for (const minutes of [0, 1]) await run(after(2 * DAY + minutes * MINUTE));
            expect(await alertRows()).toEqual([]);
            expect(warn.mock.calls.filter(([line]) => String(line).includes('No ALERT_EMAIL'))).toHaveLength(1);
        });

        it('an alert that cannot be queued or sent changes nothing: same error, and the next run sends the announcement', async () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            const links = noLinks();
            const keys = vi.spyOn(outbox, 'queuedKeys');
            keys.mockResolvedValueOnce(new Set()).mockRejectedValueOnce(new Error('database gone'));
            expect(await run()).toContain('no unsubscribe link');
            expect(error).toHaveBeenCalledWith(expect.stringContaining('[Alert]'), 'database gone');
            broken = true;
            expect(await run(after(MINUTE))).toContain('no unsubscribe link');
            expect(await alertRows()).toMatchObject([{ status: 'PENDING', attempts: 1 }]);
            links.mockRestore();
            keys.mockRestore();
            await run(after(2 * MINUTE));
            expect(await prisma.notification.count({ where: { dedupeKey: { startsWith: 'announce:' } } })).toBe(4);
            expect((await saved()).openingSentAt).toEqual(after(2 * MINUTE));
        });

        it('nothing due, or all well: no alert', async () => {
            await run();
            expect((await saved()).openingSentAt).toEqual(NOW);
            vi.stubEnv('SMS_DRIVER', 'textsms');
            await run(after(MINUTE));
            expect(await alertRows()).toEqual([]);
        });
    });

    /** What is queued is due at the real time, so these tests, which send at NOW, set the clock there. */
    const clockAtNow = () => {
        beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); });
        afterEach(() => { vi.useRealTimers(); });
    };

    describe('sending them', () => {
        clockAtNow();
        beforeEach(async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            await create();
            await people(1);
            await runAnnouncements(NOW);
        });
        const work = (now: Date) => processOutbox({ now: () => now });
        const UNSUBSCRIBE = /\/(u|api\/v1\/unsubscribe)\/(?!hidden)[\w-]{10,}/;

        it('goes out with the real links, then forgets them', async () => {
            const queued = await rows();
            expect(await work(NOW)).toMatchObject({ sent: 2 });
            for (const row of queued) expect(delivered).toContainEqual({ recipient: row.recipient, payload: row.payload });
            expect(delivered.every(d => UNSUBSCRIBE.test(JSON.stringify(d.payload)))).toBe(true);
            const [email, sms] = await rows();
            expect(JSON.stringify([email, sms])).not.toMatch(UNSUBSCRIBE);
            expect(email.payload).toMatchObject({ headers: { 'List-Unsubscribe': expect.stringMatching(/^<http.*\/api\/v1\/unsubscribe\/hidden>$/) } });
            expect(hideLinks(queued.map(r => r.payload))).toEqual([email.payload, sms.payload]);
        });

        it('a failed one keeps its links, so it can be tried again', async () => {
            const queued = await rows();
            broken = true;
            await prisma.notification.updateMany({ data: { attempts: MAX_ATTEMPTS - 1 } });
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            expect(await work(NOW)).toMatchObject({ failed: 2 });
            broken = false;
            for (const row of queued) expect(await retryNotification(row.id)).toBe(true);
            await work(after(MINUTE));
            for (const row of queued) expect(delivered).toContainEqual({ recipient: row.recipient, payload: row.payload });
        });

        it('waits for the morning at night, also when it is tried again', async () => {
            broken = true;
            await work(at('2027-01-11T18:59:00+03:00'));
            broken = false;
            await enqueue({ channel: 'SMS', recipient: '254711000099', template: 'sms:payment-confirmed', payload: { message: 'Paid' } });
            for (const time of ['19:00', '23:00']) await work(at(`2027-01-11T${time}:00+03:00`));
            await work(at('2027-01-12T07:59:00+03:00'));
            expect(delivered.map(d => d.recipient)).toEqual(['254711000099']);
            await work(at('2027-01-12T08:00:00+03:00'));
            expect(delivered).toHaveLength(3);
        });

        it('someone who asks to stop while it waits does not get it', async () => {
            const email = (await rows())[0];
            const oneClick = (await optOut.optOutLinks([{ contact: 'p0@example.com', channel: 'EMAIL' }])).get('p0@example.com')!.oneClick;
            expect((await request.post(new URL(oneClick).pathname)).status).toBe(200);
            expect(await work(NOW)).toMatchObject({ sent: 1, suppressed: 1 });
            expect(delivered.map(d => d.recipient)).toEqual(['254711000000']);
            expect(await prisma.notification.findUniqueOrThrow({ where: { id: email.id } })).toMatchObject({ status: 'SUPPRESSED', lastError: 'Asked to stop' });
            expect(await retryNotification(email.id)).toBe(false);
        });

        it('is not sent once its time has passed', async () => {
            await work(after(3 * DAY));
            expect(delivered).toEqual([]);
            expect((await rows()).every(r => r.status === 'FAILED' && r.lastError === 'Too late to send')).toBe(true);
        });
    });

    describe('stopping them', () => {
        clockAtNow();
        const work = (now: Date, limit?: number) => processOutbox({ now: () => now, limit });
        const statuses = async () => (await rows()).map(r => r.status);
        const soon = after(5 * MINUTE);
        const gotOneEach = (n: number) => {
            expect(delivered).toHaveLength(n);
            expect(new Set(delivered.map(d => d.recipient)).size).toBe(n);
        };
        /** Ten opening messages wait, four have gone. */
        const halfWay = async () => {
            await create();
            await people(5);
            await runAnnouncements(NOW);
            await work(NOW, 4);
            gotOneEach(4);
        };

        it.each([
            ['switched off', { announcementsOn: false }, { announcementsOn: true }],
            ['closed', { registrationClosesAt: NOW }, { registrationClosesAt: null }],
        ])('%s half way: the rest waits, untouched, and continues afterwards', async (_name, stop, goOn) => {
            await halfWay();
            await change(stop);
            expect(await work(after(MINUTE))).toMatchObject({ claimed: 0, failed: 0 });
            gotOneEach(4);
            expect((await rows()).filter(r => r.status === 'PENDING' && r.attempts === 0)).toHaveLength(6);
            await change(goOn);
            await runAnnouncements(soon);
            await work(soon);
            gotOneEach(10);
            expect(new Set(await statuses())).toEqual(new Set(['SENT']));
        });

        it('REGISTRATION_OPEN does not count: only the dates of the event', async () => {
            vi.stubEnv('REGISTRATION_OPEN', 'true');
            await halfWay();
            await change({ registrationOpensAt: null });
            await work(after(MINUTE));
            gotOneEach(4);
        });

        it('other messages do not wait for the ones that are held', async () => {
            await halfWay();
            await change({ announcementsOn: false });
            for (const template of ['sms:payment-confirmed', 'sms:bulk']) await enqueue({ channel: 'SMS', recipient: template, template, payload: { message: 'Hi' } });
            await work(after(MINUTE), 2);
            expect(delivered.slice(4).map(d => d.recipient).sort()).toEqual(['sms:bulk', 'sms:payment-confirmed']);
        });

        it('a full ride holds few places left, not the opening message, until a place comes free', async () => {
            await create({ ...later, riderCap: 5 });
            await people(1);
            await riders(4);
            await runAnnouncements(NOW);
            await riders(1, { id: 'last-place' });
            await enqueue({ channel: 'SMS', recipient: '254711000077', template: 'sms:announcement', payload: { message: 'Hi' }, dedupeKey: keyOf('opening', 'sms', '254711000077') });
            await work(after(MINUTE));
            expect(delivered.map(d => d.recipient)).toEqual(['254711000077']);
            await prisma.registration.update({ where: { id: 'last-place' }, data: { status: 'CANCELLED' } });
            await work(soon);
            gotOneEach(3);
        });

        it('thanks goes out with the switch off and registration closed', async () => {
            await create({ announcementsOn: false, registrationClosesAt: before(DAY) });
            await riders(1, { email: 'r1@example.com', phoneNumber: '0722000001' });
            await sendAnnouncement('thanks', await saved(), NOW);
            expect(await work(NOW)).toMatchObject({ sent: 2 });
        });

        it('held ones do not wait for ever: past their time they fail, also at night', async () => {
            await halfWay();
            await change({ announcementsOn: false });
            expect(await work(at('2027-01-14T23:00:00+03:00'))).toMatchObject({ claimed: 0, failed: 6 });
            expect((await rows()).filter(r => r.status === 'FAILED' && r.lastError === 'Too late to send')).toHaveLength(6);
            await change({ announcementsOn: true });
            await work(at('2027-01-15T10:00:00+03:00'));
            gotOneEach(4);
        });

        it('few places left ends when registration closes', async () => {
            const closesAt = after(DAY);
            await create({ ...later, registrationClosesAt: closesAt });
            await people(1);
            await runAnnouncements(NOW);
            expect(await work(closesAt)).toMatchObject({ claimed: 0, failed: 2 });
            expect(await statuses()).toEqual(['FAILED', 'FAILED']);
            expect(delivered).toEqual([]);
        });

        it('when the event cannot be read, they wait and the others go', async () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            await halfWay();
            const read = vi.spyOn(hold, 'slotsToSend').mockRejectedValue(new Error('database gone'));
            await enqueue({ channel: 'SMS', recipient: '254711000099', template: 'sms:payment-confirmed', payload: { message: 'Paid' } });
            await work(after(MINUTE));
            expect(delivered.slice(4).map(d => d.recipient)).toEqual(['254711000099']);
            expect(error).toHaveBeenCalledTimes(1);
            read.mockRestore();
            await work(soon);
            gotOneEach(11);
        });

        it('the event is read once a run, and only when an announcement waits', async () => {
            const read = vi.spyOn(hold, 'slotsToSend');
            await enqueue({ channel: 'SMS', recipient: '254711000099', template: 'sms:bulk', payload: { message: 'Hi' } });
            await work(NOW);
            expect(read).not.toHaveBeenCalled();
            await create();
            await people(5);
            await runAnnouncements(NOW);
            await work(NOW);
            expect(read).toHaveBeenCalledTimes(1);
            gotOneEach(11);
        });
    });
});
