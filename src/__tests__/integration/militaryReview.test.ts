/**
 * Military entries are free only once an admin approves them (services/registrations/militaryReview.ts).
 * Needs a local test database (npm run test:db).
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomBytes, randomUUID } from 'crypto';
import bcrypt from 'bcrypt';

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
import { adult, cleanEntries, login, PHONE, request } from '../fixtures/entryFlows.js';

const hasDb = !!process.env.DATABASE_URL;

async function adminAuth(role: 'viewer' | 'admin') {
    const admin = await prisma.admin.create({
        data: { email: `${role}-${randomUUID().slice(0, 8)}@test.local`, name: `${role} tester`, role, passwordHash: await bcrypt.hash('Correct-Horse-1', 4) },
    });
    const token = randomBytes(32).toString('hex');
    await prisma.adminSession.create({ data: { adminId: admin.id, token, expiresAt: new Date(Date.now() + 3_600_000) } });
    return { Authorization: `Bearer ${token}` };
}

/** A logged-in account with a one-rider draft that claims to be military. */
async function militaryDraft() {
    const { headers } = await login();
    await request.put('/api/v1/entries/draft').set(headers).send({ circuitId: 'blitz', type: 'individual' });
    const add = await request.post('/api/v1/entries/draft/riders').set(headers).send({ rider: adult({ isMilitary: true, service: 'KDF', rank: 'Captain', serviceNumber: 'KA123' }) });
    return { headers, draft: add.body.draft, riderId: add.body.draft.riders[0].id as string };
}

const decide = (auth: Record<string, string>, riderId: string, body: Record<string, unknown>) =>
    request.post(`/api/v1/admin/registrations/${riderId}/military`).set(auth).send(body);
const pay = (headers: Record<string, string>, entryId: string) =>
    request.post('/api/v1/registrations/pay/stk-push').set(headers).send({ entryId, phoneNumber: PHONE });

describe.skipIf(!hasDb)('Military entries need an admin', () => {
    beforeEach(async () => {
        process.env.PAYMENT_MODE = 'live';
        dtb.refs.length = 0;
        await cleanEntries();
        await prisma.adminAuditLog.deleteMany({});
        await prisma.adminSession.deleteMany({});
        await prisma.admin.deleteMany({ where: { email: { endsWith: '@test.local' } } });
    });
    afterAll(cleanEntries);

    it('a rank or service number is not proof: the entry waits and cannot be paid or confirmed', async () => {
        const { headers, draft } = await militaryDraft();
        expect(draft.military).toEqual({ status: 'PENDING', note: null });
        expect(draft.pricing.totalAmount).toBeGreaterThan(0);
        expect(draft.ready).toBe(false);
        expect(draft.missing).toEqual([expect.objectContaining({ code: 'MILITARY_PENDING' })]);
        const push = await pay(headers, draft.id);
        expect(push.status).toBe(409);
        expect(push.body.error.code).toBe('ENTRY_INCOMPLETE');
        const confirm = await request.post('/api/v1/entries/draft/confirm').set(headers);
        expect(confirm.status).toBe(409);
        expect(dtb.refs).toHaveLength(0);
        expect((await prisma.registration.findFirstOrThrow({ where: { registrationGroupId: draft.id } })).status).toBe('UNPAID');
    });

    it('an admin approves: the entry is free, confirmed without paying, and the decision is audited', async () => {
        const { headers, draft, riderId } = await militaryDraft();
        const auth = await adminAuth('admin');
        const list = await request.get('/api/v1/admin/registrations/military').set(auth);
        expect(list.status).toBe(200);
        expect(list.body.entries.map((e: { id: string }) => e.id)).toEqual([draft.id]);
        expect(list.body.entries[0].riders[0]).toMatchObject({ service: 'KDF', rank: 'Captain', serviceNumber: 'KA123' });

        const res = await decide(auth, riderId, { decision: 'approve' });
        expect(res.status).toBe(200);
        expect(res.body.entry).toMatchObject({ militaryReview: 'APPROVED', totalAmount: 0 });
        const view = (await request.get('/api/v1/entries/draft').set(headers)).body.draft;
        expect(view).toMatchObject({ military: { status: 'APPROVED', note: null }, ready: true });
        const confirm = await request.post('/api/v1/entries/draft/confirm').set(headers);
        expect(confirm.status).toBe(200);
        expect(confirm.body.entry.status).toBe('PAID');

        await new Promise(r => setTimeout(r, 150));
        const audit = await prisma.adminAuditLog.findMany({ where: { action: 'registration:military-approve' } });
        expect(audit).toHaveLength(1);
        expect(audit[0].entityId).toBe(riderId);
        // A decision is made once.
        expect((await decide(auth, riderId, { decision: 'reject', note: 'Too late' })).status).toBe(409);
    });

    it('an admin rejects with a note: the entry pays the normal price and the rider sees why', async () => {
        const { headers, draft, riderId } = await militaryDraft();
        const auth = await adminAuth('admin');
        expect((await decide(auth, riderId, { decision: 'reject' })).status).toBe(400);
        const res = await decide(auth, riderId, { decision: 'reject', note: 'Service number not found' });
        expect(res.status).toBe(200);
        const view = (await request.get('/api/v1/entries/draft').set(headers)).body.draft;
        expect(view).toMatchObject({ military: { status: 'REJECTED', note: 'Service number not found' }, ready: true });
        expect(view.pricing.totalAmount).toBe(draft.pricing.totalAmount);
        expect((await pay(headers, draft.id)).status).toBe(200);
    });

    it('a viewer cannot decide', async () => {
        const { riderId } = await militaryDraft();
        const res = await decide(await adminAuth('viewer'), riderId, { decision: 'approve' });
        expect(res.status).toBe(403);
        expect((await prisma.registration.findUniqueOrThrow({ where: { id: riderId }, select: { registrationGroup: { select: { militaryReview: true } } } })).registrationGroup?.militaryReview).toBe('PENDING');
    });

    it('removing the military details takes the entry out of the queue at the normal price', async () => {
        const { headers, draft, riderId } = await militaryDraft();
        const edit = await request.patch(`/api/v1/entries/draft/riders/${riderId}`).set(headers).send({ isMilitary: false, service: null, rank: null, serviceNumber: null });
        expect(edit.status).toBe(200);
        expect(edit.body.draft).toMatchObject({ military: null, ready: true });
        expect((await pay(headers, draft.id)).status).toBe(200);
    });

    it('entries from before (2026 military entries) are left exactly as they are', async () => {
        const entry = await prisma.registrationGroup.create({
            data: { eventYear: 2026, type: 'individual', circuitId: 'blitz', status: 'PAID', totalAmount: 0, declaredMilitary: true },
        });
        await prisma.registration.create({
            data: { id: `REG-${randomUUID().slice(0, 8)}`, registrationGroupId: entry.id, eventYear: 2026, circuitId: 'blitz', type: 'individual', status: 'PAID', firstName: 'Old', lastName: 'Soldier', isMilitary: true, totalAmount: 0 },
        });
        const { draft } = await militaryDraft();
        const list = await request.get('/api/v1/admin/registrations/military?year=2026').set(await adminAuth('admin'));
        expect(list.body.entries.map((e: { id: string }) => e.id)).toEqual([draft.id]);
        expect(await prisma.registrationGroup.findUniqueOrThrow({ where: { id: entry.id } })).toMatchObject({ status: 'PAID', totalAmount: 0, militaryReview: null });
    });
    it('a military draft saved before the approval rule cannot be confirmed free without an admin', async () => {
        const { headers, draft } = await militaryDraft();
        // As it was stored under the old rule: no review, priced free.
        await prisma.registrationGroup.update({
            where: { id: draft.id },
            data: { militaryReview: null, totalAmount: 0, pricing: { ...draft.pricing, totalAmount: 0 } },
        });
        await prisma.registration.updateMany({ where: { registrationGroupId: draft.id }, data: { totalAmount: 0, amountKes: 0 } });
        const confirm = await request.post('/api/v1/entries/draft/confirm').set(headers);
        expect(confirm.status).toBe(409);
        expect(confirm.body.error.code).toBe('ENTRY_INCOMPLETE');
        expect((await pay(headers, draft.id)).body.error.code).toBe('ENTRY_INCOMPLETE');
        expect(await prisma.registrationGroup.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: 'UNPAID', militaryReview: 'PENDING' });
        expect(dtb.refs).toHaveLength(0);
    });

    it('an approved draft that changes (another rider, another circuit) waits for approval again, audited', async () => {
        const { headers, riderId } = await militaryDraft();
        const auth = await adminAuth('admin');
        await decide(auth, riderId, { decision: 'approve' });
        // Switch to a team and add a civilian who ticks the military box.
        const team = await request.put('/api/v1/entries/draft').set(headers).send({ circuitId: 'blitz', type: 'team', teamName: 'Civvies' });
        expect(team.body.draft.military.status).toBe('PENDING');
        await decide(auth, riderId, { decision: 'approve' });
        const add = await request.post('/api/v1/entries/draft/riders').set(headers).send({ rider: adult({ isMilitary: true }) });
        expect(add.body.draft.military.status).toBe('PENDING');
        expect(add.body.draft.pricing.totalAmount).toBeGreaterThan(0);
        expect((await request.post('/api/v1/entries/draft/confirm').set(headers)).status).toBe(409);
        expect(await prisma.adminAuditLog.count({ where: { action: 'registration:military-approval-reset' } })).toBe(2);
    });

    it('editing an approved rider on the account page keeps the entry free', async () => {
        const { headers, draft, riderId } = await militaryDraft();
        await decide(await adminAuth('admin'), riderId, { decision: 'approve' });
        const edit = await request.patch(`/api/v1/me/riders/${riderId}`).set(headers).send({ dob: '1985-03-03' });
        expect(edit.status).toBe(200);
        expect(edit.body.totalAmount).toBe(0);
        expect(await prisma.registrationGroup.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ militaryReview: 'APPROVED', totalAmount: 0 });
    });
});
