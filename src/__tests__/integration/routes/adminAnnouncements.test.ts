/**
 * Admin addresses of the announcements (src/routes/admin/announcements.ts): the numbers, the
 * preview, the "thank you" button, the switch and its "ready to open" line. Needs a local test
 * database. Nothing is sent: the delivery is replaced, and the tests look at the outbox rows.
 */
import { randomUUID } from 'crypto';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { prisma } from '../../../storage/prisma.js';
import { registerDeliverer } from '../../../services/outbox.js';
import { websiteUrl } from '../../../utils/siteUrl.js';
import { cleanEntries, request } from '../../fixtures/entryFlows.js';
import { adminWith, removeTestAdmins } from '../adminHelpers.js';

const YEAR = 2027;
const DAY = 24 * 60 * 60_000;
const ahead = (ms: number) => new Date(Date.now() + ms);
const BASE = '/api/v1/admin/announcements';
const KINDS = ['opening', 'fewPlaces', 'lastWeek', 'thanks'] as const;

const EVENT = {
    year: YEAR, name: 'Ride With The Warriors 2027', date: new Date('2027-05-09T00:00:00Z'), location: 'Ulinzi Sports Complex, Langata',
    riderCap: 2000 as number | null,
};
/** A ride day that is over. */
const OVER = { date: new Date(Date.now() - 3 * DAY) };

describe.skipIf(!process.env.DATABASE_URL)('admin: announcements', () => {
    let headers: Record<string, string>;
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
        await removeTestAdmins();
    };
    beforeEach(async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        // Messaging is "on", but the delivery is replaced, and the lock would only reach Mailpit.
        for (const channel of ['SMS', 'EMAIL'] as const) registerDeliverer(channel, async () => undefined);
        vi.stubEnv('MESSAGING_DISABLED', 'false');
        vi.stubEnv('SMTP_HOST', 'localhost');
        vi.stubEnv('SMS_DRIVER', 'mailpit');
        await clean();
        headers = (await adminWith('admin', ['messages'])).headers;
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
    afterAll(clean);

    const create = (over: object = {}) => prisma.event.create({ data: { ...EVENT, ...over } });
    const change = (data: object) => prisma.event.update({ where: { year: YEAR }, data });
    const people = (n: number) => prisma.enquiry.createMany({
        data: Array.from({ length: n }, (_, i) => ({ name: `Jane ${i}`, email: `p${i}@example.com`, phone: `07110${String(i).padStart(5, '0')}`, message: 'Hi' })),
    });
    const riders = (n: number, over: object = {}) => prisma.registration.createMany({
        data: Array.from({ length: n }, () => ({ id: randomUUID(), eventYear: YEAR, circuitId: 'blitz', type: 'individual', status: 'PAID' as const, firstName: 'Ada', lastName: 'Rider', totalAmount: 0, ...over })),
    });
    const list = (query = `?year=${YEAR}`, as = headers) => request.get(`${BASE}${query}`).set(as);
    const preview = (kind: string, query = `?year=${YEAR}`) => request.get(`${BASE}/${kind}/preview${query}`).set(headers);
    const send = (query = `?year=${YEAR}`, as = headers) => request.post(`${BASE}/thanks/send${query}`).set(as);
    const written = async () => [await prisma.notification.count(), await prisma.contactOptOut.count(), await prisma.shortLink.count()];

    it('lists the three announcements with how many would get each now', async () => {
        await create();
        await people(3);
        await riders(1, { email: 'p0@example.com', phoneNumber: '0711000000' });
        await riders(1, { email: 'r1@example.com' });
        await riders(1, { email: 'unpaid@example.com', status: 'UNPAID' });
        const res = await list();
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            on: false,
            items: [
                { kind: 'opening', sentAt: null, emails: 5, sms: 3 },
                { kind: 'fewPlaces', sentAt: null, emails: 3, sms: 2 },
                { kind: 'thanks', sentAt: null, emails: 2, sms: 1 },
            ],
        });
        expect(await written()).toEqual([0, 0, 0]);
    });

    it('shows the switch, when each one went, and takes the current event without a year', async () => {
        const gone = new Date('2027-01-11T07:00:00Z');
        await create({ announcementsOn: true, openingSentAt: gone, fewPlacesSentAt: gone, thanksSentAt: gone });
        const res = await list('');
        expect(res.body.on).toBe(true);
        expect(res.body.items.map((i: { sentAt: string }) => i.sentAt)).toEqual(Array(3).fill(gone.toISOString()));
    });

    it('has nothing for another year, or without an event for 2027', async () => {
        const none = (year: string | number) => ({ error: { code: 'NOT_FOUND', message: `There are no announcements for ${year}.` } });
        // No 2027 event: the current event is 2026.
        for (const [query, year] of [['', 2026], ['?year=2027', 2027]] as const) {
            const res = await list(query);
            expect([res.status, res.body]).toEqual([404, none(year)]);
        }
        await create(OVER);
        await riders(1, { eventYear: 2026, email: 'last-year@example.com' });
        for (const year of ['2026', '2028', 'nonsense']) {
            for (const res of [await list(`?year=${year}`), await preview('thanks', `?year=${year}`), await send(`?year=${year}`)]) {
                expect([res.status, res.body]).toEqual([404, none(year)]);
            }
        }
        expect(await written()).toEqual([0, 0, 0]);
        expect((await prisma.event.findUniqueOrThrow({ where: { year: 2026 } })).thanksSentAt).toBeNull();
    });

    it('previews all four with the name Jane and sample links, and writes nothing', async () => {
        await create({ registrationClosesAt: ahead(30 * DAY) });
        await people(2);
        for (const kind of KINDS) {
            const res = await preview(kind);
            expect(res.status).toBe(200);
            expect(Object.keys(res.body).sort()).toEqual(['html', 'sms', 'subject']);
            expect(res.body.html).toContain(`${websiteUrl()}/unsubscribe/example`);
            expect(res.body.sms).toContain('Hi Jane,');
            expect(res.body.sms).toContain(`${websiteUrl()}/s/example1`);
            expect(res.body.sms).toContain(`Stop: ${websiteUrl()}/unsubscribe/example`);
        }
        expect((await preview('opening')).body.subject).toBe('We are back: registration for RWTW 2027 is open');
        expect((await preview('thanks', '')).body.subject).toBe('Thank you for riding with us');
        expect(await written()).toEqual([0, 0, 0]);
        expect((await preview('nonsense')).status).toBe(404);
        expect((await preview('toString')).status).toBe(404);
    });

    it('few places left: the number it goes out at, then the real places left', async () => {
        const subject = async () => (await preview('fewPlaces')).body.subject as string;
        await create();
        expect(await subject()).toBe('Only 400 places left for RWTW 2027');
        await change({ riderCap: 10 });
        await riders(7);
        expect(await subject()).toBe('Only 2 places left for RWTW 2027');
        await riders(2);
        expect(await subject()).toBe('Only 1 places left for RWTW 2027');
        // Full: it is not sent then.
        await riders(1);
        expect(await subject()).toBe('Only 2 places left for RWTW 2027');
        await change({ riderCap: null });
        expect(await subject()).toBe('Ride With The Warriors 2027');
    });

    it('thank you: not before the ride day is over, or without a date', async () => {
        await create();
        await riders(1, { email: 'r1@example.com' });
        for (const date of [ahead(30 * DAY), new Date(new Date().toISOString().slice(0, 10)), null]) {
            await change({ date });
            const res = await send();
            expect([res.status, res.body.error.code]).toEqual([409, 'RIDE_NOT_OVER']);
        }
        expect(await written()).toEqual([0, 0, 0]);
        expect((await prisma.event.findUniqueOrThrow({ where: { year: YEAR } })).thanksSentAt).toBeNull();
    });

    it('thank you: queued for the confirmed riders, once', async () => {
        await create(OVER);
        await people(2);
        await riders(1, { email: 'r1@example.com', phoneNumber: '0722000001' });
        await riders(1, { email: 'r2@example.com' });
        const res = await send('');
        expect([res.status, res.body]).toEqual([200, { emails: 2, sms: 1 }]);
        expect(await prisma.notification.count({ where: { dedupeKey: { startsWith: 'announce:2027:thanks:' } } })).toBe(3);
        const again = await send();
        expect([again.status, again.body.error.code]).toEqual([409, 'ALREADY_SENT']);
        expect(await prisma.notification.count()).toBe(3);
        expect((await list()).body.items[2].sentAt).toEqual(expect.any(String));
    });

    it('thank you: nothing is queued while messages are off', async () => {
        await create(OVER);
        await riders(1, { email: 'r1@example.com' });
        vi.stubEnv('MESSAGING_DISABLED', 'true');
        const res = await send();
        expect([res.status, res.body.error.code]).toEqual([409, 'MESSAGING_OFF']);
        expect(await written()).toEqual([0, 0, 0]);
    });

    it('only "thanks" can be sent', async () => {
        await create(OVER);
        const boss = (await adminWith('super_admin')).headers;
        for (const kind of ['opening', 'fewPlaces', 'lastWeek']) {
            expect((await request.post(`${BASE}/${kind}/send?year=${YEAR}`).set(boss)).status).toBe(404);
        }
        expect(await written()).toEqual([0, 0, 0]);
    });

    it('needs Messages; a viewer may look but not send', async () => {
        await create(OVER);
        await riders(1, { email: 'r1@example.com' });
        const { headers: other } = await adminWith('admin', ['registrations', 'money', 'events']);
        for (const res of [await list(undefined, other), await request.get(`${BASE}/thanks/preview`).set(other), await send(undefined, other)]) {
            expect(res.status).toBe(403);
        }
        const { headers: viewer } = await adminWith('viewer', ['messages']);
        expect((await list(undefined, viewer)).status).toBe(200);
        expect((await request.get(`${BASE}/thanks/preview`).set(viewer)).status).toBe(200);
        expect((await send(undefined, viewer)).status).toBe(403);
        expect((await request.get(BASE)).status).toBe(401);
        expect(await written()).toEqual([0, 0, 0]);
    });

    it('the switch is part of the event and needs Events and pricing; a new event starts off', async () => {
        const { headers: events } = await adminWith('admin', ['events']);
        const refused = await request.post('/api/v1/admin/events').set(events).send({ year: YEAR, announcementsOn: true });
        expect(refused.status).toBe(400);
        const made = await request.post('/api/v1/admin/events').set(events).send({ year: YEAR });
        expect(made.body.event.announcementsOn).toBe(false);

        const patch = (as: Record<string, string>) => request.patch(`/api/v1/admin/events/${YEAR}`).set(as).send({ announcementsOn: true });
        expect((await patch(headers)).status).toBe(403);
        expect((await patch(events)).body.event.announcementsOn).toBe(true);
        expect((await request.get('/api/v1/admin/events').set(events)).body.events[0].announcementsOn).toBe(true);
        expect(JSON.stringify((await request.get('/api/v1/events/current')).body)).not.toContain('announcementsOn');
    });

    it('every change an admin makes to the event starts the 15 minute wait again', async () => {
        const { headers: events } = await adminWith('admin', ['events']);
        const old = new Date('2026-01-01T00:00:00Z');
        await create({ updatedAt: old });
        const url = `/api/v1/admin/events/${YEAR}`;
        for (const save of [() => request.patch(url).set(events).send({ riderCap: 350 }), () => request.post(`${url}/registration/close`).set(events)]) {
            await change({ updatedAt: old });
            expect((await save()).status).toBe(200);
            const { updatedAt } = await prisma.event.findUniqueOrThrow({ where: { year: YEAR } });
            expect(Math.abs(Date.now() - updatedAt.getTime())).toBeLessThan(60_000);
        }
    });

    it('ready to open says when it is too late for the opening message', async () => {
        const { headers: events } = await adminWith('admin', ['events']);
        const line = async () => ((await request.get(`/api/v1/admin/events/${YEAR}/readiness`).set(events)).body.checks as { key: string }[]).find(c => c.key === 'announcements');
        const goes = { key: 'announcements', ok: true, message: 'The opening-day message goes out by itself.' };
        await create({ date: ahead(30 * DAY), announcementsOn: true, registrationOpensAt: ahead(-3 * DAY + 60_000) });
        expect(await line()).toEqual(goes);
        await change({ registrationOpensAt: ahead(-3 * DAY - 1000) });
        const late = { key: 'announcements', ok: false, message: 'Registration opened more than 3 days ago, so the opening-day message will not go out.' };
        expect(await line()).toEqual(late);
        // Turning it on would not help any more.
        await change({ announcementsOn: false });
        expect(await line()).toEqual(late);
        await change({ announcementsOn: true, date: ahead(-2 * DAY) });
        expect(await line()).toEqual({ ...late, message: 'The ride is over, so the opening-day message will not go out.' });
        // Closed: opening it again starts the 3 days again.
        await change({ date: ahead(30 * DAY), registrationClosesAt: ahead(-1000) });
        expect(await line()).toEqual(goes);
        await change({ openingSentAt: ahead(-2 * DAY) });
        expect(await line()).toEqual({ key: 'announcements', ok: true, message: 'The opening-day message has started going out.' });
    });

    it('ready to open says whether the opening message goes by itself, for 2027 only', async () => {
        const { headers: events } = await adminWith('admin', ['events']);
        const check = async (year = YEAR) => {
            const { body } = await request.get(`/api/v1/admin/events/${year}/readiness`).set(events);
            return { ready: body.ready as boolean, line: (body.checks as { key: string }[]).find(c => c.key === 'announcements') };
        };
        await create({ date: ahead(30 * DAY), registrationOpensAt: ahead(DAY) });
        const off = { key: 'announcements', ok: false, message: 'The opening-day message is switched off. Turn on announcements to send it.' };
        const on = { key: 'announcements', ok: true, message: 'The opening-day message goes out by itself.' };
        expect(await check()).toEqual({ ready: false, line: off });
        await change({ announcementsOn: true });
        expect((await check()).line).toEqual(on);
        await change({ announcementsOn: false, openingSentAt: new Date() });
        expect((await check()).line).toEqual({ ...on, message: 'The opening-day message has started going out.' });
        expect((await check(2026)).line).toBeUndefined();
    });
});
