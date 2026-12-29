/** What the last review of the back end fixes found (28 December 2026). Needs a local test database. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';

vi.mock('../../services/dtbService.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../services/dtbService.js')>(),
    dtbService: { initiateStkPush: vi.fn(async (d: { reference: string }) => ({ success: true, transactionReference: d.reference })), queryTransactionStatus: vi.fn(async () => ({ state: 'UNSUPPORTED', reason: 'off' })) },
}));

import { prisma } from '../../storage/prisma.js';
import { setBikeHireStatus } from '../../services/adminBikeHires.js';
import { addBike } from '../../services/registrations/entryBikes.js';
import { currentEvent } from '../../services/events.js';
import { retryAllFailed } from '../../services/outbox.js';
import { planMessage } from '../../services/bulkMessages.js';
import { cleanEntries, login, request } from '../fixtures/entryFlows.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const DAY = 24 * 3600_000;

describe.skipIf(!process.env.DATABASE_URL)('found by the last review', () => {
    let headers: Record<string, string>;
    const clean = async () => {
        await cleanEntries();
        await prisma.notification.deleteMany({});
        await prisma.raffleTicket.deleteMany({});
        await prisma.adminInvite.deleteMany({});
        await removeTestAdmins();
    };
    beforeEach(async () => { await clean(); headers = (await adminWith('super_admin')).headers; });
    afterEach(() => vi.restoreAllMocks());
    afterAll(clean);

    /** A paid team; `share`: every rider paid their own 2,000. */
    async function paidTeam(share: boolean, size = 2) {
        const s = await login();
        const entry = await prisma.registrationGroup.create({ data: { id: randomUUID(), eventYear: 2026, circuitId: 'recon', type: 'team', status: 'PAID', totalAmount: size * 2000, accountId: s.accountId, ...(share ? { payMode: 'EACH', splitStartedAt: new Date() } : {}) } });
        const riders = [];
        for (let i = 0; i < size; i++) {
            riders.push(await prisma.registration.create({ data: { id: randomUUID(), eventYear: 2026, circuitId: 'recon', type: 'team', status: 'PAID', firstName: `R${i}`, lastName: 'T', totalAmount: 2000, amountKes: 2000, registrationGroupId: entry.id, position: i, accountId: s.accountId } }));
        }
        const pay = (registrationId: string, amount: number, over: object = {}) => prisma.payment.create({ data: { purpose: 'REGISTRATION', registrationGroupId: entry.id, registrationId, amount, status: 'PAID', checkoutRequestId: randomUUID(), phone: '254700000001', riderShare: share, ...over } });
        const payments = share ? await Promise.all(riders.map(r => pay(r.id, 2000))) : [await pay(riders[0].id, size * 2000)];
        return { s, entry, riders, payments };
    }
    const openMoney = async () => (await prisma.payment.findMany({ where: { problem: 'CANCELLED', problemResolvedAt: null } })).map(p => p.registrationId);
    const act = (id: string, what: string, body: object = {}) => request.post(`/api/v1/admin/registrations/${id}/${what}`).set(headers).send({ reason: 'Asked', ...body });
    const refund = (id: string, amountKes: number) => request.post(`/api/v1/admin/registrations/${id}/refund-notes`).set(headers).send({ note: 'Sent back', amountKes });

    describe('a bad request or a database problem gets an answer', () => {
        it('ticket ids that are not text', async () => {
            const s = await login();
            const res = await request.post('/api/v1/raffle/pay/stk-push').set(s.headers).send({ ticketIds: [{}], phoneNumber: '0711000001' }).timeout(3000);
            expect(res.status).toBe(400);
        });
        it('the payment page when its lookup fails', async () => {
            const s = await login();
            // Postgres refuses a NUL character, so the query itself fails.
            expect((await request.get('/api/v1/registrations/%00').set(s.headers).timeout(3000)).status).toBeGreaterThanOrEqual(400);
        });
    });

    describe('a refund note', () => {
        it("closes that rider's money, not a team mate's", async () => {
            const { riders } = await paidTeam(true);
            await act(riders[0].id, 'cancel');
            expect(await openMoney()).toHaveLength(2);
            expect((await refund(riders[0].id, 2000)).status).toBe(201);
            expect(await openMoney()).toEqual([riders[1].id]);
        });
        it('closes it only once all of it went back', async () => {
            const { riders } = await paidTeam(false);
            await act(riders[0].id, 'cancel');
            await refund(riders[1].id, 100);
            expect(await openMoney()).toHaveLength(1);
            await refund(riders[1].id, 3900);
            expect(await openMoney()).toHaveLength(0);
        });
    });

    it('"retry failed" leaves old messages and ones that are too late alone', async () => {
        const failed = (dedupeKey: string, over: object = {}) => prisma.notification.create({ data: { channel: 'SMS', recipient: '254700000001', template: 'sms:x', payload: { message: 'x' }, status: 'FAILED', dedupeKey, ...over } });
        await failed('new');
        await failed('still-good', { meta: { expiresAt: new Date(Date.now() + DAY).toISOString() } });
        await failed('too-late', { meta: { expiresAt: new Date(Date.now() - 1000).toISOString() } });
        await failed('old', { createdAt: new Date(Date.now() - 8 * DAY) });
        expect(await retryAllFailed()).toBe(2);
        expect((await prisma.notification.findMany({ where: { status: 'PENDING' } })).map(n => n.dedupeKey).sort()).toEqual(['new', 'still-good']);
    });

    it('registration does not open without a rider limit', async () => {
        const event = await currentEvent();
        try {
            await prisma.event.update({ where: { year: event.year }, data: { date: new Date(Date.now() + 60 * DAY), riderCap: null } });
            const res = await request.post(`/api/v1/admin/events/${event.year}/registration/open`).set(headers);
            expect([res.status, res.body.error?.code]).toEqual([400, 'NO_RIDER_CAP']);
        } finally {
            await prisma.event.update({ where: { year: event.year }, data: { date: event.date, riderCap: event.riderCap } });
        }
    });

    describe('hire bikes', () => {
        it('booking again after a cancelled, paid hire keeps that payment on the bike', async () => {
            const { s, entry, riders } = await paidTeam(false);
            const hire = await prisma.bikeHire.create({ data: { registrationId: riders[0].id, eventYear: 2026, status: 'PAID', amount: 1500 } });
            const paid = await prisma.payment.create({ data: { purpose: 'BIKE_HIRE', bikeHireId: hire.id, registrationId: riders[0].id, registrationGroupId: entry.id, amount: 1500, status: 'PAID', checkoutRequestId: randomUUID(), phone: '254700000001' } });
            await setBikeHireStatus(hire.id, 'CANCELLED', 'a@example.com', true);
            const event = await currentEvent();
            const next = await addBike(riders[0].id, entry.id, false, event, s.accountId);
            expect(next.status).toBe('PENDING');
            expect((await prisma.payment.findUniqueOrThrow({ where: { id: paid.id } })).bikeHireId).toBe(next.id);
        });
        it('two admins marking one hire paid together record its cash once', async () => {
            const { riders } = await paidTeam(false);
            const hire = await prisma.bikeHire.create({ data: { registrationId: riders[0].id, eventYear: 2026, status: 'PENDING', amount: 1500 } });
            await Promise.all(['a@example.com', 'b@example.com', 'c@example.com'].map(by => setBikeHireStatus(hire.id, 'PAID', by, true)));
            expect(await prisma.payment.count({ where: { bikeHireId: hire.id, status: 'PAID' } })).toBe(1);
        });
    });

    it('a cancelled rider leaves room for a replacement', async () => {
        const full = await paidTeam(false, 5);
        const max = (await prisma.eventCircuit.findFirstOrThrow({ where: { eventYear: 2026, slug: 'recon' } })).teamMaxMembers!;
        for (let i = 5; i < max; i++) await prisma.registration.create({ data: { id: randomUUID(), eventYear: 2026, circuitId: 'recon', type: 'team', status: 'PAID', firstName: `R${i}`, lastName: 'T', totalAmount: 0, registrationGroupId: full.entry.id, position: i } });
        await prisma.registrationGroup.update({ where: { id: full.entry.id }, data: { entryType: 'TEAM' } });
        const other = await paidTeam(false, 3);
        const move = () => act(other.riders[2].id, 'move', { toRegistrationId: full.riders[0].id });
        expect((await move()).body.error?.code).toBe('MOVE_FULL');
        await act(full.riders[4].id, 'cancel-rider');
        expect((await move()).status).toBe(200);
    });

    it('a message to raffle buyers skips cancelled tickets', async () => {
        const ticket = (email: string, status: 'PAID' | 'VOID') => prisma.raffleTicket.create({ data: { id: randomUUID(), eventYear: 2026, firstName: 'B', lastName: 'B', email, status } });
        await ticket('kept@example.com', 'PAID');
        await ticket('gone@example.com', 'VOID');
        const plan = await planMessage({ mode: 'email', targetEntity: 'raffle', year: 2026, subject: 'Hi', message: 'Hello' } as never);
        expect(plan.emails.map(e => e.to)).toEqual(['kept@example.com']);
    });

    it('asking for a new password twice leaves the first link working, until one is used', async () => {
        const { admin } = await adminWith('admin');
        for (let i = 0; i < 2; i++) await request.post('/api/v1/admin/auth/forgot').send({ email: admin.email });
        const tokens = (await prisma.notification.findMany({ where: { template: 'email:admin-reset' }, orderBy: { createdAt: 'asc' } })).map(n => JSON.stringify(n.payload).match(/\/admin\/invite\/([\w-]+)/)![1]);
        const set = (token: string) => request.post(`/api/v1/admin/auth/invite/${token}`).send({ password: 'A-new-password-1' });
        expect(tokens).toHaveLength(2);
        expect((await set(tokens[0])).status).toBeLessThan(300);
        expect((await set(tokens[1])).status).toBe(410);
    });
});
