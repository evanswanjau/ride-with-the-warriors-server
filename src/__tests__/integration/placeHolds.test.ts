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
import { EXPIRE_AFTER_MS, finishPaidEntries } from '../../services/payments.js';
import { reviewMilitary } from '../../services/registrations/militaryReview.js';
import { createEntry } from '../../services/registrations/entries.js';
import type { ValidPayload } from '../../validation/registrationSchemas.js';
import type { PricingResult } from '../../services/pricing.js';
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
        expect(refused.body.error).toEqual({
            code: 'PLACES_HELD',
            message: expect.stringMatching(/being paid for/),
            details: { retryAfterSeconds: expect.any(Number) },
        });
        // Until the first prompt's hold ends (30 minutes).
        expect(refused.body.error.details.retryAfterSeconds).toBeGreaterThan(PLACE_HOLD_MS / 1000 - 60);
        expect(refused.body.error.details.retryAfterSeconds).toBeLessThanOrEqual(PLACE_HOLD_MS / 1000);
        expect(dtb.refs).toHaveLength(1);
    });

    it('prompts at the same moment never hold more places than the cap', async () => {
        await setCap(2);
        const drafts = await Promise.all([0, 1, 2, 3, 4].map(() => readyDraft()));
        const answers = await Promise.all(drafts.map(pay));
        expect(answers.filter(a => a.status === 200)).toHaveLength(2);
        expect(answers.filter(a => a.status === 409 && a.body.error.code === 'PLACES_HELD')).toHaveLength(3);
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
    it('a place is held for as long as the payment attempt counts, so a late payment keeps its place', () => {
        expect(PLACE_HOLD_MS).toBe(EXPIRE_AFTER_MS);
    });

    it('a free (approved military) entry cannot take a place another prompt holds', async () => {
        await setCap(1);
        const paying = await readyDraft();
        expect((await pay(paying)).status).toBe(200);
        const { headers } = await login();
        await request.put('/api/v1/entries/draft').set(headers).send({ circuitId: 'blitz', type: 'individual' });
        const add = await request.post('/api/v1/entries/draft/riders').set(headers).send({ rider: adult({ isMilitary: true, serviceNumber: 'KA9' }) });
        await reviewMilitary(add.body.draft.riders[0].id, 'approve', 'admin@test.local');
        const confirm = await request.post('/api/v1/entries/draft/confirm').set(headers);
        expect(confirm.status).toBe(409);
        expect(confirm.body.error.code).toBe('PLACES_HELD');
        expect(confirm.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
        await callback(dtb.refs[0], 'success');
        expect(await prisma.registration.count({ where: { status: 'PAID' } })).toBe(1);
    });

    it('a success callback and a second "Pay" on the same entry at the same moment never leave it paid without a bib', async () => {
        await setCap(50);
        const drafts = await Promise.all(Array.from({ length: 8 }, () => readyDraft()));
        for (const d of drafts) expect((await pay(d)).status).toBe(200);
        const answers = await Promise.all(drafts.flatMap((d, i) => [callback(dtb.refs[i], 'success'), pay(d), pay(d)]));
        expect(answers.filter(a => a.status >= 500)).toHaveLength(0);
        const entries = await prisma.registrationGroup.findMany({ where: { id: { in: drafts.map(d => d.entryId) } }, include: { registrations: true } });
        expect(entries.every(e => e.status === 'PAID' && e.registrations.every(r => r.status === 'PAID' && r.bibNumber))).toBe(true);
    });

    it('a paid payment whose entry stayed unpaid is finished by the every-minute job', async () => {
        const d = await readyDraft();
        await pay(d);
        // As if the settle was stopped after the payment was marked PAID, and no callback came again.
        await prisma.payment.update({ where: { checkoutRequestId: dtb.refs[0] }, data: { status: 'PAID', mpesaReceiptNumber: 'QZX1234567' } });
        await prisma.$executeRaw`UPDATE "Payment" SET "updatedAt" = now() - interval '5 minutes' WHERE "checkoutRequestId" = ${dtb.refs[0]}`;
        const res = await request.get('/api/cron/notifications').set('Authorization', `Bearer ${process.env.CRON_SECRET}`);
        expect(res.body.finishedEntries).toBe(1);
        const rider = await prisma.registration.findFirstOrThrow({ where: { registrationGroupId: d.entryId } });
        expect(rider).toMatchObject({ status: 'PAID' });
        expect(rider.bibNumber).toBeTruthy();
        expect(await finishPaidEntries()).toBe(0);
    });
    it('"Pay" again after the money went through asks for nothing, even before the entry is settled', async () => {
        const d = await readyDraft();
        await pay(d);
        // The payment is PAID; the entry is still being settled.
        await prisma.payment.update({ where: { checkoutRequestId: dtb.refs[0] }, data: { status: 'PAID' } });
        const again = await pay(d);
        expect(again.status).toBe(400);
        expect(again.body.error.code).toBe('ALREADY_PAID');
        expect(dtb.refs).toHaveLength(1);
        await callback(dtb.refs[0], 'success');
        const after = await pay(d);
        expect(after.body.error.code).toBe('ALREADY_PAID');
        expect(dtb.refs).toHaveLength(1);
    });
    it('truly full (paid riders take every place) stays RIDER_CAP_REACHED', async () => {
        await setCap(1);
        const first = await readyDraft();
        const second = await readyDraft();
        await pay(first);
        await callback(dtb.refs[0], 'success');
        const refused = await pay(second);
        expect(refused.body.error.code).toBe('RIDER_CAP_REACHED');
        expect(refused.body.error.details).toBeUndefined();
    });

    it('an entry created paid (old form) is refused with PLACES_HELD while the last place is held', async () => {
        await setCap(1);
        expect((await pay(await readyDraft())).status).toBe(200);
        const { year } = await prisma.event.findFirstOrThrow({ orderBy: { year: 'desc' }, select: { year: true } });
        const made = createEntry({
            eventYear: year, circuitId: 'blitz', type: 'individual', status: 'PAID',
            payload: { riderDetails: adult() } as unknown as ValidPayload,
            pricing: { totalAmount: 0, lineItems: [] } as unknown as PricingResult, classifications: [],
            accountId: (await login()).accountId, bikeHirePrice: 0, riderCap: 1,
        });
        await expect(made).rejects.toMatchObject({ code: 'PLACES_HELD', status: 409, details: { retryAfterSeconds: expect.any(Number) } });
    });
});
