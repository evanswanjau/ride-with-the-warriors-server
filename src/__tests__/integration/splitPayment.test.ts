/**
 * Team split payment: the captain chooses "Each rider pays for themselves" (payMode EACH). Each
 * rider gets their own pay link and is confirmed, with a bib, when their share is paid; the
 * captain can pay any unpaid rider's share; the rider cap and place holds work per rider.
 * Needs a local test database (npm run test:db).
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'crypto';

const dtb = vi.hoisted(() => ({ refs: [] as string[] }));
vi.mock('../../services/dtbService.js', () => ({
    dtbService: {
        getAuthToken: vi.fn(async () => 'test-token'),
        initiateStkPush: vi.fn(async () => {
            const ref = randomUUID();
            dtb.refs.push(ref);
            return { success: true, transactionReference: ref, message: 'M-Pesa prompt sent to your phone.' };
        }),
    },
}));

import { prisma } from '../../storage/prisma.js';
import { syncRiderModel } from '../../services/backfills/riderModel.js';
import { findPaidButUnpaid } from '../../services/repairs/paidRegistrations.js';
import { createEntry } from '../../services/registrations/entries.js';
import { adult, callback, cleanEntries, login, request } from '../fixtures/entryFlows.js';

const hasDb = !!process.env.DATABASE_URL;
const PHONE = '0712345678';

async function setCap(riderCap: number | null) {
    const { year } = await prisma.event.findFirstOrThrow({ orderBy: { year: 'desc' }, select: { year: true } });
    await prisma.event.update({ where: { year }, data: { riderCap } });
}

/** A complete team draft paying rider by rider (or as `payMode` says). */
async function readyTeam(payMode: 'EACH' | 'CAPTAIN' | null = 'EACH') {
    const captain = await login();
    const put = await request.put('/api/v1/entries/draft').set(captain.headers).send({ circuitId: 'recon', type: 'team', teamName: 'Hawks', ...(payMode ? { payMode } : {}) });
    expect(put.status).toBe(201);
    let draft = put.body.draft;
    for (let i = 0; i < 8 && !draft.ready; i++) {
        const add = await request.post('/api/v1/entries/draft/riders').set(captain.headers).send({ rider: adult({ gender: i % 2 ? 'male' : 'female' }) });
        expect(add.status).toBeLessThan(300);
        draft = add.body.draft;
    }
    expect(draft.ready).toBe(true);
    return { ...captain, entryId: draft.id as string, draft };
}

/** The token of a link from POST /share-links. */
const tokenOf = (link: string) => link.split('/pay/')[1];

describe.skipIf(!hasDb)('Team split payment', () => {
    beforeEach(async () => {
        process.env.PAYMENT_MODE = 'live';
        dtb.refs.length = 0;
        await setCap(null);
        await cleanEntries();
    });
    afterAll(async () => {
        await setCap(null);
        await cleanEntries();
    });

    it('a team pays as a whole by default; payMode is on the draft', async () => {
        const team = await readyTeam(null);
        expect(team.draft.payMode).toBe('CAPTAIN');
        const links = await request.post(`/api/v1/entries/${team.entryId}/share-links`).set(team.headers).send({ send: false });
        expect(links.status).toBe(409);
        expect(links.body.error.code).toBe('NOT_SPLIT');
        // Other entry types are always CAPTAIN.
        const solo = await login();
        const put = await request.put('/api/v1/entries/draft').set(solo.headers).send({ circuitId: 'blitz', type: 'individual', payMode: 'EACH' });
        expect(put.body.draft.payMode).toBe('CAPTAIN');
    });

    it('each rider pays their own share from their link and gets their bib; unpaid riders do not hold them up', async () => {
        const team = await readyTeam();
        const n = team.draft.riders.length;
        const total = team.draft.pricing.totalAmount as number;

        // The whole team cannot be paid in one go.
        const whole = await request.post('/api/v1/registrations/pay/stk-push').set(team.headers).send({ entryId: team.entryId, phoneNumber: PHONE });
        expect(whole.status).toBe(409);
        expect(whole.body.error.code).toBe('SPLIT_PAYMENT');

        const sent = await request.post(`/api/v1/entries/${team.entryId}/share-links`).set(team.headers).send({});
        expect(sent.status).toBe(200);
        expect(sent.body.riders).toHaveLength(n);
        const shares = sent.body.riders.map((r: { amount: number }) => r.amount);
        expect(shares.reduce((a: number, b: number) => a + b, 0)).toBe(total);
        expect(await prisma.notification.count({ where: { template: 'sms:team-share' } })).toBe(n);
        // The team is fixed: it is no longer the captain's draft.
        expect((await request.get('/api/v1/entries/draft').set(team.headers)).body.draft).toBeNull();

        const first = sent.body.riders[1];
        const page = await request.get(`/api/v1/pay/${tokenOf(first.link)}`);
        expect(page.status).toBe(200);
        expect(page.body.entry).toMatchObject({ share: true, status: 'UNPAID', amount: first.amount, riders: [{ firstName: first.firstName, bibNumber: null }] });

        expect((await request.post(`/api/v1/pay/${tokenOf(first.link)}/stk-push`).send({ phoneNumber: PHONE })).status).toBe(200);
        const payment = await prisma.payment.findFirstOrThrow({ where: { checkoutRequestId: dtb.refs[0] } });
        expect(payment).toMatchObject({ riderShare: true, registrationId: first.riderId, amount: first.amount });
        await callback(dtb.refs[0], 'success');

        const paid = await prisma.registration.findUniqueOrThrow({ where: { id: first.riderId } });
        expect(paid.status).toBe('PAID');
        expect(paid.bibNumber).toMatch(/-2$/);
        const others = await prisma.registration.findMany({ where: { registrationGroupId: team.entryId, id: { not: first.riderId } } });
        expect(others.every(r => r.status === 'UNPAID' && r.bibNumber === null)).toBe(true);
        expect((await prisma.registrationGroup.findUniqueOrThrow({ where: { id: team.entryId } })).status).toBe('UNPAID');

        // Paid: the link says so, and a second prompt is refused.
        expect((await request.get(`/api/v1/pay/${tokenOf(first.link)}`)).body.entry).toMatchObject({ status: 'PAID', riders: [{ bibNumber: paid.bibNumber }] });
        expect((await request.post(`/api/v1/pay/${tokenOf(first.link)}/stk-push`).send({ phoneNumber: PHONE })).body.error.code).toBe('ALREADY_PAID');
        const again = await request.post('/api/v1/registrations/pay/stk-push').set(team.headers).send({ registrationId: first.riderId, phoneNumber: PHONE });
        expect(again.status).toBe(400);
        expect(again.body.error.code).toBe('ALREADY_PAID');

        // The captain pays everyone else; the entry is PAID with one team base number.
        for (const r of sent.body.riders.filter((x: { riderId: string }) => x.riderId !== first.riderId)) {
            const res = await request.post('/api/v1/registrations/pay/stk-push').set(team.headers).send({ registrationId: r.riderId, phoneNumber: PHONE });
            expect(res.status).toBe(200);
            await callback(dtb.refs[dtb.refs.length - 1], 'success');
        }
        const entry = await prisma.registrationGroup.findUniqueOrThrow({ where: { id: team.entryId } });
        expect(entry.status).toBe('PAID');
        const rows = await prisma.registration.findMany({ where: { registrationGroupId: team.entryId }, orderBy: { position: 'asc' } });
        const base = rows[0].bibNumber!.split('-')[0];
        expect(rows.map(r => r.bibNumber)).toEqual(rows.map((_, i) => `${base}-${i + 1}`));
        const view = await request.get(`/api/v1/entries/${team.entryId}`).set(team.headers);
        expect(view.body.entry).toMatchObject({ payMode: 'EACH', status: 'PAID', splitStartedAt: expect.any(String) });
        expect(view.body.entry.riders.every((r: { status: string }) => r.status === 'PAID')).toBe(true);
    });

    it('a failed share prompt flags that rider only and gives their place back', async () => {
        await setCap(100);
        const team = await readyTeam();
        const sent = await request.post(`/api/v1/entries/${team.entryId}/share-links`).set(team.headers).send({ send: false });
        expect(await prisma.notification.count({ where: { template: 'sms:team-share' } })).toBe(0);
        const r = sent.body.riders[0];
        await request.post(`/api/v1/pay/${tokenOf(r.link)}/stk-push`).send({ phoneNumber: PHONE });
        expect((await prisma.registration.findUniqueOrThrow({ where: { id: r.riderId } })).placeHeldUntil).not.toBeNull();
        await callback(dtb.refs[0], 'fail');
        expect((await prisma.registration.findUniqueOrThrow({ where: { id: r.riderId } })).placeHeldUntil).toBeNull();
        const page = await request.get(`/api/v1/pay/${tokenOf(r.link)}`);
        expect(page.body.entry).toMatchObject({ status: 'UNPAID', paymentFailed: true });
        // Asking again for one rider replaces only that rider's link.
        const one = await request.post(`/api/v1/entries/${team.entryId}/share-links`).set(team.headers).send({ riderId: r.riderId, send: false });
        expect(one.body.riders).toHaveLength(1);
        expect((await request.get(`/api/v1/pay/${tokenOf(r.link)}`)).status).toBe(404);
        expect((await request.get(`/api/v1/pay/${tokenOf(sent.body.riders[1].link)}`)).status).toBe(200);
    });

    it('the rider cap and place holds count per rider', async () => {
        const team = await readyTeam();
        const sent = await request.post(`/api/v1/entries/${team.entryId}/share-links`).set(team.headers).send({ send: false });
        const [a, b, c] = sent.body.riders;
        await setCap(2);
        expect((await request.post(`/api/v1/pay/${tokenOf(a.link)}/stk-push`).send({ phoneNumber: PHONE })).status).toBe(200);
        await callback(dtb.refs[0], 'success');
        // One place left: b's prompt holds it, so c is told to wait.
        expect((await request.post(`/api/v1/pay/${tokenOf(b.link)}/stk-push`).send({ phoneNumber: PHONE })).status).toBe(200);
        const held = await request.post(`/api/v1/pay/${tokenOf(c.link)}/stk-push`).send({ phoneNumber: PHONE });
        expect(held.status).toBe(409);
        expect(held.body.error.code).toBe('PLACES_HELD');
        // b pays: the event is full.
        await callback(dtb.refs[1], 'success');
        const full = await request.post(`/api/v1/pay/${tokenOf(c.link)}/stk-push`).send({ phoneNumber: PHONE });
        expect(full.status).toBe(409);
        expect(full.body.error.code).toBe('RIDER_CAP_REACHED');
        expect(dtb.refs).toHaveLength(2);
    });

    it('a share paid while the rider is still settling is finished by finishPaidEntries', async () => {
        const team = await readyTeam();
        const sent = await request.post(`/api/v1/entries/${team.entryId}/share-links`).set(team.headers).send({ send: false });
        const r = sent.body.riders[0];
        const old = new Date(Date.now() - 5 * 60_000);
        await prisma.payment.create({ data: { purpose: 'REGISTRATION', registrationId: r.riderId, registrationGroupId: team.entryId, riderShare: true, checkoutRequestId: randomUUID(), phone: PHONE, amount: r.amount, status: 'PAID', mpesaReceiptNumber: 'RCPT1', createdAt: old, updatedAt: old } });
        const { finishPaidEntries } = await import('../../services/payments.js');
        expect(await finishPaidEntries()).toBe(1);
        const row = await prisma.registration.findUniqueOrThrow({ where: { id: r.riderId } });
        expect(row).toMatchObject({ status: 'PAID', mpesaCode: 'RCPT1' });
        expect(row.bibNumber).toMatch(/-1$/);
    });

    /** A fixed team with its second rider paid. */
    async function partlyPaid() {
        const team = await readyTeam();
        const sent = await request.post(`/api/v1/entries/${team.entryId}/share-links`).set(team.headers).send({ send: false });
        const riders = sent.body.riders as { riderId: string; amount: number; link: string }[];
        await request.post(`/api/v1/pay/${tokenOf(riders[1].link)}/stk-push`).send({ phoneNumber: PHONE });
        await callback(dtb.refs[0], 'success');
        return { ...team, riders };
    }
    const statuses = async (entryId: string) => (await prisma.registration.findMany({ where: { registrationGroupId: entryId }, orderBy: { position: 'asc' } })).map(r => r.status);

    it('editing a paid rider does not mark the rest of the team paid', async () => {
        const team = await partlyPaid();
        await syncRiderModel([team.riders[1].riderId]);
        expect((await prisma.registrationGroup.findUniqueOrThrow({ where: { id: team.entryId } })).status).toBe('UNPAID');
        const pay = await request.post('/api/v1/registrations/pay/stk-push').set(team.headers).send({ registrationId: team.riders[0].riderId, phoneNumber: PHONE });
        expect(pay.status).toBe(200);
    });

    it('the paid-but-unpaid repair leaves the unpaid riders of a team alone', async () => {
        const team = await partlyPaid();
        // A share that is paid but not settled yet: only that rider may ever be marked paid.
        await prisma.payment.create({ data: { purpose: 'REGISTRATION', registrationId: team.riders[0].riderId, registrationGroupId: team.entryId, riderShare: true, checkoutRequestId: randomUUID(), phone: PHONE, amount: 1, status: 'PAID' } });
        expect(await findPaidButUnpaid()).toEqual([]);
        expect((await statuses(team.entryId)).filter(s => s === 'PAID')).toHaveLength(1);
    });

    it('a team being paid rider by rider is never replaced by the old form', async () => {
        const team = await partlyPaid();
        await prisma.payment.deleteMany({ where: { registrationGroupId: team.entryId } });
        await expect(createEntry({
            eventYear: team.draft.eventYear, circuitId: 'blitz', type: 'individual', status: 'UNPAID', riderCap: null, bikeHirePrice: 0,
            accountId: team.accountId, pricing: { totalAmount: 1, lineItems: [] } as never, classifications: [], mpesaCode: null,
            payload: { riderDetails: adult() } as never,
        }, [team.entryId])).rejects.toThrow();
        expect(await statuses(team.entryId)).toHaveLength(team.riders.length);
    });

    it('the rider with the hire bike pays for it; the captain cannot add one to an unpaid share', async () => {
        const captain = await readyTeam();
        await request.put('/api/v1/entries/draft').set(captain.headers).send({ circuitId: 'recon', type: 'team', hireBike: true });
        const bike = await prisma.bikeHire.findFirstOrThrow({ where: { registration: { registrationGroupId: captain.entryId } } });
        const sent = await request.post(`/api/v1/entries/${captain.entryId}/share-links`).set(captain.headers).send({ send: false });
        const riders = sent.body.riders as { riderId: string; amount: number; link: string }[];
        expect(riders[0].amount - riders[riders.length - 1].amount).toBeGreaterThanOrEqual(bike.amount);
        const extra = await request.post('/api/v1/me/bike-hire').set(captain.headers).send({ registrationId: riders[1].riderId });
        expect(extra.body.error.code).toBe('PAY_SHARE_FIRST');
        await request.post(`/api/v1/pay/${tokenOf(riders[0].link)}/stk-push`).send({ phoneNumber: PHONE });
        await callback(dtb.refs[0], 'success');
        expect((await prisma.bikeHire.findUniqueOrThrow({ where: { id: bike.id } })).status).toBe('PAID');
    });

    it('the payment page of a rider shows their own share', async () => {
        const team = await partlyPaid();
        const page = await request.get(`/api/v1/registrations/${team.riders[0].riderId}`).set(team.headers);
        expect(page.body.registration).toMatchObject({ status: 'UNPAID', payMode: 'EACH', pricing: { totalAmount: team.riders[0].amount } });
    });

    it('only the captain can send the links or pay from the account', async () => {
        const team = await partlyPaid();
        const other = await login();
        expect((await request.post(`/api/v1/entries/${team.entryId}/share-links`).set(other.headers).send({})).status).toBe(404);
        expect((await request.post('/api/v1/registrations/pay/stk-push').set(other.headers).send({ registrationId: team.riders[0].riderId, phoneNumber: PHONE })).status).toBe(404);
    });

    it('GET /me/history shows the pay mode, each share and when its link went out; a member sees their own status', async () => {
        const team = await partlyPaid();
        const rider = await prisma.registration.findUniqueOrThrow({ where: { id: team.riders[0].riderId } });
        const year = team.draft.eventYear as number;
        const mine = await request.get(`/api/v1/me/history?year=${year}`).set(team.headers);
        const entry = mine.body.registrations.find((r: { registrationGroupId: string }) => r.registrationGroupId === team.entryId);
        expect(entry).toMatchObject({ role: 'owner', payMode: 'EACH', splitStartedAt: expect.any(String), status: 'UNPAID' });
        expect(entry.riders.find((r: { id: string }) => r.id === rider.id)).toMatchObject({ amountKes: team.riders[0].amount, payLinkSentAt: expect.any(String), status: 'UNPAID' });
        expect(entry.riders.find((r: { id: string }) => r.id === team.riders[1].riderId)).toMatchObject({ status: 'PAID' });

        // The second rider has an account of their own: they see their entry, their own status and share.
        const member = await login();
        await prisma.registration.update({ where: { id: team.riders[1].riderId }, data: { participantAccountId: member.accountId } });
        const theirs = await request.get(`/api/v1/me/history?year=${year}`).set(member.headers);
        expect(theirs.body.registrations).toEqual([expect.objectContaining({
            role: 'participant', payMode: 'EACH', splitStartedAt: expect.any(String), status: 'PAID',
            riders: [expect.objectContaining({ id: team.riders[1].riderId, amountKes: team.riders[1].amount })],
        })]);
    });
});
