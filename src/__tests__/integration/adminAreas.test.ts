/** What each job may open and do. Needs a local test database (npm run test:db). */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import supertest from 'supertest';
import app from '../../index.js';
import { AREAS, type Area } from '../../services/adminAreas.js';
import { prisma } from '../../storage/prisma.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const request = supertest(app);
const hasDb = !!process.env.DATABASE_URL;
const API = '/api/v1/admin';

/** One address of each area. */
const DOOR: Record<Area, string> = {
    checkin: '/checkin?q=ab', bikes: '/bike-hires', registrations: '/registrations', money: '/payments', messages: '/enquiries', events: '/events/2026/readiness',
};
const JOBS: [string, Area[]][] = [
    ['kit desk', ['checkin']], ['bike desk', ['bikes']], ['registrations', ['registrations', 'checkin']], ['money', ['money']], ['messages', ['messages']], ['everything', [...AREAS]],
];

async function clean() {
    await prisma.adminInvite.deleteMany({ where: { email: { endsWith: '@test.local' } } });
    await prisma.notification.deleteMany({ where: { template: 'email:admin-invite' } });
    await removeTestAdmins();
}

describe.skipIf(!hasDb)('Admin areas', () => {
    beforeEach(clean);
    afterAll(clean);

    it.each(JOBS)('%s opens only its own areas', async (_job, areas) => {
        const { headers } = await adminWith('admin', areas);
        for (const area of AREAS) {
            // Both desks use the same search.
            const allowed = areas.includes(area) || (area === 'checkin' && areas.includes('bikes'));
            const res = await request.get(API + DOOR[area]).set(headers);
            expect([area, res.status]).toEqual([area, allowed ? 200 : 403]);
            if (!allowed) expect(res.body.error).toEqual({ code: 'FORBIDDEN', message: 'You do not have access to this. Ask the super admin.' });
        }
        expect((await request.get(`${API}/admins`).set(headers)).status).toBe(403);
    });

    it('someone who can only look opens their areas and changes nothing', async () => {
        const { headers } = await adminWith('viewer', ['messages']);
        expect((await request.get(`${API}/enquiries`).set(headers)).status).toBe(200);
        expect((await request.patch(`${API}/enquiries/x`).set(headers).send({ done: true })).status).toBe(403);
        expect((await request.get(`${API}/exports/enquiries.csv`).set(headers)).status).toBe(403);
    });

    it('a change of areas works on the next request, without signing in again', async () => {
        const boss = await adminWith('super_admin');
        const { admin, headers } = await adminWith('admin', ['money', 'bikes']);
        expect((await request.get(`${API}/payments`).set(headers)).status).toBe(200);

        const changed = await request.patch(`${API}/admins/${admin.id}`).set(boss.headers).send({ areas: ['bikes'] });
        expect(changed.body.admin.areas).toEqual(['bikes']);
        expect((await request.get(`${API}/payments`).set(headers)).status).toBe(403);
        expect((await request.get(`${API}/auth/me`).set(headers)).body.admin.areas).toEqual(['bikes']);
    });

    it('nobody is left with nothing', async () => {
        const boss = await adminWith('super_admin');
        const { admin } = await adminWith('admin', ['bikes']);
        expect((await request.patch(`${API}/admins/${admin.id}`).set(boss.headers).send({ areas: [] })).status).toBe(400);
        expect((await request.patch(`${API}/admins/${admin.id}`).set(boss.headers).send({ areas: ['cash'] })).status).toBe(400);

        const up = await request.patch(`${API}/admins/${admin.id}`).set(boss.headers).send({ role: 'super_admin' });
        expect(up.body.admin.areas).toEqual([...AREAS]);
        const { admin: second } = await adminWith('super_admin', [...AREAS]);
        const down = await request.patch(`${API}/admins/${second.id}`).set(boss.headers).send({ role: 'admin' });
        expect(down.body.admin.areas).toEqual(['checkin', 'bikes', 'registrations', 'money']);
    });

    it('an invite carries the ticks to the new account', async () => {
        const boss = await adminWith('super_admin');
        const invite = (body: object) => request.post(`${API}/admins/invites`).set(boss.headers).send({ name: 'Kit Person', role: 'admin', ...body });
        expect((await invite({ email: 'none@test.local', areas: [] })).status).toBe(400);
        expect((await invite({ email: 'old@test.local' })).body.invite.areas).toEqual(['checkin', 'bikes', 'registrations', 'money']);

        const made = await invite({ email: 'kit@test.local', areas: ['checkin', 'checkin'] });
        expect(made.body.invite.areas).toEqual(['checkin']);
        const mail = await prisma.notification.findFirstOrThrow({ where: { recipient: 'kit@test.local' } });
        const text = (mail.payload as { text: string }).text;
        expect(text).toContain('Kit check-in');
        const token = text.match(/\/admin\/invite\/([\w-]+)/)![1];
        expect((await request.get(`${API}/auth/invite/${token}`)).body.invite.areas).toEqual(['checkin']);
        const accepted = await request.post(`${API}/auth/invite/${token}`).send({ password: 'a-Long-password-1' });
        expect(accepted.body.admin.areas).toEqual(['checkin']);
        const login = await request.post(`${API}/auth/login`).send({ email: 'kit@test.local', password: 'a-Long-password-1' });
        expect(login.body.admin.areas).toEqual(['checkin']);
    });

    it('Messages may write to riders, Events and pricing may change an event', async () => {
        const writer = (await adminWith('admin', ['messages'])).headers;
        const setup = (await adminWith('admin', ['events'])).headers;
        const message = { mode: 'sms', targetEntity: 'custom', customPhones: '0712345678', message: 'Hello' };
        expect((await request.post(`${API}/email/bulk-send`).set(writer).send(message)).body).toMatchObject({ ok: true });
        expect((await request.post(`${API}/email/bulk-send`).set(setup).send(message)).status).toBe(403);
        // 400: allowed in, and told that there is nothing to change.
        expect((await request.patch(`${API}/events/2026`).set(setup).send({ nonsense: 1 })).status).toBe(400);
        expect((await request.patch(`${API}/events/2026`).set(writer).send({ nonsense: 1 })).status).toBe(403);
        expect((await request.post(`${API}/email/trigger-reminders`).set(writer)).status).toBe(403);
    });
});
