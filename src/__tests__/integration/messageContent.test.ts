/**
 * What messages say: the event as set on the Events page, the rider's whole bib, names that cannot
 * carry a link, our own short links; and who hears that registration has opened.
 * Needs a local test database. Nothing is sent (MESSAGING_DISABLED in .env.test).
 */
import { randomUUID } from 'crypto';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import { clearPricingCache } from '../../services/pricing.js';
import { sendBulkCustomEmail, sendContactChangedEmail, sendEmail, sendOtpEmail } from '../../services/emailService.js';
import { getEventReminderEmail, getPaymentReminderEmail, getRaffleConfirmationEmail, getRafflePaymentReminderEmail, getTemplatePreview } from '../../services/emailTemplates.js';
import { mailEvent, mapUrl } from '../../services/emailLayout.js';
import { ticketWords } from '../../services/pdfService.js';
import { createShortLink } from '../../utils/shortLinkService.js';
import { cleanEntries, request, uniq } from '../fixtures/entryFlows.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const YEAR = 2027;
const LINK = '<a href="https://evil.example">x</a>';

const rider = (over: object = {}) => ({
    id: randomUUID(), eventYear: YEAR, bibNumber: '7001-3', firstName: 'Ada', lastName: 'Rider', email: 'ada@example.com',
    circuitId: 'blitz', totalAmount: 1800, status: 'PAID', ...over,
});
const lastMail = async (template = 'email:confirmation') => {
    const n = await prisma.notification.findFirstOrThrow({ where: { template }, orderBy: { createdAt: 'desc' } });
    return n.payload as { subject: string; html: string; text?: string };
};

describe.skipIf(!process.env.DATABASE_URL)('what messages say', () => {
    let headers: Record<string, string>;
    const clean = async () => {
        await cleanEntries();
        await prisma.emailLog.deleteMany({});
        await prisma.enquiry.deleteMany({});
        await prisma.notifyInterest.deleteMany({});
        await prisma.raffleTicket.deleteMany({});
        await prisma.donation.deleteMany({});
        await prisma.referral.deleteMany({});
        await prisma.contactOptOut.deleteMany({});
        await prisma.pricingCategory.deleteMany({ where: { eventYear: YEAR } });
        await prisma.eventCircuit.deleteMany({ where: { eventYear: YEAR } });
        await prisma.event.deleteMany({ where: { year: YEAR } });
        await removeTestAdmins();
        clearPricingCache();
    };
    beforeEach(async () => {
        await clean();
        headers = (await adminWith('super_admin')).headers;
        await request.post('/api/v1/admin/events').set(headers).send({ year: YEAR, date: '2027-07-04', location: 'Uhuru Gardens' });
        await prisma.eventCircuit.update({ where: { eventYear_slug: { eventYear: YEAR, slug: 'blitz' } }, data: { startTime: '06:45' } });
    });
    afterAll(clean);

    it('a confirmation takes the event, day, place and start time from the Events page, and shows the whole bib', async () => {
        const data = rider();
        await sendEmail(data.id, 'confirmation', data);
        const { subject, html } = await lastMail();
        expect(subject).toBe('Registration Confirmed — Ride With The Warriors 2027');
        for (const words of ['Ride With The Warriors 2027', 'Sunday 4 July 2027', 'Uhuru Gardens', '7001-3', '06:45 AM', '06:15 AM']) expect(html).toContain(words);
        expect(html).not.toMatch(/2026|2nd Edition/);
    });

    it('a confirmation says what was booked and how to get the kit, and leaves out private details', async () => {
        const data = rider({ teamName: 'Velocity', tshirtSize: 'L', amountPaid: 1800, idNumber: '30111222', emergencyPhone: '0711999888' });
        await sendEmail(data.id, 'confirmation', data);
        const { html } = await lastMail();
        for (const words of ['Blitz Circuit, 120\u00a0km', 'Velocity', 'KES 1,800', '/account/entries', 'two to three days before ride day at Uhuru Gardens', 'must match your ID, passport or birth certificate', '0703 752 118', 'Before Ride Day']) expect(html).toContain(words);
        expect(html).not.toMatch(/30111222|0711999888|Gender|Emergency|Age on ride day|Race Day/);
        const free = rider();
        await sendEmail(free.id, 'confirmation', free);
        expect((await lastMail()).html).not.toMatch(/Amount Paid|KES|Team|Kit Size/);
    });

    it('each ride reminder says only what that day needs', async () => {
        const event = await mailEvent(YEAR);
        const map = 'https://www.google.com/maps/search/?api=1&query=Uhuru%20Gardens';
        const week = getEventReminderEmail(rider(), 7, event).html;
        for (const words of ['two to three days before ride day', 'there is no refund', 'safety-certified helmet']) expect(week).toContain(words);
        const eve = getEventReminderEmail(rider(), 1, event).html;
        for (const words of ['Helmet:', 'ID:', map]) expect(eve).toContain(words);
        const day = getEventReminderEmail(rider(), 0, event);
        expect(day.subject).toBe('Ride Day — Ride With The Warriors 2027');
        for (const words of ['7001-3', '06:45 AM', map, '0703 752 118']) expect(day.html).toContain(words);
        expect(day.html).not.toContain('Checklist');
        for (const html of [week, eve, day.html]) expect(html).not.toMatch(/Kit Size|Stretch|meals|Race Day/);
        expect(getEventReminderEmail(rider(), 0, { ...event, location: null }).html).not.toContain('Get directions');
        expect(mapUrl('Ulinzi Sports Complex, Langata')).toBe('https://maps.app.goo.gl/FqXgWrtojwBmY5GJA');
    });

    it('a payment reminder names the route and the team', async () => {
        const event = await mailEvent(YEAR);
        expect(getPaymentReminderEmail(rider({ teamName: 'Velocity' }), event, 'https://x.example').html).toContain('Your registration for Blitz Circuit, 120\u00a0km (team Velocity) is still');
        expect(getPaymentReminderEmail(rider(), event, 'https://x.example').html).toContain('Your registration for Blitz Circuit, 120\u00a0km is still');
    });

    it('a rider without a bib reads "Coming soon", never a piece of a code', async () => {
        const data = rider({ bibNumber: null });
        await sendEmail(data.id, 'confirmation', data);
        const { html } = await lastMail();
        expect(html).toContain('Coming soon');
        expect(html).not.toContain(data.id.split('-')[1]);
    });

    it('login codes and account notices name no event day', async () => {
        await sendContactChangedEmail('a@example.com', 'phone', LINK);
        const { html } = await lastMail('email:contact-changed');
        expect(html).not.toMatch(/2026|2nd Edition|July/);
        expect(html).not.toContain(LINK);
        expect(await sendOtpEmail('a@example.com', '123456')).toBe(true);
    });

    it('a name cannot put a link into an email from us', async () => {
        const data = rider({ firstName: LINK, lastName: LINK, teamName: LINK, category: LINK, emergencyContactName: LINK, idNumber: LINK });
        for (const type of ['confirmation', 'payment_reminder_periodic', 'reminder_7d', 'reminder_1d', 'reminder_day'] as const) {
            await sendEmail(data.id, type, data);
            expect((await lastMail(`email:${type}`)).html).not.toContain(LINK);
        }
        const event = await mailEvent(YEAR);
        const buyer = { firstName: LINK, lastName: LINK, email: 'a@example.com' };
        expect(getRaffleConfirmationEmail({ ...buyer, id: 'AA001', ids: ['AA001'], quantity: 1, totalAmount: 1000 }, event).html).not.toContain(LINK);
        expect(getRafflePaymentReminderEmail({ ...buyer, ticketCount: 1, totalAmount: 1000, payUrl: 'https://x.example' }, event).html).not.toContain(LINK);
        await request.post('/api/v1/admin/admins/invites').set(headers).send({ email: `${uniq()}@test.local`, name: LINK, role: 'viewer' });
        expect((await lastMail('email:admin-invite')).html).not.toContain(LINK);
        expect(getTemplatePreview('confirmation', event)).toContain('Ride With The Warriors 2027');
    });

    it("an admin's own message has the shared look, with their words as written", async () => {
        await sendBulkCustomEmail([{ email: 'a@example.com', subject: 'Route & parking', message: `Hi Ada,\nThe route changed. ${LINK}`, dedupeKey: uniq() }]);
        const { subject, html, text } = await lastMail('email:bulk');
        expect(subject).toBe('Route & parking');
        expect(text).toBe(`Hi Ada,\nThe route changed. ${LINK}`);
        expect(html).toContain('Hi Ada,<br>The route changed.');
        expect(html).toContain('KDF Airborne Fraternity');
        expect(html).not.toContain(LINK);
        // It also goes to people who did none of these.
        expect(html).not.toContain('You received this because');
    });

    it('raffle tickets carry the year and the draw day', async () => {
        expect(ticketWords(await mailEvent(YEAR))).toEqual({ title: 'Ride With The Warriors 2027 – Raffle Tickets', entry: 'OFFICIAL ENTRY 2027', draw: 'DRAW DATE: 04 JUL 2027' });
        expect(ticketWords({ ...(await mailEvent(YEAR)), date: null }).draw).toBe('DRAW ON THE RIDE DAY');
    });

    it('short links are our own: nobody else is told where they lead', async () => {
        const outside = vi.spyOn(globalThis, 'fetch');
        const link = await createShortLink('https://example.com/raffle/profile/email/jane@example.com');
        expect(outside).not.toHaveBeenCalled();
        outside.mockRestore();
        const id = link.match(/\/s\/([\w-]{8,})$/)?.[1];
        expect((await request.get(`/s/${id}`)).headers.location).toBe('https://example.com/raffle/profile/email/jane@example.com');
    });

    describe('people who asked to be told', () => {
        const ask = (email: string, firstName?: string) => request.post('/api/v1/notify').send({ email, firstName });
        const plan = async (body: object) => (await request.post('/api/v1/admin/email/bulk-send').set(headers)
            .send({ mode: 'both', message: 'Hi {firstName}, registration is open.', subject: 'Open', year: YEAR, ...body })).body;
        const old = (over: object, year = 2026) => prisma.registration.create({
            data: { id: randomUUID(), eventYear: year, circuitId: 'blitz', type: 'individual', status: 'PAID', firstName: 'Old', lastName: 'Rider', totalAmount: 0, ...over },
        });

        it('are kept under the year they asked about last', async () => {
            await prisma.notifyInterest.create({ data: { email: 'jane@example.com', firstName: 'Jane', eventYear: 2026 } });
            await ask('Jane@Example.com');
            const list = await request.get(`/api/v1/admin/notify?year=${YEAR}`).set(headers);
            expect(list.body.entries).toEqual([expect.objectContaining({ email: 'jane@example.com', firstName: 'Jane', eventYear: YEAR })]);
            const csv = await request.get(`/api/v1/admin/exports/notify.csv?year=${YEAR}`).set(headers);
            expect(csv.text).toContain('jane@example.com');
        });

        it('are a group in Messages', async () => {
            await ask('jane@example.com', 'Jane');
            await ask('sam@example.com');
            const p = await plan({ targetEntity: 'notify' });
            expect(p).toMatchObject({ emailCount: 2, smsCount: 0, recipientsCount: 2 });
            expect(p.sampleRecipients.map((r: { compiledMessage: string }) => r.compiledMessage)).toEqual(['Hi Jane, registration is open.', 'Hi Friend, registration is open.']);
        });

        it('get one opening message each, together with everyone else we know', async () => {
            await ask('ada@example.com', 'A');
            await ask('new@example.com', 'New');
            await old({ email: 'Ada@example.com', phoneNumber: '0711000001', firstName: 'Ada' });
            await old({ email: 'child@example.com', phoneNumber: '0711000001', firstName: 'Child' });
            await old({ email: 'gone@example.com', status: 'CANCELLED' });
            await old({ email: 'entered@example.com', phoneNumber: '+254711000009', status: 'UNPAID' }, YEAR);
            const p = await plan({ targetEntity: 'opening' });
            // One per email and one per phone: also a cancelled rider and one who entered already.
            expect(p).toMatchObject({ emailCount: 5, smsCount: 2, recipientsCount: 7, optedOutCount: 0 });
            const emails = await plan({ targetEntity: 'opening', mode: 'email' });
            expect(emails.sampleRecipients.map((r: { email: string }) => r.email).sort()).toEqual(['ada', 'child', 'entered', 'gone', 'new'].map(n => `${n}@example.com`));
        });
    });

    it('a contact message is kept and an admin can tick it off', async () => {
        const body = { name: LINK, email: 'visitor@example.com', phone: '0711000222', subject: 'Parking', message: 'Where can I park on the day?' };
        expect((await request.post('/api/v1/enquiry').send(body)).status).toBe(200);
        const list = await request.get('/api/v1/admin/enquiries').set(headers);
        expect(list.body).toMatchObject({ waiting: 1, enquiries: [{ ...body, doneAt: null }] });
        const viewer = (await adminWith('viewer')).headers;
        const id = list.body.enquiries[0].id;
        expect((await request.patch(`/api/v1/admin/enquiries/${id}`).set(viewer).send({ done: true })).status).toBe(403);
        expect((await request.patch(`/api/v1/admin/enquiries/${id}`).set(headers).send({ done: true })).body.enquiry.doneAt).toBeTruthy();
        expect((await request.get('/api/v1/admin/enquiries?state=waiting').set(headers)).body).toMatchObject({ waiting: 0, enquiries: [] });
        expect((await request.patch('/api/v1/admin/enquiries/none').set(headers).send({ done: true })).status).toBe(404);
        expect((await request.get('/api/v1/admin/exports/enquiries.csv').set(headers)).text).toContain('Where can I park');
    });
});
