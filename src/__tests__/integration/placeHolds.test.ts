/**
 * Phase 7: while an M-Pesa prompt is out its riders hold their places, so a burst of payments
 * cannot pay for more riders than the cap; a failed prompt gives them back. A repeated success
 * callback finishes a settle that failed half way. Needs a local test database (npm run test:db).
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'crypto';

const dtb = vi.hoisted(() => ({ refs: [] as string[], reject: false }));
vi.mock('../../services/dtbService.js', () => ({
    dtbService: {
        getAuthToken: vi.fn(async () => 'test-token'),
        initiateStkPush: vi.fn(async () => {
            if (dtb.reject) return { success: false, message: 'rejected' };
            const ref = randomUUID();
            dtb.refs.push(ref);
            return { success: true, transactionReference: ref, message: 'M-Pesa prompt sent to your phone.' };
        }),
    },
}));

import { prisma } from '../../storage/prisma.js';
import { PLACE_HOLD_MS } from '../../services/riderCap.js';
import { adult, callback, cleanEntries, login, request } from '../fixtures/entryFlows.js';

const hasDb = !!process.env.DATABASE_URL;
/** The cap of the current (newest) event, which new drafts enter. */
async function setCap(riderCap: number | null) {
    const { year } = await prisma.event.findFirstOrThrow({ orderBy: { year: 'desc' }, select: { year: true } });
    await prisma.event.update({ where: { year }, data: { riderCap } });
}

/** A logged-in account with a complete one-rider draft. */
async function readyDraft() {
    const { headers } = await login();
    await request.put('/api/v1/entries/draft').set(headers).send({ circuitId: 'blitz', type: 'individual' });
    const add = await request.post('/api/v1/entries/draft/riders').set(headers).send({ rider: adult() });
    expect(add.body.draft.ready).toBe(true);
    return { headers, entryId: add.body.draft.id as string };
}

const pay = (d: { headers: Record<string, string>; entryId: string }) =>
    request.post('/api/v1/registrations/pay/stk-push').set(d.headers).send({ entryId: d.entryId, phoneNumber: '0712345678' });

describe.skipIf(!hasDb)('Place holds while paying', () => {
    beforeEach(async () => {
        process.env.PAYMENT_MODE = 'live';
        dtb.refs.length = 0;
        dtb.reject = false;
        await cleanEntries();
    });
    afterAll(async () => {
        await setCap(null);
        await cleanEntries();
    });

    it('a prompt holds the last place: a second entry is refused before any money is asked for', async () => {
        await setCap(1);
        const first = await readyDraft();
        const second = await readyDraft();
        expect((await pay(first)).status).toBe(200);
        const refused = await pay(second);
        expect(refused.status).toBe(409);
        expect(refused.body.error.code).toBe('RIDER_CAP_REACHED');
        expect(refused.body.error.message).toMatch(/being paid for/);
        expect(dtb.refs).toHaveLength(1);
    });

    it('prompts at the same moment never hold more places than the cap', async () => {
        await setCap(2);
        const drafts = await Promise.all([0, 1, 2, 3, 4].map(() => readyDraft()));
        const answers = await Promise.all(drafts.map(pay));
        expect(answers.filter(a => a.status === 200)).toHaveLength(2);
        expect(answers.filter(a => a.status === 409 && a.body.error.code === 'RIDER_CAP_REACHED')).toHaveLength(3);
        await Promise.all(dtb.refs.map(ref => callback(ref, 'success')));
        expect(await prisma.registration.count({ where: { status: 'PAID' } })).toBe(2);
    });

    it('a failed prompt gives the place back at once', async () => {
        await setCap(1);
        const first = await readyDraft();
        const second = await readyDraft();
        await pay(first);
        await callback(dtb.refs[0], 'fail');
        expect((await pay(second)).status).toBe(200);
    });

    it('a prompt the gateway refuses holds nothing', async () => {
        await setCap(1);
        const first = await readyDraft();
        const second = await readyDraft();
        dtb.reject = true;
        expect((await pay(first)).status).toBe(500);
        dtb.reject = false;
        expect((await pay(second)).status).toBe(200);
    });

    it('a hold ends by itself after a few minutes', async () => {
        await setCap(1);
        const first = await readyDraft();
        const second = await readyDraft();
        await pay(first);
        await prisma.registrationGroup.update({ where: { id: first.entryId }, data: { placeHeldUntil: new Date(Date.now() - 1000) } });
        expect(PLACE_HOLD_MS).toBeGreaterThanOrEqual(60_000);
        expect((await pay(second)).status).toBe(200);
    });

    it('a paid entry gets its bibs in the same step, and a repeated success finishes a settle that failed', async () => {
        const d = await readyDraft();
        await pay(d);
        // As if the first callback died after the payment was marked PAID.
        await prisma.payment.update({ where: { checkoutRequestId: dtb.refs[0] }, data: { status: 'PAID' } });
        expect(await prisma.registrationGroup.findUniqueOrThrow({ where: { id: d.entryId } })).toMatchObject({ status: 'UNPAID' });
        expect((await callback(dtb.refs[0], 'success')).status).toBe(200);
        const rider = await prisma.registration.findFirstOrThrow({ where: { registrationGroupId: d.entryId } });
        expect(rider.status).toBe('PAID');
        expect(rider.bibNumber).toBeTruthy();
        // Again: nothing changes.
        await callback(dtb.refs[0], 'success');
        expect((await prisma.registration.findFirstOrThrow({ where: { registrationGroupId: d.entryId } })).bibNumber).toBe(rider.bibNumber);
    });
});
