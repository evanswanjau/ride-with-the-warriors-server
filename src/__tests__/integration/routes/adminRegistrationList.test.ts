/**
 * The admin Registrations list: search, combined filters, tick-list counts, money totals,
 * sorting, the export that follows them, one rider with their entry, and the rule that only
 * the cancel action cancels. Needs a local test database (npm run test:db).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import supertest from 'supertest';
import app from '../../../index.js';
import { prisma } from '../../../storage/prisma.js';
import { syncRiderModel } from '../../../services/backfills/riderModel.js';
import { adminWith, removeTestAdmins } from '../adminHelpers.js';

const request = supertest(app);
const hasDb = !!process.env.DATABASE_URL;
const DAY = 86_400_000;
const NOW = Date.now();
const daysAgo = (n: number) => new Date(NOW - n * DAY);
/** A birth date that makes someone `age` today (their birthday was yesterday). */
const bornYearsAgo = (age: number) => {
    const d = new Date(NOW - DAY);
    d.setUTCFullYear(d.getUTCFullYear() - age);
    return d.toISOString().slice(0, 10);
};

type Extra = Record<string, unknown>;
const rider = (id: string, firstName: string, lastName: string, extra: Extra = {}) => ({
    id: `LST-${id}`, eventYear: 2026, circuitId: 'blitz', type: 'individual', status: 'PAID' as const, groupId: `LG-${id}`,
    firstName, lastName, category: 'Vanguard', totalAmount: 2000, amountKes: 2000, gender: 'male', tshirtSize: 'M',
    dob: bornYearsAgo(30), dobDate: new Date(bornYearsAgo(30)), createdAt: daysAgo(1), ...extra,
});
const RIDERS = [
    rider('kip', 'Kiptoo', 'Owino', { phoneNumber: '254700010486', idNumber: '30000486', email: 'kiptoo@example.com', status: 'UNPAID', createdAt: daysAgo(10), bibNumber: null }),
    rider('near', 'Collins', 'Ochieng', { phoneNumber: '254700010487', idNumber: '30000487', bibNumber: '4860', tshirtSize: 'L', dob: bornYearsAgo(17), dobDate: new Date(bornYearsAgo(17)) }),
    rider('old', 'Zawadi', 'Abdi', { phoneNumber: '0711222333', idNumber: 'AK0456789', gender: 'female', category: 'Airborne', status: 'COMPLEMENTARY', amountKes: 0, totalAmount: 0, isMilitary: true, service: 'Kenya Army', rank: 'Major', serviceNumber: 'SN-77', unit: '1 KR' }),
    rider('hand', 'Achieng', 'Baraka', { phoneNumber: '254722000111', gender: 'female', status: 'CONFIRMED', circuitId: 'recon', category: 'Individual', dob: bornYearsAgo(56), dobDate: new Date(bornYearsAgo(56)) }),
    rider('gone', 'Mutua', 'Kilonzo', { phoneNumber: '254733000111', status: 'CANCELLED', createdAt: daysAgo(20) }),
    ...[0, 1, 2].map(i => rider(`team${i}`, ['Faith', 'Njeri', 'Victor'][i], 'Wambui', {
        groupId: 'LG-team', type: 'team', teamName: 'Karen Wheelers 453', circuitId: 'recon', category: 'Recon Team', isCaptain: i === 0, position: i,
        phoneNumber: `25470055500${i}`, status: 'UNPAID', totalAmount: i === 0 ? 5400 : 0, amountKes: 1800, tshirtSize: 'S', gender: 'female', createdAt: daysAgo(3),
    })),
];

async function cleanup() {
    await prisma.adminAuditLog.deleteMany({ where: { action: { startsWith: 'registration:' } } });
    await prisma.payment.deleteMany({ where: { registrationGroup: { registrations: { some: { id: { startsWith: 'LST-' } } } } } });
    await prisma.bikeHire.deleteMany({ where: { registrationId: { startsWith: 'LST-' } } });
    // Riders other test files left behind would be counted too.
    await prisma.registration.deleteMany({});
    await prisma.registrationGroup.deleteMany({ where: { registrations: { none: {} } } });
    await removeTestAdmins();
}

describe.skipIf(!hasDb)('Admin registrations list', () => {
    let viewer: { Authorization: string };
    let admin: { Authorization: string };
    const get = (query: Extra, path = '') => request.get(`/api/v1/admin/registrations${path}`).query({ year: 2026, limit: 100, ...query }).set(viewer);
    const ids = async (query: Extra) => {
        const res = await get(query);
        expect(res.status).toBe(200);
        return res.body.registrations.map((r: { id: string }) => r.id.slice(4));
    };
    const sorted = async (query: Extra) => (await ids(query)).sort();

    beforeAll(async () => {
        await cleanup();
        viewer = (await adminWith('viewer')).headers;
        admin = (await adminWith('admin')).headers;
        await prisma.registration.createMany({ data: RIDERS });
        await syncRiderModel(RIDERS.map(r => r.id));
        await prisma.bikeHire.create({ data: { registrationId: 'LST-near', amount: 1500, eventYear: 2026, status: 'PAID' } });
    });
    afterAll(cleanup);

    describe('search', () => {
        it.each(['0700010486', '+254700010486', '0700 010 486', '254 700 010 486', '700010486', '+254 (0)700-010-486', '254700010486', 'kiptoo 0700 010 486', '0700 010 486 kiptoo'])('finds one rider by phone typed as %s', async (typed) => {
            expect(await ids({ search: typed })).toEqual(['kip']);
        });

        it('finds a phone while it is still being typed, and one stored the local way', async () => {
            expect(await sorted({ search: '0700 010 4' })).toEqual(['kip', 'near']);
            expect(await sorted({ search: '254 700 010' })).toEqual(['kip', 'near']);
            expect(await ids({ search: '+254 711 222 333' })).toEqual(['old']);
        });

        it('finds ID and passport numbers', async () => {
            expect(await ids({ search: '30000486' })).toEqual(['kip']);
            expect(await ids({ search: 'ak0456789' })).toEqual(['old']);
        });

        it('keeps names in any order, email, team, bib and reference working', async () => {
            expect(await ids({ search: 'owino kiptoo' })).toEqual(['kip']);
            expect(await ids({ search: 'KIPTOO@example' })).toEqual(['kip']);
            expect(await sorted({ search: 'karen wheelers 453' })).toEqual(['team0', 'team1', 'team2']);
            expect(await ids({ search: 'wheelers victor' })).toEqual(['team2']);
            expect(await ids({ search: '4860' })).toEqual(['near']);
            expect(await ids({ search: 'LST-hand' })).toEqual(['hand']);
            expect(await ids({ search: 'nobody' })).toEqual([]);
        });
    });

    describe('filters', () => {
        it.each<[string, Extra, string[]]>([
            ['circuit', { circuitId: 'recon' }, ['hand', 'team0', 'team1', 'team2']],
            ['several circuits', { circuitId: 'recon,blitz', category: 'Individual,Airborne' }, ['hand', 'old']],
            ['entry type', { type: 'team' }, ['team0', 'team1', 'team2']],
            ['military', { isMilitary: 'true' }, ['old']],
            ['not military', { isMilitary: 'false', circuitId: 'blitz' }, ['gone', 'kip', 'near']],
            ['both military and not', { isMilitary: 'true,false', category: 'Airborne' }, ['old']],
            ['free', { place: 'COMPLEMENTARY' }, ['old']],
            ['paid or by hand', { place: 'PAID,CONFIRMED' }, ['hand', 'near']],
            ['gender', { gender: 'female', type: 'individual' }, ['hand', 'old']],
            ['under 18', { age: '<18' }, ['near']],
            ['56 and over, or under 18', { age: '55+,<18' }, ['hand', 'near']],
            ['kit size', { kit: 'L,S' }, ['near', 'team0', 'team1', 'team2']],
            ['hire bike', { bike: 'true' }, ['near']],
            ['not paid for over 7 days', { late: 'true' }, ['kip']],
            ['everything at once', { circuitId: 'blitz', gender: 'male', kit: 'M', age: '26-35', bike: 'false', status: 'UNPAID', search: 'owino' }, ['kip']],
            ['an unknown value matches nobody', { status: 'NOPE' }, []],
            ['an unknown age matches nobody', { age: '200' }, []],
        ])('%s', async (_name, query, expected) => {
            expect(await sorted(query)).toEqual(expected);
        });

        it('dates are whole Kenyan days, both ends included', async () => {
            // 21:30 UTC on 1 March is already 2 March in Kenya.
            await prisma.registration.update({ where: { id: 'LST-hand' }, data: { createdAt: new Date('2026-03-01T21:30:00Z') } });
            expect(await ids({ dateFrom: '2026-03-02', dateTo: '2026-03-02' })).toEqual(['hand']);
            expect(await ids({ dateFrom: '2026-03-01', dateTo: '2026-03-01' })).toEqual([]);
            expect(await ids({ dateFrom: '2026-03-03', dateTo: '2026-03-31' })).toEqual([]);
            await prisma.registration.update({ where: { id: 'LST-hand' }, data: { createdAt: daysAgo(1) } });
        });
    });

    it('adds up the filtered list, and counts each status for the tabs', async () => {
        const all = await get({});
        expect(all.body.totals).toEqual({ riders: 8, paidKes: 4000, unpaidKes: 7400 });
        expect(all.body.counts).toEqual({ PAID: 1, UNPAID: 4, CONFIRMED: 1, COMPLEMENTARY: 1, CANCELLED: 1 });
        expect(all.body.lateCount).toBe(1);

        const unpaid = await get({ status: 'UNPAID', circuitId: 'recon' });
        expect(unpaid.body.totals).toEqual({ riders: 3, paidKes: 0, unpaidKes: 5400 });
        // The tabs keep their numbers when one of them is chosen, but follow the other filters.
        expect(unpaid.body.counts).toEqual({ UNPAID: 3, CONFIRMED: 1 });
        expect(unpaid.body.lateCount).toBe(0);
        expect((await get({ late: 'true' })).body.counts).toEqual(all.body.counts);
    });

    it('counts the options of each tick list, leaving that filter itself out', async () => {
        const count = (rows: { value: string; count: number }[]) => Object.fromEntries(rows.map(r => [r.value, r.count]));
        const res = await get({ circuitId: 'blitz', status: 'PAID,COMPLEMENTARY,CONFIRMED,UNPAID' }, '/options');
        expect(res.status).toBe(200);
        const o = res.body.options;
        expect(count(o.circuitId)).toEqual({ blitz: 3, recon: 4 });
        expect(count(o.category)).toEqual({ Vanguard: 2, Airborne: 1 });
        expect(count(o.type)).toEqual({ individual: 3 });
        expect(count(o.isMilitary)).toEqual({ true: 1, false: 2 });
        expect(count(o.place)).toEqual({ PAID: 1, COMPLEMENTARY: 1, CONFIRMED: 0 });
        expect(count(o.gender)).toEqual({ male: 2, female: 1 });
        expect(count(o.age)).toEqual({ '<18': 1, '18-25': 0, '26-35': 2, '36-45': 0, '46-55': 0, '55+': 0 });
        expect(count(o.kit)).toEqual({ M: 2, L: 1 });
        expect(count(o.bike)).toEqual({ true: 1, false: 2 });
    });

    it('sorts by name, amount and date, both ways, and pages without repeats', async () => {
        expect((await ids({ sort: 'name' })).slice(0, 3)).toEqual(['hand', 'near', 'team0']);
        expect((await ids({ sort: 'name', dir: 'desc' }))[0]).toBe('old');
        expect((await ids({ sort: 'amount', dir: 'desc' }))[0]).toBe('team0');
        expect((await ids({ sort: 'registered', dir: 'asc' })).slice(0, 2)).toEqual(['gone', 'kip']);
        const pages = [...await ids({ limit: 3, page: 1 }), ...await ids({ limit: 3, page: 2 }), ...await ids({ limit: 3, page: 3 })];
        expect(new Set(pages).size).toBe(8);
        // A team stays together, captain first.
        const list = await ids({});
        expect(list.slice(list.indexOf('team0'), list.indexOf('team0') + 3)).toEqual(['team0', 'team1', 'team2']);
    });

    it('exports what the filters show, with the military details', async () => {
        const csv = async (query: Extra) => {
            const res = await request.get('/api/v1/admin/exports/registrations.csv').query({ year: 2026, ...query }).set(viewer);
            expect(res.status).toBe(200);
            return res.text.replace(/^\uFEFF/, '').trim().split('\r\n');
        };
        expect(await csv({})).toHaveLength(9);
        const [header, ...rows] = await csv({ isMilitary: 'true', search: 'abdi zawadi' });
        expect(header).toContain('"service","rank","serviceNumber","unit"');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toContain('"Kenya Army","Major","SN-77","1 KR"');
        expect(await csv({ late: 'true' })).toHaveLength(2);
    });

    describe('one rider', () => {
        it('comes with their entry and everyone in it', async () => {
            const res = await request.get('/api/v1/admin/registrations/LST-team1').set(viewer);
            expect(res.status).toBe(200);
            expect(res.body.registration).toMatchObject({ id: 'LST-team1', firstName: 'Njeri', teamName: 'Karen Wheelers 453' });
            expect(res.body.registration.registrationGroup).toBeUndefined();
            expect(res.body.entry).toMatchObject({ type: 'team', teamName: 'Karen Wheelers 453', paidKes: 0 });
            expect(res.body.entry.riders.map((r: { id: string; isCaptain: boolean }) => [r.id, r.isCaptain])).toEqual([['LST-team0', true], ['LST-team1', false], ['LST-team2', false]]);
            const near = await request.get('/api/v1/admin/registrations/LST-near').set(viewer);
            expect(near.body.entry.paidKes).toBe(2000);
            expect(near.body.bikeHire).toMatchObject({ status: 'PAID' });
            expect((await request.get('/api/v1/admin/registrations/LST-missing').set(viewer)).status).toBe(404);
            expect((await request.get('/api/v1/admin/registrations/LST-near')).status).toBe(401);
        });
    });

    describe('changes', () => {
        it('a plain status change cannot cancel; other changes are kept with from, to and why', async () => {
            const refused = await request.patch('/api/v1/admin/registrations/LST-team0').set(admin).send({ status: 'CANCELLED' });
            expect(refused.status).toBe(400);
            expect(refused.body.error.code).toBe('USE_CANCEL');
            expect((await prisma.registration.findUniqueOrThrow({ where: { id: 'LST-team0' } })).status).toBe('UNPAID');

            const ok = await request.patch('/api/v1/admin/registrations/LST-gone').set(admin).send({ status: 'UNPAID', reason: 'Cancelled by mistake' });
            expect(ok.status).toBe(200);
            const audit = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: 'registration:change-status', entityId: 'LST-gone' } });
            expect(audit.details).toMatchObject({ from: 'CANCELLED', to: 'UNPAID', reason: 'Cancelled by mistake' });
        });

        it('cancelling frees the account to start a new entry', async () => {
            const row = await prisma.registration.findUniqueOrThrow({ where: { id: 'LST-team0' } });
            await prisma.registrationGroup.update({ where: { id: row.registrationGroupId! }, data: { draftKey: 'acc:2026' } });
            const res = await request.post('/api/v1/admin/registrations/LST-team0/cancel').set(admin).send({ reason: 'Team withdrew' });
            expect(res.body.cancelled).toBe(3);
            expect(await prisma.registrationGroup.findUniqueOrThrow({ where: { id: row.registrationGroupId! } })).toMatchObject({ status: 'CANCELLED', draftKey: null });
            const back = await request.patch('/api/v1/admin/registrations/LST-team0').set(admin).send({ status: 'UNPAID' });
            expect(back.status).toBe(200);
            expect(await prisma.registration.findUniqueOrThrow({ where: { id: 'LST-team0' } })).toMatchObject({ status: 'UNPAID', cancelledAt: null, cancelledBy: null });
        });

        it('an edited phone is stored the one way the rest of the site uses, and a wrong one is refused', async () => {
            const edit = (body: Extra) => request.patch('/api/v1/admin/registrations/LST-kip/details').set(admin).send({ reason: 'New number', ...body });
            expect((await edit({ phoneNumber: '0700 01' })).status).toBe(400);
            expect((await edit({ phoneNumber: '0700 010 999' })).status).toBe(200);
            expect((await prisma.registration.findUniqueOrThrow({ where: { id: 'LST-kip' } })).phoneNumber).toBe('254700010999');
            expect((await edit({ phoneNumber: '+254 700 010 999' })).body.changed).toEqual([]);
        });
    });
});
