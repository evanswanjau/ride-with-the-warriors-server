import { describe, it, expect } from 'vitest';
import type { Event } from '@sentry/node';
import { scrubEvent, scrubText, sentryEnabled } from '../../instrument.js';

describe('Sentry', () => {
    it('runs only on the test website and production, and only with a DSN', () => {
        expect(sentryEnabled('uat', 'https://k@o.ingest.sentry.io/1')).toBe(true);
        expect(sentryEnabled('production', 'https://k@o.ingest.sentry.io/1')).toBe(true);
        expect(sentryEnabled('local', 'https://k@o.ingest.sentry.io/1')).toBe(false);
        expect(sentryEnabled('test', 'https://k@o.ingest.sentry.io/1')).toBe(false);
        expect(sentryEnabled('uat', undefined)).toBe(false);
    });

    it('blanks emails, phone numbers, ID numbers and link tokens', () => {
        const text = 'Rider jane.doe@example.com 0712 345 678 +254712345678 254712345678 ID 12345678 receipt QAB1234567 token Xk3_9fLq0aZ8bYc7dWe6vUt5sRr4';
        const out = scrubText(text);
        expect(out).not.toMatch(/jane|712|345|12345678|QAB|Xk3/);
        expect(out).toContain('[email]');
        expect(out).toContain('[phone]');
        expect(out).toContain('[number]');
        expect(out).toContain('[token]');
        expect(scrubText('Entry not found')).toBe('Entry not found');
    });

    it('drops the request body, headers, query, cookies and user from an event', () => {
        const event: Event = {
            message: 'Failed for 0712345678',
            user: { email: 'a@b.co', ip_address: '1.2.3.4' },
            request: {
                method: 'POST', url: 'https://api.test/api/v1/invites/Xk3_9fLq0aZ8bYc7dWe6vUt5sRr4/accept?phone=0712345678',
                data: { firstName: 'Jane', idNumber: '12345678' }, headers: { authorization: 'Bearer x' }, cookies: { s: '1' }, query_string: 'phone=0712345678',
            },
            exception: { values: [{ type: 'Error', value: 'Duplicate a@b.co', stacktrace: { frames: [{ function: 'f', vars: { email: 'a@b.co' } }] } }] },
            breadcrumbs: [{ message: 'sent to 254712345678', data: { to: 'a@b.co' } }],
            extra: { body: { phone: '0712345678' } },
        };
        const out = scrubEvent(event);
        expect(out.user).toBeUndefined();
        expect(out.request).toEqual({ method: 'POST', url: 'https://api.test/api/v1/invites/[token]/accept' });
        expect(JSON.stringify(out)).not.toMatch(/0712345678|254712345678|a@b\.co|Jane|12345678|Bearer/);
        expect(out.exception?.values?.[0].stacktrace?.frames?.[0].vars).toBeUndefined();
    });
    it('sends no query string from spans, the trace or breadcrumbs (names typed in an admin search)', () => {
        const q = '?search=Wanjiku%20Kamau&year=2026';
        const event = {
            transaction: `GET /api/v1/admin/registrations${q}`,
            contexts: { trace: { data: { 'url.query': q.slice(1), 'http.target': `/api/v1/admin/registrations${q}`, 'url.full': `https://api.test/api/v1/admin/registrations${q}` } } },
            spans: [{ description: `GET https://api.test/x${q}`, data: { 'http.query': q.slice(1), 'http.url': `https://api.test/x${q}`, 'url.query': q.slice(1) } }],
            breadcrumbs: [{ category: 'http', data: { url: `https://api.test/x${q}` } }],
        } as unknown as Event;
        const out = JSON.stringify(scrubEvent(event));
        expect(out).not.toMatch(/Wanjiku|search=|url\.query|http\.query/);
        expect(out).toContain('/api/v1/admin/registrations');
    });
});
