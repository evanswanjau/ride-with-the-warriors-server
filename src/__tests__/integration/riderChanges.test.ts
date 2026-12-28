/** Cancelling, leaving, re-entering and correcting riders. Needs a local test database (npm run test:db). */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const numbering = vi.hoisted(() => ({ fail: false }));
vi.mock('../../services/numbering.js', async (importOriginal) => {
    const real = await importOriginal<typeof import('../../services/numbering.js')>();
    return { ...real, assignBibsIn: vi.fn((...args: Parameters<typeof real.assignBibsIn>) => { if (numbering.fail) throw new Error('numbering failed'); return real.assignBibsIn(...args); }) };
});
vi.mock('../../services/dtbService.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../services/dtbService.js')>(),
    dtbService: { initiateStkPush: vi.fn(async (d: { reference: string }) => ({ success: true, transactionReference: d.reference })), queryTransactionStatus: vi.fn(async () => ({ state: 'UNSUPPORTED', reason: 'off' })) },
}));

import { prisma } from '../../storage/prisma.js';
import { currentEvent } from '../../services/events.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';
import { adult, callback, cleanEntries, login, PHONE, request } from '../fixtures/entryFlows.js';
import { amountDue } from '../../services/registrations/amounts.js';

type Session = Awaited<ReturnType<typeof login>>;
type Draft = { id: string; riders: { id: string; riderProfileId: string }[]; missing: { code: string }[]; warnings: { code: string }[] };

describe.skipIf(!process.env.DATABASE_URL)('changing riders', () => {
    let s: Session;
    let admin: Record<string, string>;

    beforeEach(async () => {
        numbering.fail = false;
        await cleanEntries();
        s = await login();
        admin = (await adminWith('super_admin')).headers;
    });
    afterEach(async () => {
        await cleanEntries();
        await removeTestAdmins();
    });

    async function draft(who = s, over: object = {}, riders: object[] = [adult()]) {
        await request.put('/api/v1/entries/draft').set(who.headers).send({ circuitId: 'blitz', type: 'individual', ...over });
        let last;
        for (const rider of riders) last = await request.post('/api/v1/entries/draft/riders').set(who.headers).send({ rider });
        return last!.body.draft as Draft;
    }
    const team = (who = s, over: object = {}, n = 5) => draft(who, { circuitId: 'recon', type: 'team', teamName: 'Hawks', ...over }, Array.from({ length: n }, () => adult()));
    async function pay(e: Draft, who = s) {
        const res = await request.post('/api/v1/registrations/pay/stk-push').set(who.headers).send({ entryId: e.id, phoneNumber: PHONE });
        expect(res.status).toBe(200);
        await callback((await prisma.payment.findFirstOrThrow({ orderBy: { createdAt: 'desc' } })).checkoutRequestId!, 'success');
    }
    const act = (id: string, what: string, body: object = {}) => request.post(`/api/v1/admin/registrations/${id}/${what}`).set(admin).send({ reason: 'Asked by phone', ...body });
    const setStatus = (id: string, status: string) => request.patch(`/api/v1/admin/registrations/${id}`).set(admin).send({ status });
    const again = (riderProfileId: string, who = s) => request.post('/api/v1/entries/draft/riders').set(who.headers).send({ riderProfileId });
    const rowOf = (id: string) => prisma.registration.findUniqueOrThrow({ where: { id } });
    const entryOf = (id: string) => prisma.registrationGroup.findUniqueOrThrow({ where: { id } });

    describe('cancelling an entry', () => {
        it('lets the rider enter again, and the old entry cannot come back next to the new one', async () => {
            const first = await draft();
            await pay(first);
            expect((await act(first.riders[0].id, 'cancel')).status).toBe(200);
            await request.put('/api/v1/entries/draft').set(s.headers).send({ circuitId: 'recon', type: 'individual' });
            expect((await again(first.riders[0].riderProfileId)).status).toBe(201);
            const back = await setStatus(first.riders[0].id, 'PAID');
            expect(back.status).toBe(409);
            expect(back.body.error.code).toBe('ENTERED_AGAIN');
            expect((await rowOf(first.riders[0].id)).status).toBe('CANCELLED');
        });

        it('can be taken back when nothing changed since: same rider, same bib, and the money counts again', async () => {
            const e = await draft();
            await pay(e);
            const { bibNumber } = await rowOf(e.riders[0].id);
            await act(e.riders[0].id, 'cancel');
            expect(await prisma.payment.findFirstOrThrow()).toMatchObject({ problem: 'CANCELLED', problemResolvedAt: null });
            expect((await setStatus(e.riders[0].id, 'PAID')).status).toBe(200);
            expect(await rowOf(e.riders[0].id)).toMatchObject({ status: 'PAID', bibNumber, riderProfileId: e.riders[0].riderProfileId, cancelledProfileId: null });
            // Paid already: no cash is made up.
            expect(await prisma.payment.findMany()).toMatchObject([{ problem: null, status: 'PAID' }]);
        });

        it('closes everything around it: waiting list, bike, invites and pay links', async () => {
            const e = await team(s, { hireBike: true }, 4);
            const event = await currentEvent();
            await prisma.waitlistEntry.create({ data: { eventYear: event.year, entryId: e.id, accountId: s.accountId, riders: 4 } });
            await request.post('/api/v1/entries/draft/invites').set(s.headers).send({ members: [{ firstName: 'Late', phone: PHONE }], send: false });
            await prisma.registrationGroup.update({ where: { id: e.id }, data: { payLinkHash: 'old-link', placeHeldUntil: new Date(Date.now() + 60_000) } });
            await act(e.riders[0].id, 'cancel');
            expect(await entryOf(e.id)).toMatchObject({ status: 'CANCELLED', draftKey: null, payLinkHash: null, placeHeldUntil: null });
            expect((await prisma.waitlistEntry.findFirstOrThrow()).status).toBe('LEFT');
            expect((await prisma.bikeHire.findFirstOrThrow()).status).toBe('CANCELLED');
            expect((await prisma.teamInvite.findFirstOrThrow()).status).toBe('REVOKED');
        });

        it('a refund note with an amount settles the money that was waiting for a decision', async () => {
            const e = await draft();
            await pay(e);
            await act(e.riders[0].id, 'cancel');
            const { amount } = await prisma.payment.findFirstOrThrow();
            const note = await request.post(`/api/v1/admin/registrations/${e.riders[0].id}/refund-notes`).set(admin).send({ note: 'Sent back by M-Pesa', amountKes: amount });
            expect(note.status).toBe(201);
            expect(await prisma.payment.findFirstOrThrow()).toMatchObject({ problemResolution: 'REFUNDED', refundedKes: null });
            const list = await request.get('/api/v1/admin/payments').set(admin);
            expect(list.body.totals).toMatchObject({ refundedKes: amount, netKes: 0 });
        });
    });

    describe('the amount due, for recording a payment by hand', () => {
        const due = async (id: string) => (await request.get(`/api/v1/admin/registrations/${id}`).set(admin)).body.entry.due;
        const record = (registrationId: string, amountKes: number) => request.post('/api/v1/admin/payments/record').set(admin).send({ registrationId, method: 'CASH', amountKes, note: 'Paid at the office' });

        it('is the price with the hire bike, and settles the entry', async () => {
            const e = await draft(s, { hireBike: true });
            const bike = await prisma.bikeHire.findFirstOrThrow({ where: { registrationId: e.riders[0].id } });
            const asked = await due(e.riders[0].id);
            expect(asked).toEqual({ amountKes: (await rowOf(e.riders[0].id)).totalAmount + bike.amount, share: false });
            expect((await record(e.riders[0].id, asked.amountKes)).body.payment.problem).toBeNull();
            expect((await entryOf(e.id)).status).toBe('PAID');
            expect(await due(e.riders[0].id)).toBeNull();
        });

        it('is the whole team price for any rider when the captain pays', async () => {
            const e = await team();
            const asked = await due(e.riders[3].id);
            expect(asked).toEqual({ amountKes: amountDue(await entryOf(e.id)), share: false });
            expect((await record(e.riders[3].id, asked.amountKes)).body.payment.problem).toBeNull();
            expect((await entryOf(e.id)).status).toBe('PAID');
        });

        it('is the rider\'s own share when each pays, the same before and after the first payment', async () => {
            const e = await team(s, { payMode: 'EACH', hireBike: true });
            const before = [];
            for (const r of e.riders) before.push(await due(r.id));
            expect(before.every(d => d.share)).toBe(true);
            expect(before.reduce((sum, d) => sum + d.amountKes, 0)).toBe(amountDue(await entryOf(e.id)));
            for (const [i, r] of e.riders.entries()) {
                expect(await due(r.id)).toEqual(before[i]);
                expect((await record(r.id, before[i].amountKes)).body.payment.problem).toBeNull();
                expect(await due(r.id)).toBeNull();
            }
            expect((await entryOf(e.id)).status).toBe('PAID');
        });
    });

    describe('one rider of a team', () => {
        const share = async (e: Draft) => request.post(`/api/v1/entries/${e.id}/share-links`).set(s.headers).send({ send: false });

        it('dropping out lets a team that pays rider by rider finish', async () => {
            const e = await team(s, { payMode: 'EACH' });
            await share(e);
            for (const r of e.riders.slice(1)) expect((await act(r.id, 'pay-share')).status).toBe(200);
            expect((await entryOf(e.id)).status).toBe('UNPAID');
            const paid = await rowOf(e.riders[1].id);
            expect(paid).toMatchObject({ status: 'PAID' });
            expect(paid.bibNumber).toBeTruthy();
            expect(await prisma.payment.findFirstOrThrow({ where: { registrationId: paid.id } })).toMatchObject({ method: 'CASH', status: 'PAID', amount: paid.amountKes, riderShare: true });

            const out = await act(e.riders[0].id, 'cancel-rider');
            expect(out.status).toBe(200);
            expect(await rowOf(e.riders[0].id)).toMatchObject({ status: 'CANCELLED', payLinkHash: null });
            expect((await entryOf(e.id)).status).toBe('PAID');
        });

        it('leaves the others of a paid team as they are, also when the team is changed later', async () => {
            const e = await team();
            await pay(e);
            await act(e.riders[3].id, 'cancel-rider');
            expect((await entryOf(e.id)).status).toBe('PAID');
            await setStatus(e.riders[0].id, 'COMPLEMENTARY');
            expect((await rowOf(e.riders[3].id)).status).toBe('CANCELLED');
            expect((await rowOf(e.riders[2].id)).status).toBe('COMPLEMENTARY');
        });

        it('comes off an unpaid draft, which stays the captain\'s to finish', async () => {
            const e = await team();
            expect((await act(e.riders[3].id, 'cancel-rider')).status).toBe(200);
            const now = (await request.get('/api/v1/entries/draft').set(s.headers)).body.draft;
            expect(now.riders).toHaveLength(4);
        });

        it('an unpaid share cannot be marked paid outside such a team', async () => {
            const e = await team();
            const res = await act(e.riders[0].id, 'pay-share');
            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('NOT_SPLIT');
        });

        it('a member can leave a team that has not paid, and enter alone', async () => {
            const e = await team(s, {}, 4);
            const member = await login();
            const invited = await request.post('/api/v1/entries/draft/invites').set(s.headers).send({ members: [{ firstName: 'Mo', phone: PHONE }], send: true });
            const token = (invited.body.invites[0].link as string).split('/').pop();
            const joined = await request.post(`/api/v1/invites/${token}/accept`).set(member.headers).send(adult());
            expect(joined.status).toBeLessThan(300);
            const row = await prisma.registration.findFirstOrThrow({ where: { participantAccountId: member.accountId } });
            const stranger = await login();
            expect((await request.post(`/api/v1/entries/${e.id}/leave`).set(stranger.headers)).status).toBe(404);
            expect((await request.post(`/api/v1/entries/${e.id}/leave`).set(member.headers)).status).toBe(200);
            expect(await prisma.registration.count({ where: { registrationGroupId: e.id } })).toBe(4);
            await request.put('/api/v1/entries/draft').set(member.headers).send({ circuitId: 'blitz', type: 'individual' });
            expect((await again(row.riderProfileId!, member)).status).toBe(201);
        });

        it('the captain can give up a pay-your-own-share team nobody has paid for', async () => {
            const e = await team(s, { payMode: 'EACH' });
            await share(e);
            expect((await request.post(`/api/v1/entries/${e.id}/leave`).set(s.headers)).status).toBe(200);
            expect((await entryOf(e.id)).status).toBe('CANCELLED');
            await request.put('/api/v1/entries/draft').set(s.headers).send({ circuitId: 'blitz', type: 'individual' });
            expect((await again(e.riders[0].riderProfileId)).status).toBe(201);
        });

        it('a paid rider cannot leave by themself', async () => {
            const e = await team();
                const member = await login();
            await prisma.registration.update({ where: { id: e.riders[2].id }, data: { participantAccountId: member.accountId } });
            await pay(e);
            const res = await request.post(`/api/v1/entries/${e.id}/leave`).set(member.headers);
            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('ALREADY_PAID');
        });
    });

    describe('correcting details', () => {
        const edit = (id: string, body: object) => request.patch(`/api/v1/admin/registrations/${id}/details`).set(admin).send({ reason: 'Typed wrong', ...body });
        const family = () => draft(s, { circuitId: 'family', type: 'family', guardian: { relationship: 'parent', phone: PHONE } }, [
            { firstName: 'Kit', lastName: 'Child', dob: `${new Date().getFullYear() - 5}-01-10`, gender: 'male', tshirtSize: 'XS' },
        ]);

        it('a new birth date says which category it means, and changes it with the bib only when asked', async () => {
            const e = await family();
            await pay(e);
            const before = await rowOf(e.riders[0].id);
            expect(before.category).toBe('Cubs');
            expect(before.bibNumber).toMatch(/^C2\d\d$/);
            const changed = await edit(before.id, { dob: `${new Date().getFullYear() - 11}-01-10` });
            expect(changed.body.categoryNow).toMatchObject({ category: 'Champs' });
            expect(await rowOf(before.id)).toMatchObject({ category: 'Cubs', bibNumber: before.bibNumber });
            const applied = await edit(before.id, { applyCategory: true });
            expect(applied.status).toBe(200);
            expect(applied.body.categoryNow).toBeNull();
            const after = await rowOf(before.id);
            expect(after.category).toBe('Champs');
            expect(after.bibNumber).toMatch(/^C3\d\d$/);
        });

        it('an unpaid entry takes the new category and price at once', async () => {
            const e = await family();
            await edit(e.riders[0].id, { dob: `${new Date().getFullYear() - 11}-01-10` });
            expect((await rowOf(e.riders[0].id)).category).toBe('Champs');
        });

        it('reaches the rider\'s saved details, but not ones they changed since', async () => {
            const e = await draft();
            const profile = () => prisma.riderProfile.findUniqueOrThrow({ where: { id: e.riders[0].riderProfileId } });
            await prisma.riderProfile.update({ where: { id: e.riders[0].riderProfileId }, data: { tshirtSize: 'XXL' } });
            await edit(e.riders[0].id, { firstName: 'Adaeze', tshirtSize: 'S', dob: '1991-02-03' });
            expect(await profile()).toMatchObject({ firstName: 'Adaeze', tshirtSize: 'XXL', dob: new Date('1991-02-03') });
            await request.patch(`/api/v1/admin/registrations/${e.riders[0].id}/id-number`).set(admin).send({ idNumber: '99112233', reason: 'Typed wrong' });
            expect((await profile()).idNumber).toBe('99112233');
        });
    });

    it('a free entry is never confirmed without its bib', async () => {
        const e = await draft(s, {}, [adult({ isMilitary: true, serviceNumber: 'KA1' })]);
        numbering.fail = true;
        expect((await request.post('/api/v1/entries/draft/confirm').set(s.headers)).status).toBe(500);
        expect((await entryOf(e.id)).status).toBe('UNPAID');
        numbering.fail = false;
        expect((await request.post('/api/v1/entries/draft/confirm').set(s.headers)).status).toBe(200);
        expect((await rowOf(e.riders[0].id)).bibNumber).toBeTruthy();
    });

    it('an entry an admin marks paid is never left without its bib', async () => {
        const e = await draft();
        numbering.fail = true;
        expect((await setStatus(e.riders[0].id, 'PAID')).status).toBe(500);
        expect((await entryOf(e.id)).status).toBe('UNPAID');
        expect(await prisma.payment.count()).toBe(0);
    });

    it('the old way to enter is gone', async () => {
        const res = await request.post('/api/v1/registrations').set(s.headers).send({ circuitId: 'blitz', type: 'individual', payload: { riderDetails: adult() } });
        expect(res.status).toBe(410);
        expect(await prisma.registrationGroup.count()).toBe(0);
    });

    it('two riders of a team cannot share an ID number; sharing an email is only pointed out', async () => {
        const same = await draft(s, { circuitId: 'recon', type: 'team', teamName: 'Twins' }, [adult({ idNumber: '30111222', email: 'one@example.com' }), adult({ idNumber: '30111222' }), adult({ email: 'ONE@example.com' }), adult()]);
        expect(same.missing.map(m => m.code)).toContain('SAME_ID');
        expect(same.warnings.map(w => w.code)).toEqual(['SAME_EMAIL']);
    });

    it('"Same team as last year" twice invites nobody twice', async () => {
        const event = await currentEvent();
        const e = await team();
        await pay(e);
        const copy = async () => request.post('/api/v1/entries/draft/copy').set(s.headers).send({ fromEntryId: e.id });
        await prisma.event.create({ data: { year: event.year + 1, name: 'Next', bikeHirePrice: 1500, rafflePrice: 1000 } });
        try {
            for (const c of await prisma.eventCircuit.findMany({ where: { eventYear: event.year } })) {
                const { id: _id, ...rest } = c;
                await prisma.eventCircuit.create({ data: { ...rest, eventYear: event.year + 1 } as never });
            }
            const first = await copy();
            expect(first.body.invited).toBe(4);
            const second = await copy();
            expect(second.body.invited).toBe(0);
            expect(await prisma.teamInvite.count()).toBe(4);
        } finally {
            await prisma.teamInvite.deleteMany({});
            await prisma.registration.deleteMany({ where: { eventYear: event.year + 1 } });
            await prisma.registrationGroup.deleteMany({ where: { eventYear: event.year + 1 } });
            await prisma.eventCircuit.deleteMany({ where: { eventYear: event.year + 1 } });
            await prisma.event.delete({ where: { year: event.year + 1 } });
        }
    });
});
