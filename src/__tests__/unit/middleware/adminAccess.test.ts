/** Which areas an admin address needs, and that no address is forgotten. */
import { describe, expect, it } from 'vitest';
import type { Router } from 'express';
import app from '../../../index.js';
import { accessRule } from '../../../middleware/adminAccess.js';
import { AREAS, areasOf, can, defaultAreas } from '../../../services/adminAreas.js';

type Layer = { regexp: RegExp & { fast_slash?: boolean }; route?: { path: string; methods: Record<string, boolean> }; handle: { stack?: Layer[] } };

/** Every address under /api/v1/admin, as the routers have it. */
function adminAddresses(): { method: string; path: string }[] {
    const found: { method: string; path: string }[] = [];
    for (const layer of (app as unknown as { _router: { stack: Layer[] } })._router.stack) {
        const base = layer.regexp.source.match(/^\^\\\/api\\\/v1\\\/admin\\\/([\w-]+)/)?.[1];
        if (!base || !layer.handle.stack) continue;
        for (const r of (layer.handle as unknown as Router & { stack: Layer[] }).stack) {
            if (r.route) for (const m of Object.keys(r.route.methods)) found.push({ method: m.toUpperCase(), path: `/${base}${r.route.path === '/' ? '' : r.route.path}` });
        }
    }
    return found;
}

describe('areas an admin address needs', () => {
    it('every admin address has a rule', () => {
        const all = adminAddresses().filter(a => !a.path.startsWith('/auth/'));
        expect(all.length).toBeGreaterThan(70);
        const without = all.filter(a => !accessRule(a.method, a.path.replace(/:\w+/g, 'x1')));
        expect(without).toEqual([]);
    });

    it('an address nobody wrote a rule for is refused', () => {
        expect(accessRule('GET', '/something-new')).toBeNull();
        expect(accessRule('PUT', '/payments')).toBeNull();
        expect(accessRule('GET', '/payments/a/b/c')).toBeNull();
    });

    it('the same address written another way has the same rule', () => {
        const money = { all: ['money'] };
        for (const path of ['/payments', '/Payments', '/payments/', '/PAYMENTS/']) expect(accessRule('GET', path)).toMatchObject(money);
        expect(accessRule('HEAD', '/payments')).toMatchObject(money);
        expect(accessRule('get', '/payments')).toMatchObject(money);
    });

    it('actions of two areas need both', () => {
        expect(accessRule('PATCH', '/registrations/r1')).toMatchObject({ all: ['registrations', 'money'] });
        expect(accessRule('POST', '/registrations/r1/pay-share')).toMatchObject({ all: ['registrations', 'money'] });
        expect(accessRule('POST', '/registrations/r1/refund-notes')).toMatchObject({ all: ['money'] });
        expect(accessRule('PATCH', '/registrations/r1/details')).toMatchObject({ all: ['registrations'] });
    });
});

describe('areas of an account', () => {
    it('a super admin has all of them, others what is ticked', () => {
        expect(areasOf({ role: 'super_admin', areas: [] })).toEqual([...AREAS]);
        expect(areasOf({ role: 'admin', areas: ['money', 'nonsense'] })).toEqual(['money']);
        expect(areasOf({ role: 'admin' })).toEqual([]);
        expect(can({ role: 'admin', areas: ['bikes'] }, 'bikes', 'money')).toBe(false);
        expect(can({ role: 'admin', areas: ['bikes', 'money'] }, 'bikes', 'money')).toBe(true);
        expect(can(undefined, 'bikes')).toBe(false);
    });

    it('accounts from before keep what the design says', () => {
        expect(defaultAreas('admin')).toEqual(['checkin', 'bikes', 'registrations', 'money']);
        expect(defaultAreas('viewer')).toEqual([...AREAS]);
    });
});
