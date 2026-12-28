/**
 * Money that could not do its job is shown to admins, money outside the prompts can be recorded,
 * and the totals say what was received, given back and left.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'crypto';

vi.mock('../../services/dtbService.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../services/dtbService.js')>(),
    dtbService: { initiateStkPush: vi.fn(async (d: { reference: string }) => ({ success: true, transactionReference: d.reference })), queryTransactionStatus: vi.fn(async () => ({ state: 'UNSUPPORTED', reason: 'off' })) },
}));

import { prisma } from '../../storage/prisma.js';
import { syncRiderModel } from '../../services/backfills/riderModel.js';
import { beginAttempt, recordAttempt, settlePayment } from '../../services/payments.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';
import { callback, cleanEntries, login, PHONE, request } from '../fixtures/entryFlows.js';

const YEAR = 2026;
let seq = 0;
const code = () => `T${String(Date.now()).slice(-6)}${String(seq++).padStart(3, '0')}`;

describe.skipIf(!process.env.DATABASE_URL)('money to sort out', () => {
    let s: Awaited<ReturnType<typeof login>>;
    let admin: Record<string, string>;

    async function entry(riders = 1, over: Record<string, unknown> = {}) {
        const groupId = randomUUID().slice(0, 9);
        const ids = Array.from({ length: riders }, () => randomUUID());
        for (const [i, id] of ids.entries()) {
            await prisma.registration.create({ data: {
                id, eventYear: YEAR, circuitId: riders > 1 ? 'family' : 'recon', type: riders > 1 ? 'family' : 'individual', status: 'UNPAID', firstName: `R${i}`, lastName: 'Payer', phoneNumber: PHONE, email: `r${i}@example.com`,
                dob: '1990-01-01', gender: 'male', groupId, category: 'Individual', totalAmount: 2000, accountId: s.accountId, position: i, ...over,
            } });
        }
        await syncRiderModel(ids);
        return { ids, id: ids[0], entryId: (await prisma.registration.findUniqueOrThrow({ where: { id: ids[0] } })).registrationGroupId! };
    }
    const attempt = (e: { id: string; entryId: string }, amount: number) =>
        recordAttempt({ purpose: 'REGISTRATION', entryId: e.entryId, registrationId: e.id }, `ref-${randomUUID()}`, amount, PHONE);
    const rider = (id: string) => prisma.registration.findUniqueOrThrow({ where: { id } });
    const payment = (id: string) => prisma.payment.findUniqueOrThrow({ where: { id } });
    const get = async (path: string) => (await request.get(`/api/v1/admin/${path}`).set(admin)).body;
    const post = (path: string, body: object) => request.post(`/api/v1/admin/${path}`).set(admin).send(body);
    async function tickets(n: number, over: Record<string, unknown> = {}) {
        const out = [];
        for (let i = 0; i < n; i++) out.push(await prisma.raffleTicket.create({ data: { id: randomUUID(), eventYear: YEAR, priceKes: 1000, firstName: 'Tick', lastName: 'Et', email: 't@example.com', phoneNumber: PHONE, status: 'UNPAID', ...over } }));
        return out.map(t => t.id);
    }

    const clean = async () => {
        await prisma.unmatchedCallback.deleteMany({});
        await prisma.paymentFlag.deleteMany({});
        await prisma.refundNote.deleteMany({});
        await cleanEntries();
        await prisma.raffleTicket.deleteMany({});
        await prisma.donation.deleteMany({});
        await removeTestAdmins();
    };
    beforeEach(async () => {
        await clean();
        s = await login();
        admin = (await adminWith('super_admin')).headers;
    });
    afterAll(clean);

    describe('is shown', () => {
        it('paid twice', async () => {
            const e = await entry();
            const [a, b] = [await attempt(e, 2000), await attempt(e, 2000)];
            await callback(a.checkoutRequestId!, 'success');
            await callback(b.checkoutRequestId!, 'success');
            expect((await payment(a.id)).problem).toBeNull();
            expect((await payment(b.id)).problem).toBe('DUPLICATE');
            const list = await get(`payments?year=${YEAR}&problem=ALL`);
            expect(list.payments.map((p: { id: string }) => p.id)).toEqual([b.id]);
            expect(list.payments[0]).toMatchObject({ problem: 'DUPLICATE', reason: 'Paid twice' });
            // Counted with "does not match", the group the admin pages already have.
            expect(list.problems.FLAGGED).toBe(1);
            expect((await get(`dashboard?year=${YEAR}`)).paymentProblems.find((p: { kind: string }) => p.kind === 'FLAGGED').count).toBe(1);
        });

        it('the same callback twice is not "paid twice"', async () => {
            const p = await attempt(await entry(), 2000);
            await callback(p.checkoutRequestId!, 'success');
            await callback(p.checkoutRequestId!, 'success');
            expect((await payment(p.id)).problem).toBeNull();
        });

        it('paid after the entry was cancelled', async () => {
            const e = await entry();
            const p = await attempt(e, 2000);
            await post(`registrations/${e.id}/cancel`, { reason: 'Asked to' });
            await callback(p.checkoutRequestId!, 'success');
            expect((await payment(p.id)).problem).toBe('CANCELLED');
            expect((await rider(e.id)).status).toBe('CANCELLED');
        });

        it('paid for something deleted, still in its year', async () => {
            const gift = await prisma.donation.create({ data: { amount: 500, eventYear: YEAR } });
            const p = await recordAttempt({ purpose: 'DONATION', donationId: gift.id }, `ref-${randomUUID()}`, 500, PHONE);
            await prisma.donation.delete({ where: { id: gift.id } });
            await callback(p.checkoutRequestId!, 'success');
            expect(await payment(p.id)).toMatchObject({ problem: 'NO_ITEM', eventYear: YEAR });
            expect((await get(`payments?year=${YEAR}&problem=ALL`)).payments).toHaveLength(1);
        });

        it('an old lower amount does not pay a dearer entry; an admin may accept it', async () => {
            const e = await entry();
            const p = await attempt(e, 1500);
            await callback(p.checkoutRequestId!, 'success');
            expect((await payment(p.id)).problem).toBe('SHORT');
            expect((await rider(e.id)).status).toBe('UNPAID');
            // The rider is not asked again while it is looked at.
            const again = await request.post('/api/v1/registrations/pay/stk-push').set(s.headers).send({ registrationId: e.id, phoneNumber: PHONE });
            expect(again.body.error.code).toBe('PAYMENT_BEING_CHECKED');
            expect((await post(`payments/${p.id}/problem`, { action: 'ok', note: 'Old price' })).status).toBe(200);
            expect((await rider(e.id)).bibNumber).toBeTruthy();
            expect((await get(`payments?year=${YEAR}&problem=ALL`)).payments).toHaveLength(0);
        });

        it('too much money pays the entry and is shown', async () => {
            const e = await entry();
            const p = await attempt(e, 2500);
            await callback(p.checkoutRequestId!, 'success');
            expect((await rider(e.id)).status).toBe('PAID');
            expect((await payment(p.id)).problem).toBe('EXTRA');
        });

        it('money for an unknown reference', async () => {
            await settlePayment({ ref: 'nobody-knows', success: true, receipt: 'UNKNOWN001', amount: 2000, phone: PHONE });
            const { unmatched } = await get('payments/unmatched');
            expect(unmatched).toHaveLength(1);
            expect(unmatched[0]).toMatchObject({ reference: 'nobody-knows', receipt: 'UNKNOWN001', amountKes: 2000 });
        });
    });

    describe('is settled', () => {
        it('match by M-Pesa code pays the entry, once', async () => {
            const [e, other] = [await entry(), await entry()];
            const lost = await attempt(e, 2000);
            await settlePayment({ ref: 'lost', success: true, receipt: 'ABCDE12345', amount: 2000 });
            const res = await post('payments/match', { registrationId: e.id, mpesaCode: 'abcde12345', amountKes: 2000, note: 'Rider sent the message' });
            expect(res.status).toBe(409); // a prompt went out moments ago: wait for it
            await prisma.payment.update({ where: { id: lost.id }, data: { createdAt: new Date(Date.now() - 300_000) } });
            const done = await post('payments/match', { registrationId: e.id, mpesaCode: 'abcde12345', amountKes: 2000, note: 'Rider sent the message' });
            expect(done.status).toBe(201);
            expect(done.body.payment).toMatchObject({ status: 'PAID', mpesaReceiptNumber: 'ABCDE12345', method: 'MPESA' });
            expect((await rider(e.id)).bibNumber).toBeTruthy();
            expect((await get('payments/unmatched')).unmatched).toHaveLength(0);
            const twice = await post('payments/match', { registrationId: other.id, mpesaCode: 'ABCDE12345', amountKes: 2000, note: 'Again' });
            expect(twice.body.error.code).toBe('CODE_USED');
            // The bank's own answer for it, much later, is the same money.
            await settlePayment({ ref: lost.checkoutRequestId!, success: true, receipt: 'ABCDE12345' });
            expect((await get(`payments?year=${YEAR}&problem=ALL`)).payments).toHaveLength(0);
            expect((await get(`payments?year=${YEAR}`)).totals.paidKes).toBe(2000);
        });

        it('cash and bank money is a payment', async () => {
            const e = await entry();
            const [ticket] = await tickets(1);
            const gift = await prisma.donation.create({ data: { amount: 300, eventYear: YEAR } });
            for (const body of [{ registrationId: e.id, amountKes: 2000 }, { raffleTicketIds: [ticket], amountKes: 1000 }, { donationId: gift.id, amountKes: 300 }]) {
                expect((await post('payments/record', { ...body, method: 'CASH', note: 'At the office' })).status).toBe(201);
            }
            expect((await get(`payments?year=${YEAR}`)).totals.paidKes).toBe(3300);
            expect((await prisma.raffleTicket.findUniqueOrThrow({ where: { id: ticket } })).ticketNumber).toBeTruthy();
            expect((await post('payments/record', { registrationId: e.id, amountKes: 2000, method: 'CASH', note: 'Again' })).body.error.code).toBe('ALREADY_PAID');
        });

        it('two admins record the same cash at once: one payment', async () => {
            const e = await entry();
            const both = await Promise.all([1, 2].map(() => post('payments/record', { registrationId: e.id, amountKes: 2000, method: 'CASH', note: 'Desk' })));
            expect(both.map(r => r.status).sort()).toEqual([201, 409]);
        });

        it('money that settles while another try is being checked is never missed', async () => {
            const DESK = { method: 'CASH', recordedBy: 'desk', receipt: null, note: '' };
            const slips: string[] = [];
            for (let round = 0; round < 40; round++) {
                const e = await entry();
                const target = { purpose: 'REGISTRATION' as const, entryId: e.entryId, registrationId: e.id };
                const first = await beginAttempt(target, `first-${e.id}`, 2000, null, new Date(), DESK);
                expect(typeof first).toBe('object');
                // The answer to the first prompt arrives while more tries for the same entry are checked.
                const [, ...tries] = await Promise.all([
                    prisma.payment.updateMany({ where: { checkoutRequestId: `first-${e.id}` }, data: { status: 'PAID' } }),
                    ...[1, 2, 3, 4].map(n => beginAttempt(target, `again-${n}-${e.id}`, 2000, null, new Date(), DESK)),
                ]);
                slips.push(...tries.filter(t => typeof t === 'object').map(() => `round ${round}`));
            }
            expect(slips).toEqual([]);
        }, 30_000);

        it('accepting a short payment records what came in', async () => {
            const e = await entry();
            const p = await attempt(e, 2000);
            await settlePayment({ ref: p.checkoutRequestId!, success: true, receipt: 'SHORT00001', amount: 1500 });
            expect((await post(`payments/${p.id}/resolve`, { action: 'accept' })).status).toBe(200);
            expect(await payment(p.id)).toMatchObject({ amount: 1500, askedKes: 2000, problem: null });
            expect((await rider(e.id)).status).toBe('PAID');
            expect((await get(`payments?year=${YEAR}`)).totals.paidKes).toBe(1500);
        });

        it('money given back lowers the totals', async () => {
            const e = await entry();
            const [a, b] = [await attempt(e, 2000), await attempt(e, 2000)];
            await callback(a.checkoutRequestId!, 'success');
            await callback(b.checkoutRequestId!, 'success');
            await post(`payments/${b.id}/problem`, { action: 'refunded', note: 'Sent back' });
            await post(`registrations/${e.id}/refund-notes`, { note: 'Half back', amountKes: 1000 });
            expect((await get(`payments?year=${YEAR}`)).totals).toMatchObject({ paidKes: 4000, refundedKes: 3000, netKes: 1000 });
            expect((await get(`dashboard?year=${YEAR}`)).money).toMatchObject({ amount: 4000, refundedKes: 3000, netKes: 1000 });
            expect((await post(`payments/${b.id}/problem`, { action: 'ok', note: 'Again' })).status).toBe(409);
        });
    });

    describe('entries marked by hand', () => {
        const mark = (id: string, status: string) => request.patch(`/api/v1/admin/registrations/${id}`).set(admin).send({ status });

        it('paid by hand is recorded as cash, and can be undone', async () => {
            const e = await entry();
            expect((await mark(e.id, 'PAID')).status).toBe(200);
            expect((await get(`payments?year=${YEAR}`)).totals.paidKes).toBe(2000);
            expect((await prisma.payment.findFirstOrThrow()).method).toBe('CASH');
            expect((await mark(e.id, 'UNPAID')).status).toBe(200);
            expect((await get(`payments?year=${YEAR}`)).totals.paidKes).toBe(0);
        });

        it('"not paid" is refused when M-Pesa money came in', async () => {
            const e = await entry();
            await callback((await attempt(e, 2000)).checkoutRequestId!, 'success');
            const res = await mark(e.id, 'UNPAID');
            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('HAS_PAYMENT');
            expect((await rider(e.id)).status).toBe('PAID');
        });

        it('paid to confirmed leaves an unpaid bike alone, and free records no money', async () => {
            const e = await entry();
            await callback((await attempt(e, 2000)).checkoutRequestId!, 'success');
            await prisma.bikeHire.create({ data: { registrationId: e.id, amount: 1500, eventYear: YEAR } });
            for (const status of ['CONFIRMED', 'COMPLEMENTARY']) await mark(e.id, status);
            expect((await prisma.bikeHire.findFirstOrThrow()).status).toBe('PENDING');
            await mark((await entry()).id, 'COMPLEMENTARY');
            expect(await prisma.payment.count()).toBe(1);
        });

        it('the rider who paid for a family cannot be moved out with the payment', async () => {
            const [a, b] = [await entry(2), await entry(2)];
            for (const e of [a, b]) await callback((await attempt(e, 4000)).checkoutRequestId!, 'success');
            const res = await post(`registrations/${a.id}/move`, { toRegistrationId: b.id, reason: 'Cousin' });
            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('MOVE_PAYER');
            expect((await post(`registrations/${a.ids[1]}/move`, { toRegistrationId: b.id, reason: 'Cousin' })).status).toBe(200);
            expect(await prisma.payment.count({ where: { registrationGroupId: a.entryId } })).toBe(1);
        });
    });

    describe('raffle', () => {
        const income = async () => (await get(`dashboard?year=${YEAR}`)).summary.raffle.revenue;

        it('income keeps the price each ticket was sold at', async () => {
            await tickets(2, { status: 'PAID' });
            await prisma.event.update({ where: { year: YEAR }, data: { rafflePrice: 1500 } });
            try {
                expect(await income()).toBe(2000);
                expect((await get(`raffle?year=${YEAR}`)).totals.paidKes).toBe(2000);
            } finally {
                await prisma.event.update({ where: { year: YEAR }, data: { rafflePrice: 1000 } });
            }
        });

        it('a removed paid ticket is void: its number is never given again', async () => {
            const [first, second] = await tickets(2);
            await request.patch(`/api/v1/admin/raffle/${first}`).set(admin).send({ status: 'PAID' });
            const { ticketNumber } = await prisma.raffleTicket.findUniqueOrThrow({ where: { id: first } });
            expect(ticketNumber).toBeTruthy();
            expect((await request.delete(`/api/v1/admin/raffle/${first}`).set(admin)).status).toBe(200);
            expect(await prisma.raffleTicket.findUniqueOrThrow({ where: { id: first } })).toMatchObject({ status: 'VOID', ticketNumber });
            const next = await request.patch(`/api/v1/admin/raffle/${second}`).set(admin).send({ status: 'PAID' });
            expect(next.body.ticket.ticketNumber).not.toBe(ticketNumber);
            expect(await income()).toBe(1000);
            // The money for the void ticket has to go back.
            expect((await get(`payments?year=${YEAR}&problem=ALL`)).payments).toHaveLength(1);
        });

        it('an unpaid ticket is deleted; a ticket paid through M-Pesa cannot be made unpaid', async () => {
            const [unpaid, paid] = await tickets(2);
            expect((await request.delete(`/api/v1/admin/raffle/${unpaid}`).set(admin)).status).toBe(200);
            expect(await prisma.raffleTicket.count({ where: { id: unpaid } })).toBe(0);
            const p = await recordAttempt({ purpose: 'RAFFLE', raffleTicketIds: [paid] }, `ref-${code()}`, 1000, PHONE);
            await callback(p.checkoutRequestId!, 'success');
            const res = await request.patch(`/api/v1/admin/raffle/${paid}`).set(admin).send({ status: 'UNPAID' });
            expect(res.body.error.code).toBe('HAS_PAYMENT');
        });

        it('a ticket marked paid by hand is recorded as cash', async () => {
            const [id] = await tickets(1);
            await request.patch(`/api/v1/admin/raffle/${id}`).set(admin).send({ status: 'PAID' });
            expect(await prisma.payment.findFirstOrThrow()).toMatchObject({ method: 'CASH', status: 'PAID', amount: 1000, purpose: 'RAFFLE' });
        });
    });
});
