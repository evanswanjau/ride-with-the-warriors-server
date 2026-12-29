/**
 * Admin Events: only a super admin changes events; feedback opens and closes like
 * registration and the raffle. Needs a local test database (npm run test:db).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import supertest from 'supertest';
import app from '../../../index.js';
import { prisma } from '../../../storage/prisma.js';
import { clearPricingCache } from '../../../services/pricing.js';
import { adminWith, removeTestAdmins } from '../adminHelpers.js';

const request = supertest(app);
const hasDb = !!process.env.DATABASE_URL;
const YEAR = 2027;

async function cleanup() {
    await prisma.pricingCategory.deleteMany({ where: { eventYear: YEAR } });
    await prisma.eventCircuit.deleteMany({ where: { eventYear: YEAR } });
    await prisma.event.deleteMany({ where: { year: YEAR } });
    await removeTestAdmins();
    clearPricingCache();
}

describe.skipIf(!hasDb)('Admin events: who can change them', () => {
    beforeEach(cleanup);
    afterAll(cleanup);

    it('without the Events and pricing area, or only looking, events cannot be changed', async () => {
        const { headers: admin } = await adminWith('admin', ['registrations', 'money', 'messages']);
        const { headers: viewer } = await adminWith('viewer');

        expect((await request.get('/api/v1/admin/events').set(viewer)).status).toBe(200);
        for (const h of [admin, viewer]) {
            expect((await request.post('/api/v1/admin/events').set(h).send({ year: YEAR })).status).toBe(403);
            expect((await request.patch('/api/v1/admin/events/2026').set(h).send({ location: 'X' })).status).toBe(403);
            expect((await request.post('/api/v1/admin/events/2026/feedback/open').set(h)).status).toBe(403);
        }
        expect(await prisma.event.count({ where: { year: YEAR } })).toBe(0);
    });

    it('a super admin opens and closes feedback, for a past year too', async () => {
        const { headers } = await adminWith('super_admin');
        await request.post('/api/v1/admin/events').set(headers).send({ year: YEAR });

        const opened = await request.post('/api/v1/admin/events/2026/feedback/open').set(headers);
        expect(opened.status).toBe(200);
        expect(opened.body.event).toMatchObject({ year: 2026, feedbackOpen: true, feedbackClosesAt: null });
        expect(opened.body.event.feedbackOpensAt).toBeTruthy();

        const closed = await request.post('/api/v1/admin/events/2026/feedback/close').set(headers);
        expect(closed.body.event.feedbackOpen).toBe(false);

        // Registration still opens only for the current year.
        expect((await request.post('/api/v1/admin/events/2026/registration/open').set(headers)).body.error.code).toBe('NOT_CURRENT');
        expect((await request.post('/api/v1/admin/events/2026/nonsense/open').set(headers)).status).toBe(404);
        await prisma.event.update({ where: { year: 2026 }, data: { feedbackOpensAt: null, feedbackClosesAt: null } });
    });

    it('the events list carries the feedback window for the edit form', async () => {
        const { headers } = await adminWith('super_admin');
        await request.post('/api/v1/admin/events').set(headers).send({ year: YEAR, feedbackOpensAt: '2027-05-10T06:00:00.000Z' });
        const list = await request.get('/api/v1/admin/events').set(headers);
        expect(list.body.events[0]).toMatchObject({ year: YEAR, current: true, feedbackOpensAt: '2027-05-10T06:00:00.000Z', feedbackClosesAt: null });
    });

    describe('the Open button', () => {
        const DAY = 24 * 3600_000;
        const ago = (ms: number) => new Date(Date.now() - ms);
        const ahead = (ms: number) => new Date(Date.now() + ms);
        const make = async (data: object) => {
            const { headers } = await adminWith('super_admin');
            // Prices and circuits are copied from 2026.
            expect((await request.post('/api/v1/admin/events').set(headers).send({ year: YEAR, date: `${new Date().getUTCFullYear() + 1}-12-01` })).status).toBe(201);
            await prisma.event.update({ where: { year: YEAR }, data });
            return async (what = 'registration', action = 'open') => {
                const res = await request.post(`/api/v1/admin/events/${YEAR}/${what}/${action}`).set(headers);
                expect(res.status).toBe(200);
                return prisma.event.findUniqueOrThrow({ where: { year: YEAR } });
            };
        };
        const isNow = (d: Date | null) => expect(Math.abs(Date.now() - d!.getTime())).toBeLessThan(10_000);

        it('keeps a closing time that is ahead, and removes one that has passed', async () => {
            const closesAt = ahead(30 * DAY);
            const press = await make({ registrationClosesAt: closesAt });
            expect((await press()).registrationClosesAt).toEqual(closesAt);
            await prisma.event.update({ where: { year: YEAR }, data: { registrationClosesAt: ago(1000) } });
            expect((await press()).registrationClosesAt).toBeNull();
        });

        it('opened by mistake, closed, and opened for real: the opening time starts again', async () => {
            const press = await make({ registrationOpensAt: ago(4 * DAY), registrationClosesAt: ago(3 * DAY) });
            const event = await press();
            isNow(event.registrationOpensAt);
            expect(event.registrationClosesAt).toBeNull();
        });

        it('keeps the opening time when registration is open, or the opening message has gone', async () => {
            const opensAt = ago(4 * DAY);
            const press = await make({ registrationOpensAt: opensAt });
            expect((await press()).registrationOpensAt).toEqual(opensAt);
            await prisma.event.update({ where: { year: YEAR }, data: { registrationClosesAt: ago(DAY), openingSentAt: ago(3 * DAY) } });
            expect((await press()).registrationOpensAt).toEqual(opensAt);
        });

        it('before the opening time, it opens now', async () => {
            const press = await make({ registrationOpensAt: ahead(DAY) });
            isNow((await press()).registrationOpensAt);
        });

        it('the raffle and feedback stay as they were: the closing time goes, the opening time stays', async () => {
            const opensAt = ago(4 * DAY);
            const press = await make({ raffleOpensAt: opensAt, raffleClosesAt: ahead(DAY), feedbackOpensAt: opensAt, feedbackClosesAt: ago(DAY) });
            expect(await press('raffle')).toMatchObject({ raffleOpensAt: opensAt, raffleClosesAt: null });
            expect(await press('feedback')).toMatchObject({ feedbackOpensAt: opensAt, feedbackClosesAt: null });
        });
    });
});
