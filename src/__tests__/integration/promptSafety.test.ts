/**
 * Asking for money safely: the payment is saved before M-Pesa is asked, one prompt at a time, and
 * no second prompt while an answer is being checked. Then what happens to the bikes and places.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'crypto';

const dtb = vi.hoisted(() => ({
    mode: 'ok' as 'ok' | 'refuse' | 'silent',
    asked: [] as { reference: string; amount: number }[],
    paidAtBank: new Set<string>(),
}));
vi.mock('../../services/dtbService.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../services/dtbService.js')>(),
    dtbService: {
        initiateStkPush: vi.fn(async (d: { reference: string; amount: number }) => {
            dtb.asked.push({ reference: d.reference, amount: d.amount });
            await new Promise(r => setTimeout(r, 30));
            if (dtb.mode === 'refuse') return { success: false, message: 'Refused by the bank' };
            if (dtb.mode === 'silent') return { success: false, unclear: true, message: 'No answer' };
            return { success: true, transactionReference: d.reference, message: 'Prompt sent' };
        }),
        queryTransactionStatus: vi.fn(async (ref: string) => (dtb.paidAtBank.has(ref) ? { state: 'PAID', receipt: 'BANK123456' } : { state: 'UNSUPPORTED', reason: 'off' })),
    },
}));

import { prisma } from '../../storage/prisma.js';
import { syncRiderModel } from '../../services/backfills/riderModel.js';
import { finishPaidItems } from '../../services/payments.js';
import { callback, cleanEntries, login, PHONE, request } from '../fixtures/entryFlows.js';

const YEAR = 2026;
type Session = Awaited<ReturnType<typeof login>>;

async function entry(s: Session, over: Record<string, unknown> = {}, riders = 1) {
    const groupId = randomUUID().slice(0, 9);
    const ids = Array.from({ length: riders }, () => randomUUID());
    for (const [i, id] of ids.entries()) {
        await prisma.registration.create({ data: {
            id, eventYear: YEAR, circuitId: 'recon', type: riders > 1 ? 'team' : 'individual', status: 'UNPAID', firstName: `R${i}`, lastName: 'Tester', phoneNumber: PHONE,
            dob: '1990-01-01', gender: 'male', groupId, category: riders > 1 ? 'Recon Team' : 'Individual', totalAmount: i === 0 ? 2000 * riders : 0, accountId: s.accountId, position: i, ...over,
        } });
    }
    await syncRiderModel(ids);
    const group = (await prisma.registration.findUniqueOrThrow({ where: { id: ids[0] } })).registrationGroupId!;
    return { ids, id: ids[0], entryId: group };
}
const pay = (s: Session, id: string) => request.post("/api/v1/registrations/pay/stk-push").set(s.headers).send({ registrationId: id, phoneNumber: PHONE });
const age = (minutes: number) => prisma.$executeRaw`UPDATE "Payment" SET "createdAt" = "createdAt" - make_interval(mins => ${minutes}::int), "updatedAt" = "updatedAt" - make_interval(mins => ${minutes}::int)`;

describe.skipIf(!process.env.DATABASE_URL)('asking for a payment', () => {
    let s: Session;
    const clean = async () => {
        await prisma.paymentFlag.deleteMany({});
        await cleanEntries();
        await prisma.raffleTicket.deleteMany({});
        await prisma.donation.deleteMany({});
        await prisma.event.update({ where: { year: YEAR }, data: { bikeStock: null, riderCap: null } });
    };
    beforeEach(async () => {
        await clean();
        Object.assign(dtb, { mode: 'ok', asked: [], paidAtBank: new Set() });
        // The ride is still to come, as for a real current event.
        await prisma.event.update({ where: { year: YEAR }, data: { date: new Date(Date.now() + 60 * 86_400_000) } });
        s = await login();
    });
    afterAll(async () => {
        await clean();
        await prisma.event.update({ where: { year: YEAR }, data: { date: new Date('2026-07-05T00:00:00Z') } });
    });

    it('two taps at the same moment send one prompt', async () => {
        const { id } = await entry(s);
        const replies = await Promise.all([pay(s, id), pay(s, id), pay(s, id)]);
        expect(replies.map(r => r.status).sort()).toEqual([200, 409, 409]);
        expect(replies.find(r => r.status === 409)!.body.error.code).toBe('PAYMENT_IN_PROGRESS');
        expect(dtb.asked).toHaveLength(1);
        expect(await prisma.payment.count()).toBe(1);
    });

    it('the payment is saved with the reference the bank is given', async () => {
        const { id } = await entry(s);
        const res = await pay(s, id);
        expect(res.body.transactionReference).toBe(dtb.asked[0].reference);
        expect((await prisma.payment.findFirstOrThrow()).checkoutRequestId).toBe(dtb.asked[0].reference);
    });

    it('no answer from the bank: the payment waits, and a later "paid" settles it', async () => {
        dtb.mode = 'silent';
        const { id } = await entry(s);
        const res = await pay(s, id);
        expect(res.status).toBe(200);
        const p = await prisma.payment.findFirstOrThrow();
        expect(p.status).toBe('PENDING');
        await callback(p.checkoutRequestId!, 'success');
        const rider = await prisma.registration.findUniqueOrThrow({ where: { id } });
        expect(rider.status).toBe('PAID');
        expect(rider.bibNumber).toBeTruthy();
    });

    it('a clear refusal is kept as a failed payment for tickets and donations too', async () => {
        dtb.mode = 'refuse';
        const bought = await request.post('/api/v1/raffle').set(s.headers).send({ idNumber: '30111222', quantity: 1, phoneNumber: PHONE });
        const raffle = await request.post('/api/v1/raffle/pay/stk-push').set(s.headers).send({ ticketIds: bought.body.ticketIds, phoneNumber: PHONE });
        expect(raffle.status).toBe(500);
        const gift = await request.post('/api/v1/donations').set(s.headers).send({ amount: 100, phone: PHONE });
        await request.post('/api/v1/donations/pay/stk-push').set(s.headers).send({ donationId: gift.body.donationId, phoneNumber: PHONE });
        const rows = await prisma.payment.findMany({ orderBy: { createdAt: 'asc' } });
        expect(rows.map(p => [p.purpose, p.status, p.failureReason])).toEqual([['RAFFLE', 'FAILED', 'Refused by the bank'], ['DONATION', 'FAILED', 'Refused by the bank']]);
    });

    it('a payment that is being checked stops a second one', async () => {
        const { id } = await entry(s);
        await pay(s, id);
        await prisma.payment.updateMany({ data: { status: 'FLAGGED' } });
        await age(10);
        const again = await pay(s, id);
        expect(again.status).toBe(409);
        expect(again.body.error.code).toBe('PAYMENT_BEING_CHECKED');
        expect(dtb.asked).toHaveLength(1);
    });

    it('after a prompt nobody answered, the rider can try again in two minutes', async () => {
        const { id } = await entry(s);
        await pay(s, id);
        await age(2);
        expect((await pay(s, id)).status).toBe(200);
        expect(dtb.asked).toHaveLength(2);
    });

    it('a new try first asks the bank about the old one, so nobody pays twice', async () => {
        const { id } = await entry(s);
        await pay(s, id);
        dtb.paidAtBank.add(dtb.asked[0].reference);
        await age(2);
        const again = await pay(s, id);
        expect(again.body.error.code).toBe('ALREADY_PAID');
        expect(dtb.asked).toHaveLength(1);
        expect((await prisma.registration.findUniqueOrThrow({ where: { id } })).status).toBe('PAID');
    });

    it('a bike paid by one rider of a share team pays for nobody else', async () => {
        const { ids, entryId } = await entry(s, {}, 3);
        await prisma.registrationGroup.update({ where: { id: entryId }, data: { payMode: 'EACH', splitStartedAt: new Date() } });
        await prisma.registration.update({ where: { id: ids[0] }, data: { status: 'PAID' } });
        const hire = await prisma.bikeHire.create({ data: { registrationId: ids[0], amount: 1500, eventYear: YEAR, accountId: s.accountId } });
        await prisma.payment.create({ data: { purpose: 'BIKE_HIRE', bikeHireId: hire.id, registrationId: ids[0], amount: 1500, status: 'PAID' } });
        await age(5);
        await finishPaidItems();
        const rows = await prisma.registration.findMany({ where: { registrationGroupId: entryId }, orderBy: { position: 'asc' } });
        expect(rows.map(r => r.status)).toEqual(['PAID', 'UNPAID', 'UNPAID']);
        expect((await prisma.bikeHire.findUniqueOrThrow({ where: { id: hire.id } })).status).toBe('PAID');
    });

    it('tickets and gifts that were paid but left half done are finished', async () => {
        const ticket = await prisma.raffleTicket.create({ data: { id: randomUUID(), eventYear: YEAR, firstName: 'T', lastName: 'B', email: 't@example.com', status: 'PAID' } });
        await prisma.payment.create({ data: { purpose: 'RAFFLE', raffleTicketIds: [ticket.id], amount: 1000, status: 'PAID', checkoutRequestId: 'half-raffle' } });
        await prisma.raffleTicket.update({ where: { id: ticket.id }, data: { checkoutRequestId: 'half-raffle' } });
        const gift = await prisma.donation.create({ data: { amount: 100, eventYear: YEAR } });
        await prisma.payment.create({ data: { purpose: 'DONATION', donationId: gift.id, amount: 100, status: 'PAID' } });
        await age(5);
        expect(await finishPaidItems()).toBe(2);
        expect((await prisma.raffleTicket.findUniqueOrThrow({ where: { id: ticket.id } })).ticketNumber).toBeTruthy();
        expect((await prisma.donation.findUniqueOrThrow({ where: { id: gift.id } })).status).toBe('PAID');
    });

    it('the last hire bike goes to one of two riders paying together', async () => {
        await prisma.event.update({ where: { year: YEAR }, data: { bikeStock: 1 } });
        const [a, b] = [await entry(s, { status: 'PAID' }), await entry(s, { status: 'PAID' })];
        await prisma.registrationGroup.updateMany({ data: { status: 'PAID' } });
        const hires = [];
        for (const e of [a, b]) hires.push(await prisma.bikeHire.create({ data: { registrationId: e.id, amount: 1500, eventYear: YEAR, accountId: s.accountId } }));
        const replies = await Promise.all(hires.map(h => request.post(`/api/v1/me/bike-hire/${h.id}/pay`).set(s.headers).send({ phoneNumber: PHONE })));
        expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
        expect(replies.find(r => r.status === 409)!.body.error.code).toBe('BIKES_SOLD_OUT');
    });

    it('an unpaid entry with a bike does not hold the bike', async () => {
        await prisma.event.update({ where: { year: YEAR }, data: { bikeStock: 1 } });
        const waiting = await entry(s);
        await prisma.bikeHire.create({ data: { registrationId: waiting.id, amount: 1500, eventYear: YEAR, accountId: s.accountId } });
        const paid = await entry(s, { status: 'PAID' });
        await prisma.registrationGroup.update({ where: { id: paid.entryId }, data: { status: 'PAID' } });
        expect((await request.post('/api/v1/me/bike-hire').set(s.headers).send({ registrationId: paid.id })).status).toBe(201);
    });
});
