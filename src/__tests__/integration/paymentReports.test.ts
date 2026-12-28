/** "I paid, but got no confirmation", the rider's side: who may send it, what it stops, when it closes. */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../../services/dtbService.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../services/dtbService.js')>(),
    dtbService: { initiateStkPush: vi.fn(async (d: { reference: string }) => ({ success: true, transactionReference: d.reference })), queryTransactionStatus: vi.fn(async () => ({ state: 'UNSUPPORTED', reason: 'off' })) },
}));

import { prisma } from '../../storage/prisma.js';
import { runMinuteJobs } from '../../services/jobs.js';
import { recordAttempt } from '../../services/payments.js';
import { runReminders } from '../../services/reminderScheduler.js';
import { bike, cleanReports, donation, entry, eventYear, raffle, report, team, type Item, type Session } from '../fixtures/paymentReports.js';
import { makePayLink } from '../../services/registrations/payLater.js';
import { adult, callback, login, PHONE, request } from '../fixtures/entryFlows.js';

const SENT = 'We got your details. Do not pay again. We will confirm once we have checked.';

describe.skipIf(!process.env.DATABASE_URL)('payment reports: sending one', () => {
    let s: Session;
    const get = async (path: string, who = s) => (await request.get(`/api/v1/${path}`).set(who.headers)).body;
    const history = async () => get(`me/history?year=${await eventYear()}`);
    const reports = () => prisma.paymentReport.findMany({ orderBy: { createdAt: 'asc' } });

    beforeEach(async () => { await cleanReports(); s = await login(); });
    afterAll(cleanReports);

    describe('for each kind of payment', () => {
        const kinds: [string, () => Promise<Item>][] = [
            ['an entry', () => entry(s)],
            ['raffle tickets', () => raffle(s)],
            ['a donation', () => donation({ accountId: s.accountId })],
            ['a hire bike', () => bike(s)],
            ["one rider's share of a team", async () => (await team(s)).shares[0]],
        ];
        it.each(kinds)('%s: saved, nothing paid', async (_name, make) => {
            const item = await make();
            const res = await report(item, { note: ' From my wife’s phone ' }, s);
            expect([res.status, res.body.report?.status]).toEqual([201, 'OPEN']);
            const [saved] = await reports();
            expect(saved).toMatchObject({ mpesaCode: 'TLS4ABC123', amountKes: item.due, phone: '254712345678', note: 'From my wife’s phone', status: 'OPEN', accountId: s.accountId, eventYear: await eventYear() });
            expect(await prisma.payment.count()).toBe(0);
            expect(await prisma.notification.count({ where: { template: { contains: 'confirm' } } })).toBe(0);
        });

        it('shows on the page of the item and in the account', async () => {
            const [e, r, d, b] = [await entry(s), await raffle(s), await donation({ accountId: s.accountId }), await bike(s)];
            for (const item of [e, r, d, b]) expect((await report(item, {}, s)).status).toBe(201);
            const open = { status: 'OPEN', reason: null };
            expect((await get(`registrations/${e.registrationId}`)).registration.paymentReport).toMatchObject(open);
            expect((await get(`raffle/${r.ids[1]}`)).ticket.paymentReport).toMatchObject(open);
            expect((await get(`donations/${d.id}`)).donation.paymentReport).toMatchObject(open);
            expect((await get(`me/bike-hire/${b.id}`)).bikeHire.paymentReport).toMatchObject(open);
            const all = await history();
            const mine = all.registrations.find((x: { registrationGroupId: string }) => x.registrationGroupId === e.id);
            expect(mine.paymentReport).toMatchObject(open);
            expect(all.registrations.flatMap((x: { riders: { bikeHire: { paymentReport: object } | null }[] }) => x.riders.flatMap(y => y.bikeHire ?? []))[0].paymentReport).toMatchObject(open);
            expect(all.raffleTickets.map((t: { paymentReport: object }) => t.paymentReport)).toEqual([expect.objectContaining(open), expect.objectContaining(open)]);
            expect(all.donations[0].paymentReport).toMatchObject(open);
        });
    });

    describe('who may send it', () => {
        it('not another account', async () => {
            const other = await login();
            const items = [await entry(s), await raffle(s), await bike(s), (await team(s)).shares[0]];
            for (const item of items) expect((await report(item, {}, other)).status).toBe(404);
            for (const item of items) expect((await report(item)).status).toBe(401);
            expect(await reports()).toHaveLength(0);
        });

        it('a donor with the token of that donation, or the account that gave', async () => {
            const [mine, theirs] = [await donation(), await donation()];
            expect((await report(mine, { donationToken: theirs.body.donationToken })).status).toBe(404);
            expect((await report(mine, { donationToken: undefined }, s)).status).toBe(404);
            expect((await report(mine)).status).toBe(201);
        });

        it('whoever has the pay link: for the entry, or for their own share', async () => {
            const { shares } = await team(s);
            const e = await entry(await login());
            const token = (await makePayLink(e.id)).split('/pay/')[1];
            expect((await report({ ...e, body: { payToken: 'nothing-here' } })).status).toBe(404);
            expect((await report({ ...e, body: { payToken: token } })).status).toBe(201);
            expect((await report({ ...shares[1], body: { payToken: shares[1].token } })).status).toBe(201);
            const [whole, share] = await reports();
            expect(whole).toMatchObject({ registrationGroupId: e.id, riderShare: false });
            expect(share).toMatchObject({ registrationId: shares[1].id, riderShare: true, accountId: null });
            expect((await request.get(`/api/v1/pay/${token}`)).body.entry.paymentReport.status).toBe('OPEN');
            expect((await request.get(`/api/v1/pay/${shares[1].token}`)).body.entry.paymentReport.status).toBe('OPEN');
            // The other riders still pay.
            expect((await request.get(`/api/v1/pay/${shares[0].token}`)).body.entry.paymentReport).toBeNull();
        });

        it('a team rider with an account of their own, for their share only', async () => {
            const { shares } = await team(s);
            const rider = await login();
            await prisma.registration.update({ where: { id: shares[2].id }, data: { participantAccountId: rider.accountId } });
            expect((await report(shares[0], {}, rider)).status).toBe(404);
            expect((await report(shares[2], {}, rider)).status).toBe(201);
            const own = (await get(`me/history?year=${await eventYear()}`, rider)).registrations[0];
            expect(own.riders[0].paymentReport.status).toBe('OPEN');
        });
    });

    describe('one open report per item', () => {
        it('a second one is refused, also when both arrive at once', async () => {
            const e = await entry(s);
            const both = await Promise.all([report(e, {}, s), report(e, { mpesaCode: 'TLS4XYZ999' }, s)]);
            expect(both.map(r => r.status).sort()).toEqual([201, 409]);
            const third = await report(e, {}, s);
            expect(third.body.error).toEqual({ code: 'REPORT_OPEN', message: SENT });
            expect(await reports()).toHaveLength(1);
        });

        it('the database itself refuses it', async () => {
            await report(await entry(s), {}, s);
            const [{ id: _id, raffleTicketIds, ...row }] = await reports();
            await expect(prisma.paymentReport.create({ data: { ...row, raffleTicketIds } })).rejects.toMatchObject({ code: 'P2002' });
        });

        it('one ticket of the same purchase counts as the same item', async () => {
            const r = await raffle(s, 3);
            expect((await report(r, {}, s)).status).toBe(201);
            expect((await report({ ...r, body: { raffleTicketIds: [r.ids[2]] } }, {}, s)).body.error.code).toBe('REPORT_OPEN');
        });
    });

    describe('what is refused', () => {
        it('something paid, cancelled or gone', async () => {
            const [paid, cancelled, gone] = [await entry(s), await entry(s), await entry(s)];
            await prisma.registrationGroup.update({ where: { id: paid.id }, data: { status: 'PAID' } });
            await prisma.registrationGroup.update({ where: { id: cancelled.id }, data: { status: 'CANCELLED' } });
            await prisma.registrationGroup.delete({ where: { id: gone.id } });
            expect((await report(paid, {}, s)).body.error.code).toBe('ALREADY_PAID');
            expect((await report(cancelled, {}, s)).body.error.code).toBe('NOT_AVAILABLE');
            expect((await report(gone, {}, s)).status).toBe(404);
        });

        it.each([
            [{ mpesaCode: 'short' }, 'Enter the M-Pesa code, like TLS4ABC123'],
            [{ mpesaCode: undefined }, 'Enter the M-Pesa code, like TLS4ABC123'],
            [{ amountKes: 0 }, 'Enter the amount'],
            [{ amountKes: 10.5 }, 'Enter the amount in whole shillings'],
            [{ phone: '12345' }, 'Enter the phone number that paid, like 0712 345 678'],
            [{ bikeHireId: 'x' }, 'Say what you paid for'],
        ])('%o', async (over, message) => {
            const res = await report(await entry(s), over, s);
            expect([res.status, res.body.error?.message]).toEqual([400, message]);
        });

        it('but a code typed with spaces and small letters is cleaned', async () => {
            expect((await report(await entry(s), { mpesaCode: ' tls4 abc 123' }, s)).status).toBe(201);
            expect((await reports())[0].mpesaCode).toBe('TLS4ABC123');
        });

        it('too many in an hour', async () => {
            process.env.RATE_LIMITS_FORCE = 'true';
            try {
                const e = await entry(s);
                for (let i = 0; i < 10; i++) await report(e, {}, s);
                expect((await report(e, {}, s)).status).toBe(429);
                // The limit is the account's, not the connection's.
                const other = await login();
                expect((await report(await entry(other), {}, other)).status).not.toBe(429);
            } finally {
                delete process.env.RATE_LIMITS_FORCE;
            }
        });
    });

    describe('while it is open', () => {
        it('no new prompt is sent, and the item is not changed or removed', async () => {
            const [e, r, d, b] = [await entry(s), await raffle(s), await donation({ accountId: s.accountId }), await bike(s)];
            for (const item of [e, r, d, b]) await report(item, {}, s);
            const push = (path: string, body: object) => request.post(`/api/v1/${path}`).set(s.headers).send({ phoneNumber: PHONE, ...body });
            for (const res of [
                await push('registrations/pay/stk-push', { entryId: e.id }), await push('raffle/pay/stk-push', { ticketIds: r.ids }),
                await push('donations/pay/stk-push', { donationId: d.id }), await push(`me/bike-hire/${b.id}/pay`, {}),
            ]) expect([res.status, res.body.error.code]).toEqual([409, 'PAYMENT_BEING_CHECKED']);
            expect(await prisma.payment.count()).toBe(0);
            expect((await request.delete('/api/v1/raffle/unpaid').set(s.headers)).status).toBe(409);
            expect(await prisma.raffleTicket.count()).toBe(2);
        });

        it('a saved entry cannot be changed', async () => {
            const put = (over = {}) => request.put('/api/v1/entries/draft').set(s.headers).send({ circuitId: 'blitz', type: 'individual', ...over });
            const { draft } = (await put()).body;
            await request.post('/api/v1/entries/draft/riders').set(s.headers).send({ rider: adult() });
            expect((await report({ id: draft.id, due: 3000, body: { entryId: draft.id } }, {}, s)).status).toBe(201);
            const res = await put({ circuitId: 'recon' });
            expect([res.status, res.body.error?.code]).toEqual([409, 'PAYMENT_BEING_CHECKED']);
        });

        it('nobody is reminded to pay it', async () => {
            const year = await eventYear();
            const before = await prisma.event.findUniqueOrThrow({ where: { year } });
            const old = new Date(Date.now() - 3 * 86_400_000);
            await prisma.event.update({ where: { year }, data: { date: new Date(Date.now() + 60 * 86_400_000), remindersOn: true, raffleClosesAt: null } });
            try {
                const r = await raffle(s);
                await prisma.raffleTicket.updateMany({ data: { createdAt: old } });
                await report(r, {}, s);
                await runReminders();
                expect(await prisma.notification.count({ where: { template: { contains: 'reminder' } } })).toBe(0);
                await prisma.paymentReport.deleteMany({});
                await runReminders();
                expect(await prisma.notification.count({ where: { template: { contains: 'reminder' } } })).toBeGreaterThan(0);
            } finally {
                await prisma.event.update({ where: { year }, data: { date: before.date, remindersOn: before.remindersOn, raffleClosesAt: before.raffleClosesAt } });
            }
        });
    });

    describe('it closes by itself when the item is paid another way', () => {
        it('a late answer from the bank', async () => {
            const e = await entry(s);
            const p = await recordAttempt({ purpose: 'REGISTRATION', entryId: e.id, registrationId: e.registrationId }, 'late-answer', 2000, PHONE);
            await report(e, {}, s);
            await callback(p.checkoutRequestId!, 'success');
            expect((await reports())[0].status).toBe('CLOSED');
            expect((await get(`registrations/${e.registrationId}`)).registration.paymentReport).toBeNull();
        });

        it('an admin who marks it paid, on the next minute; the other reports stay open', async () => {
            const [e, r, d, b] = [await entry(s), await raffle(s), await donation(), await bike(s)];
            const { shares } = await team(await login());
            await report(e, {}, s); await report(r, {}, s); await report(d); await report(b, {}, s);
            await report({ ...shares[0], body: { payToken: shares[0].token } });
            const statuses = async () => (await reports()).map(x => x.status);
            await runMinuteJobs();
            expect(await statuses()).toEqual(['OPEN', 'OPEN', 'OPEN', 'OPEN', 'OPEN']);
            await prisma.registrationGroup.update({ where: { id: e.id }, data: { status: 'PAID' } });
            await prisma.raffleTicket.update({ where: { id: r.ids[0] }, data: { status: 'PAID' } });
            await prisma.registration.update({ where: { id: shares[0].id }, data: { status: 'PAID' } });
            await runMinuteJobs();
            // One of the two tickets is still not paid.
            expect(await statuses()).toEqual(['CLOSED', 'OPEN', 'OPEN', 'OPEN', 'CLOSED']);
            await prisma.raffleTicket.update({ where: { id: r.ids[1] }, data: { status: 'PAID' } });
            await prisma.donation.update({ where: { id: d.id }, data: { status: 'PAID' } });
            await prisma.bikeHire.update({ where: { id: b.id }, data: { status: 'PAID' } });
            await runMinuteJobs();
            expect(await statuses()).toEqual(['CLOSED', 'CLOSED', 'CLOSED', 'CLOSED', 'CLOSED']);
        });

        it('not when it is cancelled: its money still has to be looked at', async () => {
            const e = await entry(s);
            await report(e, {}, s);
            await prisma.registrationGroup.update({ where: { id: e.id }, data: { status: 'CANCELLED' } });
            await runMinuteJobs();
            expect((await reports())[0].status).toBe('OPEN');
        });
    });
});
