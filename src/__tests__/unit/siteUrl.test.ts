import { describe, it, expect } from 'vitest';
import { bibSiteUrl, PUBLIC_SITE_URL, websiteUrl } from '../../utils/siteUrl.js';

describe('Public website address', () => {
    it('falls back to the public address; the settings override it', () => {
        expect(PUBLIC_SITE_URL).toBe('https://airbornefraternity.com/ride-with-the-warriors');
        expect(bibSiteUrl({})).toBe(PUBLIC_SITE_URL);
        expect(websiteUrl({})).toBe(PUBLIC_SITE_URL);
        expect(bibSiteUrl({ WEBSITE_URL: 'https://test.example' })).toBe('https://test.example');
        expect(bibSiteUrl({ SITE_URL: 'https://qr.example', WEBSITE_URL: 'https://test.example' })).toBe('https://qr.example');
    });
});
