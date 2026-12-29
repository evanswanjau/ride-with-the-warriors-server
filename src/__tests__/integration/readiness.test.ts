/** What must be in place before registration opens. Needs a local test database. */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import { clearPricingCache } from '../../services/pricing.js';
import { request } from '../fixtures/entryFlows.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const YEAR = 2027;
/** Still ahead whenever the tests run. */
const RIDE_DAY = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
type Check = { key: string; ok: boolean; message: string };

describe.skipIf(!process.env.DATABASE_URL)('ready to open', () => {
    let headers: Record<string, string>;
    const clean = async () => {
        await prisma.pricingCategory.deleteMany({ where: { eventYear: YEAR } });
        await prisma.eventCircuit.deleteMany({ where: { eventYear: YEAR } });
        await prisma.event.deleteMany({ where: { year: YEAR } });
        await removeTestAdmins();
        clearPricingCache();
    };
    beforeEach(async () => { await clean(); headers = (await adminWith('super_admin')).headers; });
    afterAll(clean);

    const create = (over: object = {}) => request.post('/api/v1/admin/events').set(headers).send({ year: YEAR, ...over });
    const open = (what = 'registration') => request.post(`/api/v1/admin/events/${YEAR}/${what}/open`).set(headers);
    const readiness = async () => {
        const { body } = await request.get(`/api/v1/admin/events/${YEAR}/readiness`).set(headers);
        return { ready: body.ready as boolean, failing: (body.checks as Check[]).filter(c => !c.ok).map(c => c.key) };
    };

    it('a new year starts with 2,000 places and last year\'s prices; an admin may choose another limit', async () => {
        await prisma.event.update({ where: { year: 2026 }, data: { rafflePrice: 1100, bikeHirePrice: 1600 } });
        try {
            expect((await create()).body.event).toMatchObject({ riderCap: 2000, rafflePrice: 1100, bikeHirePrice: 1600 });
        } finally {
            await prisma.event.update({ where: { year: 2026 }, data: { rafflePrice: 1000, bikeHirePrice: 1500 } });
        }
        await clean();
        headers = (await adminWith('super_admin')).headers;
        expect((await create({ riderCap: null })).body.event.riderCap).toBeNull();
    });

    it('registration and the raffle cannot open without a ride date', async () => {
        await create();
        for (const what of ['registration', 'raffle']) {
            const res = await open(what);
            expect(res.status).toBe(400);
            expect(res.body.error.code).toBe('NO_DATE');
        }
        await request.patch(`/api/v1/admin/events/${YEAR}`).set(headers).send({ date: RIDE_DAY });
        expect((await open()).status).toBe(200);
        // Nor can the date be taken away while people register.
        const res = await request.patch(`/api/v1/admin/events/${YEAR}`).set(headers).send({ date: null });
        expect(res.body.error?.code).toBe('NO_DATE');
    });

    it('lists what is missing, in the order to fix it', async () => {
        await create({ riderCap: null });
        expect(await readiness()).toEqual({ ready: false, failing: ['date', 'place', 'riderCap', 'announcements'] });
        await request.patch(`/api/v1/admin/events/${YEAR}`).set(headers).send({ date: RIDE_DAY, location: 'Ulinzi', riderCap: 2000, announcementsOn: true });
        expect(await readiness()).toEqual({ ready: true, failing: [] });
        expect((await request.get('/api/v1/admin/events/2031/readiness').set(headers)).status).toBe(404);
    });

    it('finds a circuit without a price and bib numbers used by two categories', async () => {
        await create({ date: RIDE_DAY, location: 'Ulinzi' });
        await prisma.pricingCategory.deleteMany({ where: { eventYear: YEAR, circuitId: 'recon', type: 'team' } });
        await prisma.pricingCategory.updateMany({ where: { eventYear: YEAR, categoryName: 'Cubs' }, data: { regRange: 'C250–C320' } });
        expect((await readiness()).failing).toEqual(['prices', 'bibRanges', 'announcements']);
        await prisma.eventCircuit.deleteMany({ where: { eventYear: YEAR } });
        expect((await readiness()).failing).toContain('circuits');
    });
});
