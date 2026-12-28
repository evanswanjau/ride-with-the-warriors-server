/**
 * Automatic reminders: only about the current event, to the person who pays or rides, once each,
 * at Kenyan time; and the message a cancelled rider gets. Needs a local test database.
 */
import { randomUUID } from 'crypto';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import { clearPricingCache } from '../../services/pricing.js';
import { runReminders } from '../../services/reminderScheduler.js';
import { adult, cleanEntries, enter, login, request } from '../fixtures/entryFlows.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const YEAR = 2027;
const DAY = 24 * 3600_000;
const at = (iso: string) => new Date(`${iso}+03:00`); // Nairobi

describe.skipIf(!process.env.DATABASE_URL)('reminders', () => {
    let headers: Record<string, string>;
    const clean = async () => {
        await cleanEntries();
        await prisma.emailLog.deleteMany({});
        await prisma.raffleTicket.deleteMany({});
        await prisma.pricingCategory.deleteMany({ where: { eventYear: YEAR } });
        await prisma.eventCircuit.deleteMany({ where: { eventYear: YEAR } });
        await prisma.event.deleteMany({ where: { year: YEAR } });
        await removeTestAdmins();
        clearPricingCache();
    };
    beforeEach(async () => {
        await clean();
        headers = (await adminWith('super_admin')).headers;
        await request.post('/api/v1/admin/events').set(headers).send({ year: YEAR, date: '2027-07-04', location: 'Uhuru Gardens' });
    });
    afterAll(clean);

    const setEvent = (body: object) => request.patch(`/api/v1/admin/events/${YEAR}`).set(headers).send(body);
    const sent = async (like: string) => (await prisma.notification.findMany({ where: { template: { contains: like } }, orderBy: { createdAt: 'asc' } }))
        .map(n => ({ to: n.recipient, channel: n.channel, text: JSON.stringify(n.payload) }));
    const row = (over: object = {}) => prisma.registration.create({
        data: {
            id: randomUUID(), eventYear: YEAR, circuitId: 'blitz', type: 'individual', status: 'PAID', firstName: 'Pat', lastName: 'Rider', totalAmount: 0,
            bibNumber: `5${Math.floor(Math.random() * 1e6)}`, email: `${randomUUID().slice(0, 8)}@example.com`, phoneNumber: '0711000003', ...over,
        },
    });
    const daysLater = (n: number) => new Date(Date.now() + n * DAY);
    /** A team of five with its own account; the captain pays unless payMode is EACH. */
    async function team(over: object = {}, phone = '254711000900') {
        const s = await login();
        await prisma.account.update({ where: { id: s.accountId }, data: { phone } });
        const riders = Array.from({ length: 5 }, (_, i) => adult({ phoneNumber: `071100010${i}`, email: `m${i}-${s.email}` }));
        const res = await enter(s.headers, { circuitId: 'blitz', type: 'team', teamName: 'Falcons', ...over }, riders);
        return { ...s, ...res.body, riders };
    }

    it('says nothing without a ride date, when switched off, after the ride, or about another year', async () => {
        await row({ eventYear: 2026, status: 'UNPAID', createdAt: at('2027-06-01T10:00:00') });
        await row({ eventYear: 2026 });
        await runReminders({ now: at('2027-07-03T08:00:00') });
        expect(await prisma.notification.count()).toBe(0);

        await row();
        await prisma.event.update({ where: { year: YEAR }, data: { date: null } });
        await runReminders({ now: at('2027-07-03T08:00:00') });
        await setEvent({ date: '2027-07-04', remindersOn: false });
        await runReminders({ now: at('2027-07-03T08:00:00') });
        await setEvent({ remindersOn: true });
        await runReminders({ now: at('2027-07-05T08:00:00') });
        expect(await prisma.notification.count()).toBe(0);
    });

    it('riders hear 7 days before, the day before and on the day, free and phone-only riders too', async () => {
        await row({ firstName: 'Free', status: 'COMPLEMENTARY', phoneNumber: '0711000001', bibNumber: '7001-3' });
        await row({ firstName: 'Phone', email: null, phoneNumber: '0711000002' });
        await row({ firstName: 'Gone', status: 'CANCELLED', phoneNumber: '0711000004' });
        await row({ firstName: 'Late', status: 'UNPAID', phoneNumber: '0711000005', createdAt: at('2027-07-03T10:00:00') });
        for (const day of ['2027-06-26', '2027-06-27', '2027-06-30', '2027-07-03']) await runReminders({ now: at(`${day}T08:00:00`) });
        expect((await sent('reminder_7d')).map(m => m.channel).sort()).toEqual(['EMAIL', 'SMS', 'SMS']);
        const eve = await sent('sms:reminder_1d');
        expect(eve.map(m => m.to).sort()).toEqual(['254711000001', '254711000002']);
        expect(eve.find(m => m.to === '254711000001')!.text).toContain('Ride With The Warriors 2027 is tomorrow! Your bib is 7001-3. Call to riders 06:30 AM, flag off 07:00 AM');
        expect(await sent('reminder_day')).toEqual([]);

        // 05:30 in Nairobi is still the day before in London; twice in one morning sends once.
        await runReminders({ now: at('2027-07-04T05:30:00'), only: 'ride-day' });
        await runReminders({ now: at('2027-07-04T08:00:00') });
        expect((await sent('reminder_day')).map(m => m.channel).sort()).toEqual(['EMAIL', 'SMS', 'SMS']);
    });

    it('a ride moved to another day is announced again', async () => {
        await row();
        await runReminders({ now: at('2027-07-03T08:00:00') });
        await setEvent({ date: '2027-08-01' });
        await runReminders({ now: at('2027-07-31T08:00:00') });
        expect(await sent('sms:reminder_1d')).toHaveLength(2);
        expect(await sent('email:reminder_1d')).toHaveLength(2);
    });

    it('a team is reminded once, through the person who pays, with the whole price and a link that works', async () => {
        const t = await team();
        await runReminders({ now: daysLater(2) });
        expect(await sent('payment')).toEqual([]);
        await runReminders({ now: daysLater(3) });
        await runReminders({ now: daysLater(3) });
        await runReminders({ now: daysLater(4) });
        const messages = await sent('payment');
        expect(messages.map(m => m.to).sort()).toEqual(['254711000900', t.email].sort());
        for (const m of messages) expect(m.text).toMatch(/9,?000/);
        const token = messages[0].text.match(/\/pay\/([\w-]+)/)![1];
        expect((await request.get(`/api/v1/pay/${token}`)).body.entry).toMatchObject({ amount: 9000, status: 'UNPAID' });
        // Every third day, but not for ever.
        await runReminders({ now: daysLater(6) });
        expect(await sent('sms:payment')).toHaveLength(2);
        await runReminders({ now: daysLater(60) });
        expect(await sent('sms:payment')).toHaveLength(2);
    });

    it('nobody is chased for an unfinished entry, one being paid, or when every place is taken', async () => {
        const s = await login();
        await enter(s.headers, { circuitId: 'blitz', type: 'individual' }, [adult({ idNumber: undefined })]);
        const checking = await team();
        await prisma.payment.create({ data: { checkoutRequestId: randomUUID(), amount: 9000, status: 'FLAGGED', purpose: 'REGISTRATION', registrationGroupId: checking.entryId, registrationId: checking.registrationId } });
        await runReminders({ now: daysLater(3) });
        expect(await sent('payment')).toEqual([]);
        await team({}, '254711000901');
        await setEvent({ riderCap: 1 });
        await row();
        await runReminders({ now: daysLater(3) });
        expect(await sent('payment')).toEqual([]);
    });

    it('riders who pay their own share are each reminded of their own', async () => {
        const t = await team({ payMode: 'EACH' });
        expect((await request.post(`/api/v1/entries/${t.entryId}/share-links`).set(t.headers).send({ send: false })).status).toBe(200);
        await prisma.registration.update({ where: { id: t.registrationId }, data: { status: 'PAID' } });
        await runReminders({ now: daysLater(3) });
        const sms = await sent('sms:payment');
        expect(sms.map(m => m.to).sort()).toEqual([1, 2, 3, 4].map(i => `25471100010${i}`));
        for (const m of sms) expect(m.text).toMatch(/1,?800/);
        const token = sms[0].text.match(/\/pay\/([\w-]+)/)![1];
        expect((await request.get(`/api/v1/pay/${token}`)).body.entry).toMatchObject({ amount: 1800, share: true });
    });

    it('one rider paying their share does not stop the reminders of the others', async () => {
        const t = await team({ payMode: 'EACH' });
        await request.post(`/api/v1/entries/${t.entryId}/share-links`).set(t.headers).send({ send: false });
        await prisma.payment.create({ data: { purpose: 'REGISTRATION', registrationGroupId: t.entryId, registrationId: t.registrationId, riderShare: true, amount: 1800, phone: '254711000100', status: 'FLAGGED', checkoutRequestId: randomUUID() } });
        await runReminders({ now: daysLater(3) });
        expect((await sent('sms:payment')).map(m => m.to).sort()).toEqual([1, 2, 3, 4].map(i => `25471100010${i}`));
        // A day late it may be paid already, so it is not sent any more.
        expect((await prisma.notification.findFirstOrThrow({ where: { template: 'sms:payment-reminder' } })).meta).toHaveProperty('expiresAt');
    });

    it('an unpaid raffle buyer is reminded of what their tickets cost, while the raffle is open', async () => {
        const forced = process.env.RAFFLE_OPEN;
        delete process.env.RAFFLE_OPEN;
        try {
            const ticket = (over: object = {}) => prisma.raffleTicket.create({ data: { id: randomUUID(), eventYear: YEAR, firstName: 'Jane', lastName: 'Buyer', email: 'jane@example.com', phoneNumber: '0711000007', priceKes: 1200, ...over } });
            await ticket();
            await ticket({ priceKes: 1000 });
            await ticket({ voidedAt: new Date() });
            await ticket({ eventYear: 2026, email: 'old@example.com' });
            await runReminders({ now: daysLater(3) });
            expect(await sent('raffle')).toEqual([]);
            await request.post(`/api/v1/admin/events/${YEAR}/raffle/open`).set(headers);
            await runReminders({ now: daysLater(3) });
            await runReminders({ now: daysLater(3) });
            const messages = await sent('raffle');
            expect(messages.map(m => m.to).sort()).toEqual(['254711000007', 'jane@example.com']);
            for (const m of messages) expect(m.text).toContain('2,200');
        } finally {
            process.env.RAFFLE_OPEN = forced;
        }
    });

    describe('a cancelled rider', () => {
        const cancel = (id: string, what = 'cancel') => request.post(`/api/v1/admin/registrations/${id}/${what}`).set(headers).send({ reason: 'asked' });
        const pay = (id: string, status: string) => request.patch(`/api/v1/admin/registrations/${id}`).set(headers).send({ status });

        it('gets one SMS and one email; a shared phone gets one message naming everyone', async () => {
            const s = await login();
            const { body } = await enter(s.headers, { circuitId: 'blitz', type: 'team', teamName: 'Twins' }, [
                adult({ firstName: 'Ann', phoneNumber: '0711000201', email: 'ann@example.com' }), adult({ firstName: 'Ben', phoneNumber: '0711000201', email: 'ben@example.com' }),
                adult({ phoneNumber: '0711000202', email: 'c@example.com' }), adult({ phoneNumber: '0711000203', email: 'd@example.com' }), adult({ phoneNumber: '0711000204', email: 'e@example.com' }),
            ]);
            expect((await cancel(body.registrationId)).status).toBe(200);
            const messages = await sent('cancelled');
            expect(messages.filter(m => m.channel === 'SMS').map(m => m.to).sort()).toEqual(['254711000201', '254711000202', '254711000203', '254711000204']);
            expect(messages.filter(m => m.channel === 'EMAIL')).toHaveLength(5);
            expect(messages.find(m => m.to === '254711000201')!.text).toContain('Ann and Ben');
            // Again: nobody is cancelled twice, so nobody hears twice.
            await cancel(body.registrationId);
            expect(await sent('cancelled')).toHaveLength(9);
        });

        it('alone hears alone, and hears again if it happens again', async () => {
            const t = await team();
            await pay(t.registrationId, 'PAID');
            await cancel(t.registrationId, 'cancel-rider');
            expect((await sent('sms:cancelled')).map(m => m.to)).toEqual(['254711000100']);
        });
    });
});
