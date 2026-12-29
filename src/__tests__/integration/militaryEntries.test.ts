/**
 * Military entries are free when declared and confirmed straight away; admins only see them
 * (services/registrations/militaryEntries.ts). Needs a local test database (npm run test:db).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'crypto';
import bcrypt from 'bcrypt';
import { AREAS } from '../../services/adminAreas.js';
import { prisma } from '../../storage/prisma.js';
import { adult, cleanEntries, login, request } from '../fixtures/entryFlows.js';

const hasDb = !!process.env.DATABASE_URL;

async function adminAuth(role: 'viewer' | 'admin') {
    const admin = await prisma.admin.create({
        data: { email: `${role}-${randomUUID().slice(0, 8)}@test.local`, name: `${role} tester`, role, areas: [...AREAS], passwordHash: await bcrypt.hash('Correct-Horse-1', 4) },
    });
    const token = randomBytes(32).toString('hex');
    await prisma.adminSession.create({ data: { adminId: admin.id, token, expiresAt: new Date(Date.now() + 3_600_000) } });
    return { Authorization: `Bearer ${token}` };
}

describe.skipIf(!hasDb)('Military entries', () => {
    beforeEach(async () => {
        await cleanEntries();
        await prisma.adminSession.deleteMany({});
        await prisma.admin.deleteMany({ where: { email: { endsWith: '@test.local' } } });
    });
    afterAll(cleanEntries);

    it('a declared military entry is free and confirmed at once; admins see it in a read-only list', async () => {
        const { headers } = await login();
        await request.put('/api/v1/entries/draft').set(headers).send({ circuitId: 'blitz', type: 'individual' });
        const add = await request.post('/api/v1/entries/draft/riders').set(headers).send({ rider: adult({ isMilitary: true, service: 'KDF', rank: 'Captain', serviceNumber: 'KA123' }) });
        expect(add.body.draft).toMatchObject({ ready: true, missing: [] });
        expect(add.body.draft.pricing.totalAmount).toBe(0);
        const confirm = await request.post('/api/v1/entries/draft/confirm').set(headers);
        expect(confirm.status).toBe(200);
        expect(confirm.body.entry.status).toBe('PAID');

        const civilian = await login();
        await request.put('/api/v1/entries/draft').set(civilian.headers).send({ circuitId: 'blitz', type: 'individual' });
        await request.post('/api/v1/entries/draft/riders').set(civilian.headers).send({ rider: adult() });

        const viewer = await adminAuth('viewer');
        const list = await request.get('/api/v1/admin/registrations/military?year=2026').set(viewer);
        expect(list.status).toBe(200);
        expect(list.body).toMatchObject({ year: 2026, total: 1 });
        expect(list.body.entries[0]).toMatchObject({ id: add.body.draft.id, status: 'PAID', totalAmount: 0 });
        expect(list.body.entries[0].riders[0]).toMatchObject({ service: 'KDF', rank: 'Captain', serviceNumber: 'KA123', status: 'PAID' });
    });

    it('there is no approve or reject route any more', async () => {
        const res = await request.post(`/api/v1/admin/registrations/${randomUUID()}/military`).set(await adminAuth('admin')).send({ decision: 'approve' });
        expect(res.status).toBe(404);
    });
});
