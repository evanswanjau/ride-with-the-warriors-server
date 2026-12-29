/**
 * Without the Money area no amount leaves the back end, and the desks get only what they need.
 * Needs a local test database (npm run test:db).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import supertest from 'supertest';
import app from '../../index.js';
import { ACCESS, MONEY_KEYS, mayAsk } from '../../middleware/adminAccess.js';
import { AREAS, type Area } from '../../services/adminAreas.js';
import { prisma } from '../../storage/prisma.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const request = supertest(app);
const hasDb = !!process.env.DATABASE_URL;
const API = '/api/v1/admin';
const YEAR = 2026;
/** An amount found nowhere else, so any answer that holds it gives money away. */
const AMOUNT = 48_713;
const SEEN = /48,?713/;
const [PAID, MATE, UNPAID, BIKER] = ['AMH-paid', 'AMH-mate', 'AMH-unpaid', 'AMH-biker'];
const TEAM = 'AMH-team';

async function clean() {
    const mine = { startsWith: 'AMH-' };
    await prisma.adminAuditLog.deleteMany({ where: { entityId: mine } });
    await prisma.notification.deleteMany({ where: { recipient: 'amh@test.local' } });
    await prisma.riderCheckIn.deleteMany({ where: { registrationId: mine } });
    await prisma.refundNote.deleteMany({ where: { registrationId: mine } });
    await prisma.payment.deleteMany({ where: { registrationId: mine } });
    await prisma.bikeHire.deleteMany({ where: { registrationId: mine } });
    await prisma.registration.deleteMany({ where: { id: mine } });
    await prisma.registrationGroup.deleteMany({ where: { id: mine } });
    await prisma.raffleTicket.deleteMany({ where: { id: mine } });
    await removeTestAdmins();
}

async function rider(id: string, entryId: string, status: 'PAID' | 'UNPAID', name: string, over: object = {}) {
    await prisma.registration.create({
        data: {
            id, eventYear: YEAR, circuitId: 'recon', type: 'team', status, category: 'Mixed', firstName: name, lastName: 'Amhara', phoneNumber: '254712000111', email: 'amh@test.local',
            idNumber: `ID-${id}`, tshirtSize: 'L', totalAmount: AMOUNT, amountKes: AMOUNT, registrationGroupId: entryId, mpesaCode: 'AMHCODE1', pricing: { totalAmount: AMOUNT }, ...over,
        },
    });
}
const entry = (id: string, status: 'PAID' | 'UNPAID') => prisma.registrationGroup.create({
    data: { id, eventYear: YEAR, circuitId: 'recon', type: 'team', teamName: `Team ${id}`, status, totalAmount: AMOUNT, pricing: { totalAmount: AMOUNT } },
});
const as = async (...areas: Area[]) => (await adminWith('admin', areas)).headers;
const get = (path: string, headers: Record<string, string>) => request.get(API + path).set(headers);

describe.skipIf(!hasDb)('Money hidden, desks kept small', () => {
    beforeAll(async () => {
        await clean();
        await entry(TEAM, 'PAID');
        await rider(PAID, TEAM, 'PAID', 'Abena', { bibNumber: 'AMH1' });
        await rider(MATE, TEAM, 'PAID', 'Kofi', { bibNumber: 'AMH2', tshirtSize: 'S' });
        await entry('AMH-single', 'UNPAID');
        await rider(UNPAID, 'AMH-single', 'UNPAID', 'Unpaid');
        await entry('AMH-bike', 'PAID');
        await rider(BIKER, 'AMH-bike', 'PAID', 'Biker', { bibNumber: 'AMH3' });
        await prisma.bikeHire.create({ data: { registrationId: BIKER, eventYear: YEAR, status: 'PENDING', amount: AMOUNT } });
        await prisma.payment.create({ data: { registrationId: PAID, registrationGroupId: TEAM, eventYear: YEAR, amount: AMOUNT, amountKes: AMOUNT, status: 'PAID', state: 'PAID', phone: '254712000111', purpose: 'REGISTRATION', purposeType: 'REGISTRATION' } });
        await prisma.refundNote.create({ data: { registrationGroupId: TEAM, registrationId: PAID, note: `Sent back KES 48,713`, amountKes: AMOUNT, adminId: 'x', adminEmail: 'x@test.local' } });
        await prisma.adminAuditLog.createMany({
            data: [
                { actorType: 'admin', adminEmail: 'x@test.local', entityId: PAID, action: 'registration:refund-note', details: { note: 'Sent back KES 48,713', amountKes: AMOUNT } },
                { actorType: 'admin', adminEmail: 'x@test.local', entityId: PAID, action: 'POST /api/v1/admin/registrations/:id/refund-notes', details: { body: { note: 'Sent back KES 48,713', amountKes: AMOUNT } } },
                { actorType: 'admin', adminEmail: 'x@test.local', entityId: PAID, action: 'registration:pay-share', details: { amountKes: AMOUNT, reason: 'gave 48,713 in cash' } },
                { actorType: 'admin', adminEmail: 'x@test.local', entityId: PAID, action: 'registration:edit-details', details: { changes: { firstName: { from: 'A', to: 'Abena' } }, reason: 'Typo' } },
                { actorType: 'admin', adminEmail: 'x@test.local', entityId: UNPAID, action: 'registration:change-status', details: { from: 'UNPAID', to: 'PAID', reason: 'Paid 48,713 in cash' } },
                { actorType: 'admin', adminEmail: 'x@test.local', entityId: UNPAID, action: 'PATCH /api/v1/admin/registrations/:id', details: { body: { status: 'PAID', reason: 'Paid 48,713 in cash' } } },
                { actorType: 'account', adminEmail: 'amh@test.local', entityId: UNPAID, action: 'rider:edit', details: { changes: { category: { from: 'a', to: 'b' } }, requoted: { from: 3000, to: AMOUNT } } },
            ],
        });
        await prisma.notification.create({ data: { id: 'AMH-note', channel: 'SMS', recipient: 'amh@test.local', template: 'sms:test', dedupeKey: 'amh-note', status: 'SENT', payload: { message: 'We got KES 48,713' } } });
    });
    afterAll(clean);

    it('no address gives an amount to someone who has everything but Money', async () => {
        const areas = AREAS.filter(a => a !== 'money');
        const headers = await as(...areas);
        const addresses = ACCESS.filter(([m, path, rule]) => m.includes('GET') && !rule.superOnly && !path.includes('*')
            // Only 2027 has announcements (counts and fixed words, no amounts): see routes/adminAnnouncements.test.ts.
            && !path.startsWith('/announcements') && mayAsk({ role: 'admin', areas }, 'GET', path)).map(([, path]) => path)
            .concat('/notifications/AMH-note', '/notifications/summary', '/email/logs', `/email/logs/${PAID}`);
        expect(addresses.length).toBeGreaterThan(20);
        const keys = new RegExp(`"(${[...MONEY_KEYS].join('|')})":`);
        for (const address of addresses) {
            const path = address.replace('/entry/:id', `/entry/${TEAM}`).replace('/events/:id', `/events/${YEAR}`).replace(':id', PAID);
            const res = await get(`${path}?q=amhara&search=amhara&year=${YEAR}&sort=amount`, headers);
            expect([path, res.status]).toEqual([path, 200]);
            expect([path, res.text.match(SEEN)?.[0]]).toEqual([path, undefined]);
            // Events and pricing is where prices are set.
            if (!path.startsWith('/events')) expect([path, res.text.match(keys)?.[0]]).toEqual([path, undefined]);
        }
    });

    it('with Money the same pages still have the amounts', async () => {
        const headers = await as('registrations', 'money');
        expect((await get(`/registrations?search=amhara&year=${YEAR}`, headers)).body.registrations[0].totalAmount).toBe(AMOUNT);
        const one = (await get(`/registrations/${PAID}`, headers)).body;
        expect(one.payments).toHaveLength(1);
        const past = (await get(`/registrations/${PAID}/history`, headers)).body;
        expect(past.notes).toHaveLength(1);
        expect(past.audit).toHaveLength(4);
        expect((await get(`/exports/registrations.csv?search=amhara&year=${YEAR}`, headers)).text).toMatch(SEEN);
    });

    it('what is left out does not break the page: status, changes and the order stay', async () => {
        const headers = await as('registrations');
        const list = (await get(`/registrations?search=amhara&year=${YEAR}&sort=amount`, headers)).body;
        expect(list.registrations.map((r: { status: string }) => r.status).sort()).toEqual(['PAID', 'PAID', 'PAID', 'UNPAID']);
        const newest = (await get(`/registrations?search=amhara&year=${YEAR}`, headers)).body;
        expect(list.registrations.map((r: { id: string }) => r.id)).toEqual(newest.registrations.map((r: { id: string }) => r.id));
        const past = (await get(`/registrations/${PAID}/history`, headers)).body;
        expect(past.notes).toEqual([]);
        expect(past.audit.map((a: { action: string }) => a.action)).toEqual(['registration:edit-details']);
        const csv = (await get(`/exports/registrations.csv?search=amhara&year=${YEAR}`, headers)).text;
        expect(csv).toContain('Abena');
        expect(csv).not.toMatch(/totalAmount|mpesaCode|AMHCODE1/);
    });

    it('the history tells a change of status and of details, not what was typed about the money', async () => {
        const read = async (...areas: Area[]) => get(`/registrations/${UNPAID}/history`, await as(...areas));
        const small = await read('registrations');
        expect(small.text).not.toMatch(SEEN);
        expect(small.body.audit).toHaveLength(3);
        expect(small.body.audit.find((a: { action: string }) => a.action === 'registration:change-status').details).toEqual({ from: 'UNPAID', to: 'PAID' });
        expect(small.body.audit.find((a: { action: string }) => a.action === 'rider:edit').details).toEqual({ changes: { category: { from: 'a', to: 'b' } } });
        expect((await read('registrations', 'money')).text.match(/48,?713/g)).toHaveLength(3);
    });

    it('the tickets of a referral code come without ID numbers and payments', async () => {
        await prisma.raffleTicket.create({ data: { id: 'AMH-ticket', ticketNumber: 'AMHT1', eventYear: YEAR, firstName: 'Tess', lastName: 'Amhara', email: 'amh@test.local', phoneNumber: '254712000111', idNumber: 'ID-AMH-ticket', gender: 'female', referralCode: 'AMHREF', status: 'SOLD', state: 'PAID', priceKes: AMOUNT, paymentDetails: { Amount: AMOUNT } } });
        const res = await get('/referrals/tickets/AMHREF', await as('messages'));
        expect(res.body.tickets).toMatchObject([{ ticketNumber: 'AMHT1', firstName: 'Tess' }]);
        expect(res.text).not.toMatch(SEEN);
        expect(res.text).not.toContain('ID-AMH');
    });

    it('a change of details does not tell what the new category costs', async () => {
        const headers = await as('registrations');
        const res = await request.patch(`${API}/registrations/${MATE}/details`).set(headers).send({ tshirtSize: 'M', reason: 'Asked for it' });
        expect(res.status).toBe(200);
        expect(res.text).not.toMatch(SEEN);
        await prisma.registration.update({ where: { id: MATE }, data: { tshirtSize: 'S' } });
    });

    describe('the desks', () => {
        const found = async (headers: Record<string, string>) => (await get(`/checkin?q=biker%20amhara&year=${YEAR}`, headers)).body.riders[0];

        it('kits: the ID number to check who it is, no phone and nothing about the bike', async () => {
            const r = await found(await as('checkin'));
            expect(r).toMatchObject({ firstName: 'Biker', bibNumber: 'AMH3', tshirtSize: 'L', idNumber: `ID-${BIKER}`, category: 'Mixed' });
            expect(r).not.toHaveProperty('phoneNumber');
            expect(r).not.toHaveProperty('bikeHire');
        });

        it('bikes: the bike and its state, no ID number, phone or T-shirt', async () => {
            const headers = await as('bikes');
            const r = await found(headers);
            expect(r).toMatchObject({ firstName: 'Biker', bibNumber: 'AMH3', bikeHire: { status: 'PENDING' } });
            for (const key of ['phoneNumber', 'idNumber', 'tshirtSize']) expect(r).not.toHaveProperty(key);
            const { hires } = (await get(`/bike-hires?search=amhara&year=${YEAR}`, headers)).body;
            expect(hires[0]).toMatchObject({ status: 'PENDING', registration: { firstName: 'Biker', bibNumber: 'AMH3' } });
            for (const key of ['phoneNumber', 'email']) expect(hires[0].registration).not.toHaveProperty(key);
            expect(hires[0]).not.toHaveProperty('hasPayment');
        });

        it('with Registrations too, the phone is there', async () => {
            const headers = await as('checkin', 'bikes', 'registrations');
            expect(await found(headers)).toMatchObject({ phoneNumber: '254712000111', idNumber: `ID-${BIKER}`, bikeHire: { status: 'PENDING' } });
            expect((await get(`/bike-hires?search=amhara&year=${YEAR}`, headers)).body.hires[0].registration.phoneNumber).toBe('254712000111');
        });

        it('each marks only its own items', async () => {
            const [kits, bikes] = [await as('checkin'), await as('bikes')];
            const mark = (headers: Record<string, string>, id: string, item: string) => request.post(`${API}/checkin/${id}`).set(headers).send({ item, given: true });
            await prisma.bikeHire.update({ where: { registrationId: BIKER }, data: { status: 'PAID' } });
            expect((await mark(kits, BIKER, 'bike')).status).toBe(403);
            expect((await mark(bikes, BIKER, 'bib')).status).toBe(403);
            expect((await mark(bikes, BIKER, 'tshirt')).status).toBe(403);
            expect((await mark(bikes, BIKER, 'bike')).status).toBe(200);
            expect((await mark(kits, BIKER, 'bib')).status).toBe(200);
            expect((await request.post(`${API}/checkin/entry/${TEAM}`).set(bikes).send({ item: 'bib' })).status).toBe(403);
        });

        it('a whole team is named without opening the riders', async () => {
            const res = await get(`/checkin/entry/${TEAM}`, await as('checkin'));
            expect(res.body.riders).toEqual([
                { id: PAID, firstName: 'Abena', lastName: 'Amhara', bibNumber: 'AMH1', tshirtSize: 'L', checkIn: null },
                { id: MATE, firstName: 'Kofi', lastName: 'Amhara', bibNumber: 'AMH2', tshirtSize: 'S', checkIn: null },
            ]);
        });
    });

    it('a bike: handing over needs Bikes, paid or not needs Money too, cancelling Registrations too', async () => {
        const hire = async (status: string) => (await prisma.bikeHire.update({ where: { registrationId: BIKER }, data: { status } })).id;
        const set = async (headers: Record<string, string>, from: string, to: string) => {
            const id = await hire(from);
            return (await request.post(`${API}/bike-hires/${id}/status`).set(headers).send({ status: to })).status;
        };
        const bikes = await as('bikes');
        expect(await set(bikes, 'PAID', 'COLLECTED')).toBe(200);
        expect(await set(bikes, 'COLLECTED', 'RETURNED')).toBe(200);
        expect(await set(bikes, 'RETURNED', 'COLLECTED')).toBe(200);
        expect(await set(bikes, 'COLLECTED', 'PAID')).toBe(200);
        expect(await set(bikes, 'PENDING', 'PAID')).toBe(403);
        expect(await set(bikes, 'PENDING', 'COLLECTED')).toBe(403);
        expect(await set(bikes, 'PAID', 'PENDING')).toBe(403);
        expect(await set(bikes, 'PAID', 'CANCELLED')).toBe(403);
        expect(await set(await as('bikes', 'registrations'), 'PENDING', 'PAID')).toBe(403);
        expect(await set(await as('bikes', 'money'), 'PENDING', 'PAID')).toBe(200);
        expect(await set(await as('bikes', 'money'), 'PAID', 'CANCELLED')).toBe(403);
        await hire('PENDING');
    });

    it('someone with Money finds a rider, what is due and an unpaid bike, without the rider page', async () => {
        const headers = await as('money');
        const search = async (q: string) => (await get(`/payments/riders?q=${encodeURIComponent(q)}&year=${YEAR}`, headers)).body.riders;
        await prisma.bikeHire.update({ where: { registrationId: BIKER }, data: { status: 'PENDING' } });
        const bike = await prisma.bikeHire.findUniqueOrThrow({ where: { registrationId: BIKER } });
        expect(await search('unpaid amhara')).toEqual([{ id: UNPAID, firstName: 'Unpaid', lastName: 'Amhara', bibNumber: null, teamName: 'Team AMH-single', status: 'UNPAID', due: { amountKes: AMOUNT, share: false }, bike: null }]);
        expect(await search('AMH3')).toMatchObject([{ id: BIKER, due: null, bike: { id: bike.id, amountKes: AMOUNT } }]);
        expect(await search('a')).toEqual([]);
        // Only ten are shown, so whoever still has to pay comes first.
        expect(await search('ID-AMH')).toEqual([]);
        const statuses = (await search('amhara')).map((r: { status: string }) => r.status);
        expect(new Set(statuses).size).toBeGreaterThan(1);
        expect(statuses[0]).toBe('UNPAID');
        expect((await get(`/registrations/${UNPAID}`, headers)).status).toBe(403);
        expect((await request.post(`${API}/registrations/${PAID}/refund-notes`).set(headers).send({ note: 'Asked at the office' })).status).toBe(201);
        await prisma.refundNote.deleteMany({ where: { note: 'Asked at the office' } });
        // Money goes back mostly after a cancellation: they are found too, with nothing to pay.
        await prisma.registration.update({ where: { id: BIKER }, data: { status: 'CANCELLED' } });
        expect(await search('AMH3')).toMatchObject([{ id: BIKER, status: 'CANCELLED', due: null, bike: null }]);
        await prisma.registration.update({ where: { id: BIKER }, data: { status: 'PAID' } });
    });

    it('the overview has only the parts of a person', async () => {
        const body = async (...areas: Area[]) => (await get(`/dashboard?year=${YEAR}`, await as(...areas))).body;
        const riders = await body('registrations');
        expect(riders.summary.registrations.total).toBeGreaterThan(0);
        expect(riders.circuits.length).toBeGreaterThan(0);
        for (const key of ['money', 'paymentProblems', 'unmatchedPayments']) expect(riders).not.toHaveProperty(key);
        expect(riders.latest.every((i: { kind: string }) => i.kind === 'ENTRY')).toBe(true);

        const money = await body('money');
        expect(money.money.amount).toBeGreaterThanOrEqual(AMOUNT);
        expect(money.dailyStats.some((d: { revenue: number }) => d.revenue > 0)).toBe(true);
        expect(money.dailyStats[0]).not.toHaveProperty('registrations');
        for (const key of ['circuits', 'demographics', 'ageDistribution']) expect(money).not.toHaveProperty(key);
        expect(money.summary).not.toHaveProperty('registrations');
        expect(money.latest.every((i: { kind: string }) => i.kind === 'PAYMENT')).toBe(true);

        expect(await body('messages')).toEqual({ year: YEAR });
        expect((await get('/dashboard', await as('checkin'))).status).toBe(403);
        expect((await get(`/dashboard/latest?year=${YEAR}&take=50`, await as('money'))).body.latest.every((i: { kind: string }) => i.kind === 'PAYMENT')).toBe(true);
    });

    it('the year menu gets years, and prices only go to Events and pricing', async () => {
        const events = async (...areas: Area[]) => (await get('/events', await as(...areas))).body.events[0];
        expect(Object.keys(await events('checkin')).sort()).toEqual(['current', 'date', 'name', 'year']);
        expect(Object.keys(await events('registrations')).sort()).toEqual(['current', 'date', 'name', 'riderCap', 'year']);
        expect(await events('events')).toHaveProperty('rafflePrice');
    });

    it('someone who writes messages gets the number of riders, not the riders', async () => {
        const headers = await as('messages');
        const res = await get(`/registrations/counts?search=amhara&year=${YEAR}`, headers);
        expect(res.body).toEqual({ totals: { riders: 4 }, counts: { PAID: 3, UNPAID: 1 }, lateCount: 0 });
        expect((await get('/registrations/options', headers)).status).toBe(200);
        expect((await get('/registrations?limit=1', headers)).status).toBe(403);
    });

    it('a message is previewed without showing the contacts of riders, or finding them by ID number', async () => {
        const preview = async (search: string, ...areas: Area[]) => (await request.post(`${API}/email/bulk-send`).set(await as(...areas))
            .send({ mode: 'both', targetEntity: 'cyclist', year: YEAR, filters: { search }, message: 'Hi {firstName}', subject: 'Hi' })).body;
        const small = await preview('AMH1', 'messages');
        expect(small.sampleRecipients).toMatchObject([{ name: 'Abena Amhara', phone: '*****111', email: 'a****@test.local', compiledMessage: 'Hi Abena' }]);
        expect((await preview('AMH1', 'messages', 'registrations')).sampleRecipients).toMatchObject([{ phone: '254712000111', email: 'amh@test.local' }]);
        const byId = async (...areas: Area[]) => (await get(`/registrations/counts?search=ID-AMH&year=${YEAR}`, await as(...areas))).body.totals.riders;
        expect([await byId('messages'), await byId('registrations')]).toEqual([0, 4]);
        expect((await preview('ID-AMH', 'messages')).recipientsCount).toBe(0);
    });
});
