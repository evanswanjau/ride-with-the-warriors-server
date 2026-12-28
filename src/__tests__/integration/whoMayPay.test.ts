/** Who may still pay once registration, the raffle or the ride itself is over, and hire bikes on an entry. */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { randomUUID } from 'crypto';

vi.mock('../../services/dtbService.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../services/dtbService.js')>(),
    dtbService: { initiateStkPush: vi.fn(async (d: { reference: string }) => ({ success: true, transactionReference: d.reference })), queryTransactionStatus: vi.fn(async () => ({ state: 'UNSUPPORTED', reason: 'off' })) },
}));

import { prisma } from '../../storage/prisma.js';
import { currentEvent } from '../../services/events.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';
import { adult, callback, cleanEntries, login, PHONE, request } from '../fixtures/entryFlows.js';

const DAY = 86_400_000;
type Session = Awaited<ReturnType<typeof login>>;

describe.skipIf(!process.env.DATABASE_URL)('who may pay, and hire bikes', () => {
    let before: Awaited<ReturnType<typeof currentEvent>>;
    let s: Session;
    const env = { reg: process.env.REGISTRATION_OPEN, raffle: process.env.RAFFLE_OPEN };
    const setEvent = (data: object) => prisma.event.update({ where: { year: before.year }, data });

    beforeEach(async () => {
        before ??= await currentEvent();
        await cleanEntries();
        await prisma.raffleTicket.deleteMany({});
        await setEvent({ date: new Date(Date.now() + 60 * DAY), registrationOpensAt: new Date(Date.now() - 30 * DAY), registrationClosesAt: null, raffleOpensAt: new Date(Date.now() - 30 * DAY), raffleClosesAt: null, riderCap: null, bikeStock: null });
        s = await login();
    });
    afterEach(() => Object.assign(process.env, { REGISTRATION_OPEN: env.reg, RAFFLE_OPEN: env.raffle }));
    afterAll(async () => {
        await cleanEntries();
        await prisma.raffleTicket.deleteMany({});
        await removeTestAdmins();
        const { date, registrationOpensAt, registrationClosesAt, raffleOpensAt, raffleClosesAt, riderCap, bikeStock } = before;
        await setEvent({ date, registrationOpensAt, registrationClosesAt, raffleOpensAt, raffleClosesAt, riderCap, bikeStock });
    });

    /** As on the live site: nothing forces the windows open. */
    const live = () => { delete process.env.REGISTRATION_OPEN; delete process.env.RAFFLE_OPEN; };
    async function draft(who = s, over: object = {}, riders = 1) {
        await request.put('/api/v1/entries/draft').set(who.headers).send({ circuitId: 'blitz', type: 'individual', ...over });
        let last;
        for (let i = 0; i < riders; i++) last = await request.post('/api/v1/entries/draft/riders').set(who.headers).send({ rider: adult() });
        return last!.body.draft as { id: string; riders: { id: string }[]; pricing: { totalAmount: number } };
    }
    const pay = (entryId: string, who = s) => request.post('/api/v1/registrations/pay/stk-push').set(who.headers).send({ entryId, phoneNumber: PHONE });
    const lastRef = async () => (await prisma.payment.findFirstOrThrow({ orderBy: { createdAt: 'desc' } })).checkoutRequestId!;
    const addBike = (registrationId: string, who = s) => request.post('/api/v1/me/bike-hire').set(who.headers).send({ registrationId });
    const history = async () => (await request.get(`/api/v1/me/history?year=${before.year}`).set(s.headers)).body.registrations[0];

    describe('after closing', () => {
        it('a saved entry can still be paid while there is room, and not once the limit is reached', async () => {
            const [other, late] = [await login(), await login()];
            const [mine, theirs] = [await draft(), await draft(other)];
            const third = await draft(late);
            await setEvent({ registrationClosesAt: new Date(Date.now() - 1000), riderCap: 2 });
            live();
            for (const [e, who] of [[mine, s], [theirs, other]] as const) {
                expect((await pay(e.id, who)).status).toBe(200);
                await callback(await lastRef(), 'success');
            }
            const full = await pay(third.id, late);
            expect(full.status).toBe(409);
            expect(full.body.error.code).toBe('RIDER_CAP_REACHED');
        });

        it('nothing is paid for a ride that is over, but money already on its way still counts', async () => {
            const e = await draft();
            await pay(e.id);
            const ref = await lastRef();
            await setEvent({ date: new Date(Date.now() - 3 * DAY) });
            live();
            await callback(ref, 'success');
            expect((await prisma.registrationGroup.findUniqueOrThrow({ where: { id: e.id } })).status).toBe('PAID');
            const other = await login();
            await setEvent({ date: new Date(Date.now() + DAY) });
            process.env.REGISTRATION_OPEN = 'true';
            const second = await draft(other);
            await setEvent({ date: new Date(Date.now() - 3 * DAY) });
            live();
            expect((await pay(second.id, other)).body.error.code).toBe('EVENT_OVER');
        });

        it('raffle tickets are not paid after the raffle closes', async () => {
            const bought = await request.post('/api/v1/raffle').set(s.headers).send({ idNumber: '30111222', quantity: 1, phoneNumber: PHONE });
            await setEvent({ raffleClosesAt: new Date(Date.now() - 1000) });
            live();
            const res = await request.post('/api/v1/raffle/pay/stk-push').set(s.headers).send({ ticketIds: bought.body.ticketIds, phoneNumber: PHONE });
            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('RAFFLE_CLOSED');
        });
    });

    describe('a bike added before paying', () => {
        it('is charged, stays, and is paid with the entry', async () => {
            const e = await draft();
            const added = await addBike(e.riders[0].id);
            expect(added.status).toBe(201);
            expect(added.body.payWithRegistration).toBe(true);
            // The account page shows what M-Pesa asks for, the bike on its own line.
            expect(await history()).toMatchObject({ totalAmount: e.pricing.totalAmount + 1500, bikeAmount: 1500 });
            expect((await pay(e.id)).status).toBe(200);
            const p = await prisma.payment.findFirstOrThrow();
            expect(p.amount).toBe(e.pricing.totalAmount + 1500);
            await callback(p.checkoutRequestId!, 'success');
            expect((await prisma.bikeHire.findFirstOrThrow()).status).toBe('PAID');
        });

        it('a second bike waits until the entry is paid, then is paid on its own', async () => {
            const e = await draft(s, { circuitId: 'recon', type: 'team', teamName: 'Two Bikes' }, 4);
            expect((await addBike(e.riders[0].id)).status).toBe(201);
            const second = await addBike(e.riders[1].id);
            expect(second.status).toBe(409);
            expect(second.body.error.code).toBe('ONE_BIKE_FIRST');
            await prisma.registrationGroup.update({ where: { id: e.id }, data: { status: 'PAID', draftKey: null } });
            await prisma.registration.updateMany({ where: { registrationGroupId: e.id }, data: { status: 'PAID' } });
            expect((await addBike(e.riders[1].id)).body.payWithRegistration).toBe(false);
        });

        it('is refused while a prompt is out', async () => {
            const e = await draft();
            await pay(e.id);
            const res = await addBike(e.riders[0].id);
            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('PAYMENT_IN_PROGRESS');
            expect(await prisma.bikeHire.count()).toBe(0);
        });
    });

    it('an unanswered prompt blocks changes for two minutes, not thirty', async () => {
        const e = await draft();
        await pay(e.id);
        const change = () => request.put('/api/v1/entries/draft').set(s.headers).send({ circuitId: 'recon', type: 'individual' });
        expect((await change()).body.error.code).toBe('PAYMENT_IN_PROGRESS');
        await prisma.payment.updateMany({ data: { createdAt: new Date(Date.now() - 120_000) } });
        expect((await change()).status).toBe(200);
        // Money that is being looked at holds the entry as it is.
        await prisma.payment.updateMany({ data: { status: 'FLAGGED' } });
        expect((await change()).body.error.code).toBe('PAYMENT_BEING_CHECKED');
    });

    describe('an admin cancels a bike', () => {
        const cancel = async (id: string) => request.post(`/api/v1/admin/bike-hires/${id}/status`).set((await adminWith('super_admin')).headers).send({ status: 'CANCELLED' });

        it('before paying: it leaves the price, and can be booked again', async () => {
            const e = await draft();
            const added = await addBike(e.riders[0].id);
            expect((await cancel(added.body.bikeHire.id)).status).toBe(200);
            expect((await history()).totalAmount).toBe(e.pricing.totalAmount);
            expect((await history()).riders[0].bikeHire).toBeNull();
            expect((await addBike(e.riders[0].id)).status).toBe(201);
            expect((await history()).totalAmount).toBe(e.pricing.totalAmount + 1500);
        });

        it('after paying for it: the money waits for a decision', async () => {
            const e = await draft();
            await pay(e.id);
            await callback(await lastRef(), 'success');
            const added = await addBike(e.riders[0].id);
            await request.post(`/api/v1/me/bike-hire/${added.body.bikeHire.id}/pay`).set(s.headers).send({ phoneNumber: PHONE });
            await callback(await lastRef(), 'success');
            await cancel(added.body.bikeHire.id);
            expect((await prisma.payment.findFirstOrThrow({ where: { purpose: 'BIKE_HIRE' } })).problem).toBe('CANCELLED');
            expect((await addBike(e.riders[0].id)).status).toBe(201);
        });
    });

    it('a late whole-team payment after some riders paid their share leaves the extra to sort out', async () => {
        const e = await draft(s, { circuitId: 'recon', type: 'team', teamName: 'Late Pay' }, 4);
        const total = (await prisma.registrationGroup.findUniqueOrThrow({ where: { id: e.id } })).totalAmount;
        await prisma.payment.create({ data: { purpose: 'REGISTRATION', registrationGroupId: e.id, registrationId: e.riders[0].id, amount: total, status: 'EXPIRED', checkoutRequestId: `old-${randomUUID()}` } });
        await prisma.registrationGroup.update({ where: { id: e.id }, data: { payMode: 'EACH', splitStartedAt: new Date(), draftKey: null } });
        await prisma.registration.update({ where: { id: e.riders[0].id }, data: { status: 'PAID' } });
        await callback(await lastRef(), 'success');
        expect((await prisma.registration.findMany({ where: { registrationGroupId: e.id } })).every(r => r.status === 'PAID')).toBe(true);
        expect((await prisma.payment.findFirstOrThrow()).problem).toBe('EXTRA');
    });
});
