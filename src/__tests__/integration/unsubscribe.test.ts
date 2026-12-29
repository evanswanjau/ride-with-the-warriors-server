/**
 * The unsubscribe link of news messages (src/routes/unsubscribe.ts, src/services/optOut.ts).
 * Needs DATABASE_URL. Skipped otherwise.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import supertest from 'supertest';

import app from '../../index.js';
import { prisma } from '../../storage/prisma.js';
import { optedOut, optOutLinks } from '../../services/optOut.js';
import { serializeMail, deserializeMail } from '../../services/outbox.js';
import { websiteUrl } from '../../utils/siteUrl.js';

const request = supertest(app);

describe.skipIf(!process.env.DATABASE_URL)('unsubscribe', () => {
    const EMAIL = 'jane.doe@x.com';
    const clean = () => prisma.contactOptOut.deleteMany({});
    beforeEach(clean);
    afterAll(clean);

    /** The link of one contact: the path of the page, the path of the API and the id. */
    async function link(contact = EMAIL, channel: 'EMAIL' | 'SMS' = 'EMAIL') {
        const made = [...(await optOutLinks([{ contact, channel }])).values()][0];
        const id = made.page.split('/').at(-1)!;
        return { ...made, id, path: `/u/${id}`, api: `/api/v1/unsubscribe/${id}` };
    }

    it('gives a page address and a one-click address on this server', async () => {
        const l = await link();
        expect(l.id).toMatch(/^[\w-]{12}$/);
        expect(l.page).toMatch(new RegExp(`^https?://[^/]+/u/${l.id}$`));
        expect(l.oneClick).toBe(l.page.replace(`/u/${l.id}`, l.api));
    });

    it('opening the link changes nothing', async () => {
        const l = await link();
        const page = await request.get(l.path);
        expect([page.status, page.headers.location]).toEqual([302, `${websiteUrl()}/unsubscribe/${l.id}`]);
        const api = await request.get(l.api);
        expect([api.status, api.body]).toEqual([200, { contact: 'j***@x.com', channel: 'EMAIL', optedOut: false }]);
        expect(await optedOut([EMAIL])).toEqual(new Set());
    });

    it('one POST is enough, twice is fine', async () => {
        const l = await link();
        for (let i = 0; i < 2; i++) {
            const res = await request.post(l.api);
            expect([res.status, res.body]).toEqual([200, { optedOut: true }]);
        }
        expect(await optedOut([' Jane.Doe@X.com '])).toEqual(new Set([EMAIL]));
        expect((await request.get(l.api)).body.optedOut).toBe(true);
    });

    it('coming back works', async () => {
        const l = await link();
        await request.post(l.api);
        const res = await request.delete(l.api);
        expect([res.status, res.body]).toEqual([200, { optedOut: false }]);
        expect(await optedOut([EMAIL])).toEqual(new Set());
    });

    it('the answer hides the contact', async () => {
        const email = await link();
        expect((await request.get(email.api)).text).not.toContain(EMAIL);
        const phone = await link('0712 345 678', 'SMS');
        const res = await request.get(phone.api);
        expect(res.body).toEqual({ contact: '2547***78', channel: 'SMS', optedOut: false });
    });

    it('an unknown link is 404', async () => {
        for (const method of ['get', 'post', 'delete'] as const) {
            const res = await request[method]('/api/v1/unsubscribe/nothing-here');
            expect([res.status, res.body.error?.code]).toEqual([404, 'UNSUBSCRIBE_LINK_NOT_FOUND']);
        }
        expect(await prisma.contactOptOut.count()).toBe(0);
    });

    it('an unknown link still opens the page, which says so', async () => {
        const res = await request.get('/u/a%20b%3Fc');
        expect([res.status, res.headers.location]).toEqual([302, `${websiteUrl()}/unsubscribe/a%20b%3Fc`]);
    });

    it('the same contact keeps its link', async () => {
        const first = await link('Jane@X.com');
        expect((await link('jane@x.com')).page).toBe(first.page);
        expect(await prisma.contactOptOut.count()).toBe(1);
    });

    it('keys links by the normalised contact and skips what is not one', async () => {
        const links = await optOutLinks([
            { contact: ' Jane@X.com ', channel: 'EMAIL' }, { contact: '0712345678', channel: 'SMS' },
            { contact: '+44 7700 900123', channel: 'SMS' }, { contact: 'not an email', channel: 'EMAIL' },
            { contact: '12345', channel: 'SMS' },
        ]);
        expect([...links.keys()].sort()).toEqual(['254712345678', '447700900123', 'jane@x.com']);
        expect(await prisma.contactOptOut.count()).toBe(3);
    });

    it('skips a contact that is too long to be one', async () => {
        const digits = Array.from({ length: 20_000 }, () => 1 + Math.floor(Math.random() * 9)).join('');
        const links = await optOutLinks([
            { contact: digits, channel: 'SMS' }, { contact: '4477009001231234', channel: 'SMS' },
            { contact: `${digits}@x.com`, channel: 'EMAIL' }, { contact: `${'a'.repeat(249)}@x.com`, channel: 'EMAIL' },
            { contact: `${'a'.repeat(248)}@x.com`, channel: 'EMAIL' }, { contact: '447700900123123', channel: 'SMS' },
        ]);
        expect([...links.keys()].sort()).toEqual(['447700900123123', `${'a'.repeat(248)}@x.com`]);
        expect(await optedOut([digits, `${digits}@x.com`])).toEqual(new Set());
    });

    it('a number of another country can stop too', async () => {
        const l = await link('+44 7700 900123', 'SMS');
        await request.post(l.api);
        expect(await optedOut(['+447700900123', '0712345678', '', 'junk'])).toEqual(new Set(['447700900123']));
    });

    it('takes thousands of contacts at once', async () => {
        const many = Array.from({ length: 12_000 }, (_, i) => ({ contact: `rider${i}@x.com`, channel: 'EMAIL' as const }));
        const links = await optOutLinks(many);
        expect(links.size).toBe(12_000);
        await prisma.contactOptOut.updateMany({ data: { optedOutAt: new Date() } });
        expect((await optedOut(many.map(m => m.contact))).size).toBe(12_000);
        expect((await optOutLinks(many)).get('rider11999@x.com')).toEqual(links.get('rider11999@x.com'));
    }, 60_000);

    it('one click from a mail app', async () => {
        const l = await link();
        const res = await request.post(l.api)
            .set('Content-Type', 'application/x-www-form-urlencoded')
            .send('List-Unsubscribe=One-Click');
        expect([res.status, res.body]).toEqual([200, { optedOut: true }]);
        expect(await optedOut([EMAIL])).toEqual(new Set([EMAIL]));
    });

    it('a queued email keeps its headers', () => {
        const headers = { 'List-Unsubscribe': '<https://x.test/api/v1/unsubscribe/abc>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
        const stored = serializeMail({ to: EMAIL, subject: 'News', text: 'Hello', headers });
        expect(deserializeMail(stored).headers).toEqual(headers);
    });
});
