/**
 * Who gets the announcements (src/services/announcementPeople.ts), and the unsubscribe link and
 * opt-outs of the news groups in Messages. Needs a local test database. Nothing is sent.
 */
import { randomUUID } from 'crypto';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import { confirmedRiders, everyone, greetingName, usableEmail } from '../../services/announcementPeople.js';
import { planMessage, sendPlan, type BulkRequest, type Group } from '../../services/bulkMessages.js';
import * as optOut from '../../services/optOut.js';
import { cleanEntries } from '../fixtures/entryFlows.js';

const YEAR = 2027;

describe('greetingName', () => {
    it('takes the first word of a plain name', () => {
        for (const [raw, name] of [
            ['Jane', 'Jane'], ['  Mary Jane Doe ', 'Mary'], ['Zoë', 'Zoë'], ['Zoe\u0308', 'Zoë'], ['李', '李'],
            ['Ng\u2019ang\u2019a', "Ng'ang'a"], ['Anne-Marie', 'Anne-Marie'], ['A'.repeat(20), 'A'.repeat(20)],
        ]) expect(greetingName(raw)).toBe(name);
    });

    it('refuses anything that is not a plain name', () => {
        for (const raw of [null, undefined, '', '  ', 'evil.example', 'https://evil.example', 'www.evil.example win', '<b>Jane</b>', 'a@x.com', 'Jane1', '0711000001',
            "'Jane", 'Jane-', 'Jane!', 'O\'\'Brien', 'A'.repeat(21), 'Jane\u200b']) expect(greetingName(raw)).toBeNull();
    });
});

describe('usableEmail', () => {
    it('takes a normal address, up to 254 letters', () => {
        const longest = `${'a'.repeat(242)}@example.com`;
        expect(longest).toHaveLength(254);
        for (const [raw, email] of [[' Jane@X.com ', 'jane@x.com'], ['j.doe+news@x.co.ke', 'j.doe+news@x.co.ke'], [longest, longest]]) expect(usableEmail(raw)).toBe(email);
        expect(usableEmail(`a${longest}`)).toBeNull();
    });

    it('refuses one that would slip past the opt-out of another', () => {
        for (const raw of ['jane@x.com.', 'jane@x.com..', 'jane@x.com. ', 'jane@x.com,', '<jane@x.com>']) expect(usableEmail(raw)).toBeNull();
    });
});

describe.skipIf(!process.env.DATABASE_URL)('who gets the announcements', () => {
    const clean = async () => {
        await cleanEntries();
        await prisma.raffleTicket.deleteMany({});
        await prisma.donation.deleteMany({});
        await prisma.enquiry.deleteMany({});
        await prisma.referral.deleteMany({});
        await prisma.notifyInterest.deleteMany({});
        await prisma.contactOptOut.deleteMany({});
        await prisma.admin.deleteMany({ where: { email: { endsWith: '@people.test', mode: 'insensitive' } } });
        // A 2027 event left behind would be the current event of the next test files.
        await prisma.pricingCategory.deleteMany({ where: { eventYear: YEAR } });
        await prisma.eventCircuit.deleteMany({ where: { eventYear: YEAR } });
        await prisma.event.deleteMany({ where: { year: YEAR } });
    };
    beforeEach(async () => {
        vi.restoreAllMocks();
        await clean();
        await prisma.event.create({ data: { year: YEAR, name: 'Ride With The Warriors 2027' } });
    });
    afterAll(clean);

    const rider = (over: object = {}, eventYear = 2026) => prisma.registration.create({
        data: { id: randomUUID(), eventYear, circuitId: 'blitz', type: 'individual', status: 'PAID', firstName: 'Ada', lastName: 'Rider', totalAmount: 0, ...over },
    });
    const ticket = (over: object = {}) => prisma.raffleTicket.create({ data: { id: randomUUID(), eventYear: 2026, firstName: 'Bea', lastName: 'Buyer', email: 'bea@example.com', status: 'PAID', ...over } });
    const donation = (over: object = {}) => prisma.donation.create({ data: { amount: 500, eventYear: 2026, status: 'PAID', name: 'Dan Donor', email: 'dan@example.com', ...over } });
    const enquiry = (over: object = {}) => prisma.enquiry.create({ data: { name: 'Eve Asks', email: 'eve@example.com', message: 'Where can I park?', ...over } });
    const account = (over: object = {}) => prisma.account.create({ data: { firstName: 'Olive', lastName: 'Owner', email: 'owner@example.com', phone: '254711000009', ...over } });
    const entryOf = (accountId: string, eventYear = YEAR) => prisma.registrationGroup.create({ data: { eventYear, accountId, circuitId: 'family', type: 'family' } });
    const stop = async (contact: string, channel: 'EMAIL' | 'SMS') => {
        await optOut.optOutLinks([{ contact, channel }]);
        await prisma.contactOptOut.updateMany({ where: { contact }, data: { optedOutAt: new Date() } });
    };
    const to = (list: { to: string }[]) => list.map(c => c.to).sort();

    it('one person in every table gets one email and one SMS', async () => {
        const email = 'Jane@Example.com';
        const acc = await account({ firstName: 'Jane', email: 'jane@example.com', phone: '254711000001' });
        const entry = await entryOf(acc.id);
        await rider({ firstName: 'Jane', email, phoneNumber: '0711000001' });
        await rider({ firstName: 'Jane', email: 'JANE@example.com', phoneNumber: '+254711000001' }, YEAR);
        await prisma.riderProfile.create({ data: { accountId: acc.id, matchKey: 'jane', firstName: 'Jane', lastName: 'Doe', email, phoneNumber: '0711 000 001' } });
        await ticket({ firstName: 'Jane', email, phoneNumber: '+254 711 000 001' });
        await donation({ name: 'Jane Doe', email, phone: '711000001' });
        await prisma.teamInvite.create({ data: { entryId: entry.id, tokenHash: randomUUID(), firstName: 'Jane', email, phone: '0711000001' } });
        await enquiry({ name: 'Jane Doe', email, phone: '+254711000001' });
        await prisma.referral.create({ data: { code: 'JANE', influencerName: 'Jane Doe', influencerEmail: email, influencerPhone: '0711000001' } });
        await prisma.notifyInterest.create({ data: { email, firstName: 'Jane', eventYear: YEAR } });
        expect(await everyone()).toEqual([
            { channel: 'EMAIL', to: 'jane@example.com', firstName: 'Jane' },
            { channel: 'SMS', to: '254711000001', firstName: 'Jane' },
        ]);
    });

    it('every table is read', async () => {
        const acc = await account({ email: 'account@example.com', phone: '254711000101' });
        const entry = await entryOf(acc.id);
        await rider({ email: 'rider@example.com', phoneNumber: '0711000102' });
        await prisma.riderProfile.create({ data: { accountId: acc.id, matchKey: 'p', firstName: 'P', lastName: 'P', email: 'profile@example.com', phoneNumber: '0711000103' } });
        await ticket({ email: 'ticket@example.com', phoneNumber: '0711000104' });
        await donation({ email: 'donor@example.com', phone: '0711000105' });
        await prisma.teamInvite.create({ data: { entryId: entry.id, tokenHash: randomUUID(), email: 'invite@example.com', phone: '0711000106' } });
        await enquiry({ email: 'enquiry@example.com', phone: '0711000107' });
        await prisma.referral.create({ data: { code: 'INF', influencerName: 'In Fluencer', influencerEmail: 'influencer@example.com', influencerPhone: '0711000108' } });
        await prisma.notifyInterest.create({ data: { email: 'notify@example.com' } });
        const all = await everyone();
        expect(to(all.filter(c => c.channel === 'EMAIL'))).toEqual(['account', 'donor', 'enquiry', 'influencer', 'invite', 'notify', 'profile', 'rider', 'ticket'].map(n => `${n}@example.com`));
        expect(to(all.filter(c => c.channel === 'SMS'))).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map(n => `25471100010${n}`));
    });

    it('someone who only donated is included', async () => {
        await donation({ status: 'FAILED' });
        expect(await everyone()).toEqual([{ channel: 'EMAIL', to: 'dan@example.com', firstName: 'Dan' }]);
    });

    it('so are a raffle buyer, a contact form sender and a cancelled 2026 rider', async () => {
        await ticket();
        await enquiry();
        await rider({ email: 'gone@example.com', status: 'CANCELLED' });
        expect(to(await everyone())).toEqual(['bea@example.com', 'eve@example.com', 'gone@example.com']);
    });

    it('admins, emergency numbers and opted-out people are not', async () => {
        await prisma.admin.create({ data: { email: 'Boss@People.test', name: 'Boss', passwordHash: 'x' } });
        await prisma.admin.create({ data: { email: 'old@people.test', name: 'Old', passwordHash: 'x', disabledAt: new Date() } });
        await rider({ email: 'boss@people.test', phoneNumber: '0711000001', emergencyPhone: '0711000002', emergencyContactName: 'Mum', guardianName: 'Dad' }, YEAR);
        await donation({ email: 'OLD@people.test' });
        await enquiry({ email: 'quiet@example.com', phone: '0711000003' });
        await stop('quiet@example.com', 'EMAIL');
        await stop('254711000003', 'SMS');
        expect(to(await everyone())).toEqual(['254711000001']);
        expect(to(await confirmedRiders(YEAR))).toEqual(['254711000001']);
    });

    it('opting out by email leaves the SMS', async () => {
        await rider({ email: 'jane@example.com', phoneNumber: '0711000001' }, YEAR);
        await stop('jane@example.com', 'EMAIL');
        const sms = [{ channel: 'SMS', to: '254711000001', firstName: 'Ada' }];
        expect(await everyone()).toEqual(sms);
        expect(await confirmedRiders(YEAR)).toEqual(sms);
    });

    it('an address that a mail program would read as another one is not used', async () => {
        for (const email of ['jane@example.com,', '<jane@example.com>', 'x:jane@example.com', 'jane@example.com;', 'jane@example.com.']) await donation({ email });
        expect(await everyone()).toEqual([]);
    });

    it('takes the name from the first table that has one, newest first', async () => {
        const at = (day: number) => new Date(`2026-01-0${day}T00:00:00Z`);
        await rider({ firstName: 'Older', email: 'a@example.com', createdAt: at(1) });
        await rider({ firstName: 'Newer', email: 'a@example.com', createdAt: at(2) });
        await rider({ firstName: 'evil.example', email: 'a@example.com', createdAt: at(3) });
        await ticket({ firstName: 'Ticket', email: 'a@example.com', createdAt: at(4) });
        await prisma.notifyInterest.create({ data: { email: 'b@example.com' } });
        await enquiry({ name: 'https://evil.example Win', email: 'c@example.com' });
        const names = Object.fromEntries((await everyone()).map(c => [c.to, c.firstName]));
        expect(names).toEqual({ 'a@example.com': 'Newer', 'b@example.com': 'Friend', 'c@example.com': 'Friend' });
    });

    it('withoutConfirmed drops paid, free and confirmed riders but keeps an unpaid one', async () => {
        for (const status of ['PAID', 'COMPLEMENTARY', 'CONFIRMED', 'UNPAID', 'CANCELLED'] as const) await rider({ status, email: `${status.toLowerCase()}@example.com` }, YEAR);
        await rider({ email: 'lastyear@example.com' });
        expect(to(await everyone({ withoutConfirmed: YEAR }))).toEqual(['cancelled@example.com', 'lastyear@example.com', 'unpaid@example.com']);
        expect((await everyone()).length).toBe(6);
    });

    it('withoutConfirmed drops a confirmed rider wherever their contact is, and an account only when it stands in for the rider', async () => {
        const parent = await account();
        const other = await account({ email: 'payer@example.com', phone: '254711000008' });
        const own = await account({ email: 'login@example.com', phone: null });
        await rider({ registrationGroupId: (await entryOf(parent.id)).id }, YEAR);
        await rider({ registrationGroupId: (await entryOf(other.id)).id, participantAccountId: own.id, email: 'Kid@example.com', phoneNumber: '0711000001' }, YEAR);
        await donation({ email: 'kid@example.com', phone: '+254711000001' });
        expect(to(await everyone({ withoutConfirmed: YEAR }))).toEqual(['254711000008', 'payer@example.com']);
    });

    it("confirmedRiders uses the rider's own contact, or the account's, with the account holder's name, when they have none", async () => {
        const entry = await entryOf((await account()).id);
        await rider({ firstName: 'Own', email: 'own@example.com', registrationGroupId: entry.id }, YEAR);
        await rider({ firstName: 'Kid', email: '', registrationGroupId: entry.id }, YEAR);
        await rider({ firstName: 'Twin', registrationGroupId: entry.id, createdAt: new Date('2026-01-01') }, YEAR);
        await rider({ email: 'unpaid@example.com', status: 'UNPAID' }, YEAR);
        await rider({ email: 'lastyear@example.com' });
        const got = await confirmedRiders(YEAR);
        expect(got.sort((a, b) => (a.to < b.to ? -1 : 1))).toEqual([
            { channel: 'SMS', to: '254711000009', firstName: 'Olive' },
            { channel: 'EMAIL', to: 'own@example.com', firstName: 'Own' },
            { channel: 'EMAIL', to: 'owner@example.com', firstName: 'Olive' },
        ]);
    });

    it('an account without a name is greeted as a friend, not with the name of the rider it entered', async () => {
        const acc = await account({ firstName: '', lastName: '' });
        await rider({ firstName: 'Kid', accountId: acc.id }, YEAR);
        expect((await confirmedRiders(YEAR)).map(c => c.firstName)).toEqual(['Friend', 'Friend']);
    });

    describe('in Messages', () => {
        const ask = (targetEntity: Group, over: Partial<BulkRequest> = {}): BulkRequest => ({ mode: 'both', targetEntity, message: 'Hi {firstName}', subject: 'News', year: 2026, ...over });
        const rows = () => prisma.notification.findMany({ orderBy: { channel: 'asc' } });

        it('a message to raffle buyers skips an opted-out buyer and counts them; a message to riders does not', async () => {
            await ticket();
            await ticket({ email: 'quiet@example.com' });
            await ticket({ email: 'quiet@example.com' });
            await rider({ email: 'quiet@example.com' });
            await stop('quiet@example.com', 'EMAIL');
            const raffle = await planMessage(ask('raffle'));
            expect(to(raffle.emails)).toEqual(['bea@example.com']);
            expect(raffle.numbers).toMatchObject({ chosenCount: 3, recipientsCount: 1, optedOutCount: 1, unreachableCount: 0, repeatedCount: 0 });
            for (const plan of [
                await planMessage(ask('cyclist')),
                await planMessage(ask('custom', { customEmails: 'quiet@example.com' })),
                await planMessage(ask('csv', { csvRecipients: [{ email: 'quiet@example.com' }] })),
            ]) {
                expect(to(plan.emails)).toEqual(['quiet@example.com']);
                expect(plan.numbers.optedOutCount).toBe(0);
            }
        });

        it('someone who stopped only the emails still gets the SMS', async () => {
            await donation({ phone: '0711000001' });
            await prisma.notifyInterest.create({ data: { email: 'dan@example.com', eventYear: 2026 } });
            await stop('dan@example.com', 'EMAIL');
            expect((await planMessage(ask('donor'))).numbers).toMatchObject({ recipientsCount: 1, smsCount: 1, emailCount: 0, optedOutCount: 1 });
            expect((await planMessage(ask('donor', { mode: 'sms' }))).numbers).toMatchObject({ smsCount: 1, optedOutCount: 0 });
            expect((await planMessage(ask('notify'))).numbers).toMatchObject({ recipientsCount: 0, optedOutCount: 1, unreachableCount: 0 });
        });

        it('"opening" is everyone, by the chosen channel, without those who stopped', async () => {
            await rider({ email: 'ada@example.com', phoneNumber: '0711000001' });
            await donation();
            await enquiry({ email: 'quiet@example.com' });
            await stop('quiet@example.com', 'EMAIL');
            const both = await planMessage(ask('opening'));
            expect([to(both.emails), to(both.sms)]).toEqual([['ada@example.com', 'dan@example.com'], ['254711000001']]);
            expect(both.numbers).toMatchObject({ chosenCount: 4, recipientsCount: 3, optedOutCount: 1, unreachableCount: 0 });
            // The id reaches admins who may not see contacts.
            expect(both.receivers.map(r => `${r.person.id}${r.person.name}`).join()).not.toMatch(/@|254/);
            expect((await planMessage(ask('opening', { mode: 'sms' }))).numbers).toMatchObject({ chosenCount: 1, smsCount: 1, emailCount: 0, optedOutCount: 0, unreachableCount: 0 });
        });

        it('news carries the link of each contact; the preview and its check do not', async () => {
            await donation({ phone: '0711000001' });
            const plan = await planMessage(ask('donor'));
            expect(await prisma.contactOptOut.count()).toBe(0);
            expect([plan.sms[0].text, plan.emails[0].text]).toEqual(['Hi Dan', 'Hi Dan']);
            const sent = await sendPlan(plan, 'send-0000000000000001');
            expect(sent).toEqual({ smsStats: { success: 1, failed: 0 }, emailStats: { success: 1, failed: 0 } });
            const links = await optOut.optOutLinks([{ contact: 'dan@example.com', channel: 'EMAIL' }, { contact: '254711000001', channel: 'SMS' }]);
            const [mail, sms] = (await rows()).map(r => r.payload as { message: string; text: string; html: string; headers: Record<string, string> });
            const { page, oneClick } = links.get('dan@example.com')!;
            expect(sms.message).toBe(`Hi Dan Stop: ${links.get('254711000001')!.page}`);
            expect(mail.text).toBe(`Hi Dan\n\nUnsubscribe: ${page}`);
            expect(mail.html).toContain(`href="${page}"`);
            expect(mail.headers).toEqual({ 'List-Unsubscribe': `<${oneClick}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
            // The same preview sent again queues nothing new.
            expect((await planMessage(ask('donor'))).check).toBe(plan.check);
            await sendPlan(plan, 'send-0000000000000001');
            expect((await rows()).length).toBe(2);
        });

        it.each(['raffle', 'donor', 'notify', 'opening'] as const)('%s news does not use an address that would slip past its opt-out', async (group) => {
            const email = 'jane@example.com,';
            await ticket({ email });
            await donation({ email });
            await prisma.notifyInterest.create({ data: { email, eventYear: 2026 } });
            await stop('jane@example.com', 'EMAIL');
            const plan = await planMessage(ask(group));
            expect(plan.emails).toEqual([]);
            // "opening" never lists such an address at all.
            expect(plan.numbers).toMatchObject({ recipientsCount: 0, unreachableCount: group === 'opening' ? 0 : 1 });
        });

        it('rider, typed and file messages still take an address as it is', async () => {
            const email = 'jane@example.com,';
            await rider({ email });
            for (const plan of [
                await planMessage(ask('cyclist')),
                await planMessage(ask('custom', { customEmails: '<jane@example.com>' })),
                await planMessage(ask('csv', { csvRecipients: [{ email }] })),
            ]) expect(plan.emails).toHaveLength(1);
        });

        it('rider, typed and file messages have no link', async () => {
            await rider({ email: 'ada@example.com', phoneNumber: '0711000001' });
            await sendPlan(await planMessage(ask('cyclist')), 'send-0000000000000002');
            await sendPlan(await planMessage(ask('custom', { customEmails: 'b@example.com', customPhones: '0711000002' })), 'send-0000000000000003');
            await sendPlan(await planMessage(ask('csv', { csvRecipients: [{ email: 'c@example.com', phone: '0711000003' }] })), 'send-0000000000000004');
            const all = await rows();
            expect(all.length).toBe(6);
            for (const row of all) expect(JSON.stringify(row.payload)).not.toMatch(/Stop:|unsubscribe|\/u\//i);
            expect(await prisma.contactOptOut.count()).toBe(0);
        });

        it('a contact without a link gets nothing and counts as failed', async () => {
            await donation({ phone: '0711000001' });
            await donation({ email: 'ok@example.com' });
            const real = await optOut.optOutLinks([{ contact: 'ok@example.com', channel: 'EMAIL' }]);
            vi.spyOn(optOut, 'optOutLinks').mockResolvedValue(real);
            const sent = await sendPlan(await planMessage(ask('donor')), 'send-0000000000000005');
            expect(sent).toEqual({ smsStats: { success: 0, failed: 1 }, emailStats: { success: 1, failed: 1 } });
            expect((await rows()).map(r => r.recipient)).toEqual(['ok@example.com']);
        });
    });
});
