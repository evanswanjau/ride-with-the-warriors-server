/**
 * Which areas each admin address needs. requireAdmin asks here for every request, and an address
 * without a line is refused to everybody but a super admin, so a new one is never open by accident.
 * What the role allows (only look, change, delete) is checked in auth.ts.
 */
import { can, type Area } from '../services/adminAreas.js';

export interface Rule {
    /** All of these areas. */
    all?: Area[];
    /** At least one of these. */
    any?: Area[];
    superOnly?: true;
}

const needs = (...all: Area[]): Rule => ({ all });
const oneOf = (...any: Area[]): Rule => ({ any });
const SUPER: Rule = { superOnly: true };

/** The first line that fits counts, so a fixed word stands before `:id`. Methods: several with a bar, or ANY. */
export const ACCESS: readonly (readonly [methods: string, path: string, rule: Rule])[] = [
    ['ANY', '/admins', SUPER],
    ['ANY', '/admins/*', SUPER],

    // One search for both desks. What may be marked depends on the item: see routes/admin/checkin.ts.
    ['GET', '/checkin', oneOf('checkin', 'bikes')],
    ['GET|POST', '/checkin/entry/:id', needs('checkin')],
    ['POST', '/checkin/:id', oneOf('checkin', 'bikes')],

    // Paid or not, and cancelling, need a second area: see routes/admin/bike-hires.ts.
    ['GET', '/bike-hires', needs('bikes')],
    ['POST', '/bike-hires/:id/status', needs('bikes')],

    // Counts only, for choosing who gets a message.
    ['GET', '/registrations/options', oneOf('registrations', 'messages')],
    ['GET', '/registrations/counts', oneOf('registrations', 'messages')],
    ['GET', '/registrations/stats/summary', needs('registrations')],
    ['PATCH', '/registrations/:id', needs('registrations', 'money')],
    ['POST', '/registrations/:id/pay-share', needs('registrations', 'money')],
    ['POST', '/registrations/:id/refund-notes', needs('money')],
    ['GET', '/registrations', needs('registrations')],
    ['GET', '/registrations/:id', needs('registrations')],
    ['GET', '/registrations/:id/history', needs('registrations')],
    ['PATCH', '/registrations/:id/id-number', needs('registrations')],
    ['PATCH', '/registrations/:id/details', needs('registrations')],
    ['POST', '/registrations/:id/move', needs('registrations')],
    ['POST', '/registrations/:id/cancel', needs('registrations')],
    ['POST', '/registrations/:id/cancel-rider', needs('registrations')],
    ['GET|POST', '/bibs/*', needs('registrations')],
    ['GET', '/waitlist', needs('registrations')],

    ['GET', '/payments', needs('money')],
    ['GET', '/payments/riders', needs('money')],
    ['GET', '/payments/stats/summary', needs('money')],
    ['GET', '/payments/registration/:id', needs('money')],
    ['GET', '/payments/reconciliation', needs('money')],
    ['GET', '/payments/flags', needs('money')],
    ['GET', '/payments/unmatched', needs('money')],
    ['GET', '/payments/reports', needs('money')],
    ['POST', '/payments/reports/:id/:decision', needs('money')],
    ['POST', '/payments/reconcile', needs('money')],
    ['POST', '/payments/match', needs('money')],
    ['POST', '/payments/record', needs('money')],
    ['POST', '/payments/:id/resolve', needs('money')],
    ['POST', '/payments/:id/problem', needs('money')],
    ['POST', '/payments/unmatched/:id/close', needs('money')],
    ['GET', '/raffle', needs('money')],
    ['PATCH|DELETE', '/raffle/:id', needs('money')],
    ['GET', '/donations', needs('money')],
    ['GET', '/donations/stats/summary', needs('money')],
    ['DELETE', '/donations/:id', needs('money')],

    ['POST', '/email/trigger-reminders', SUPER],
    ['GET|POST', '/email/*', needs('messages')],
    ['GET|POST', '/notifications', needs('messages')],
    ['GET|POST', '/notifications/*', needs('messages')],
    ['GET', '/announcements', needs('messages')],
    ['GET', '/announcements/:kind/preview', needs('messages')],
    ['POST', '/announcements/thanks/send', needs('messages')],
    ['GET', '/notify', needs('messages')],
    ['GET', '/feedback', needs('messages')],
    ['GET', '/enquiries', needs('messages')],
    ['PATCH', '/enquiries/:id', needs('messages')],
    ['GET|POST', '/referrals', needs('messages')],
    ['GET', '/referrals/export', needs('messages')],
    ['GET', '/referrals/tickets/:id', needs('messages')],
    ['PATCH|DELETE', '/referrals/:id', needs('messages')],

    // The year menu is on every page; without Events and pricing it gets the years only.
    ['GET', '/events', {}],
    ['POST', '/events', needs('events')],
    ['GET', '/events/:id/readiness', needs('events')],
    ['PATCH', '/events/:id', needs('events')],
    ['POST', '/events/:id/:what/:action', needs('events')],

    // Each gets the parts of their own areas.
    ['GET', '/dashboard', oneOf('registrations', 'money', 'messages', 'events')],
    ['GET', '/dashboard/latest', oneOf('registrations', 'money')],

    ['GET', '/exports/registrations.csv', needs('registrations')],
    ['GET', '/exports/waitlist.csv', needs('registrations')],
    ['GET', '/exports/payments.csv', needs('money')],
    ['GET', '/exports/raffle.csv', needs('money')],
    ['GET', '/exports/donations.csv', needs('money')],
    ['GET', '/exports/feedback.csv', needs('messages')],
    ['GET', '/exports/notify.csv', needs('messages')],
    ['GET', '/exports/enquiries.csv', needs('messages')],
];

// Capitals and a slash at the end reach the same route in Express, so they do here.
const PATTERNS = ACCESS.map(([methods, path, rule]) => ({
    methods: methods.split('|'),
    path: new RegExp(`^${path.replace(/\./g, '\\.').replace(/\*/g, '.+').replace(/:\w+/g, '[^/]+')}/?$`, 'i'),
    rule,
}));

/** The rule of an address under /api/v1/admin ("/payments"), or null when it has none. */
export function accessRule(method: string, path: string): Rule | null {
    const asked = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
    return PATTERNS.find(p => (p.methods.includes(asked) || p.methods[0] === 'ANY') && p.path.test(path))?.rule ?? null;
}

/** May this account ask for this address? */
export function mayAsk(admin: { role: string; areas: string[] }, method: string, path: string): boolean {
    if (admin.role === 'super_admin') return true;
    const rule = accessRule(method, path);
    if (!rule || rule.superOnly) return false;
    return can(admin, ...(rule.all ?? [])) && (!rule.any || rule.any.some(a => can(admin, a)));
}

/** Every name an amount, a payment or a payment code has in an answer. */
export const MONEY_KEYS: ReadonlySet<string> = new Set([
    'amount', 'amountKes', 'totalAmount', 'askedKes', 'paidKes', 'unpaidKes', 'refundedKes', 'netKes', 'due', 'price', 'priceKes', 'pricing', 'rafflePrice', 'bikeHirePrice',
    'revenue', 'registrationRevenue', 'revenueByCircuit', 'money', 'payments', 'hasPayment', 'mpesaCode', 'mpesaReceiptNumber', 'paymentDetails',
]);

/** The same answer without any of them, however deep. */
export const withoutMoney = (body: unknown): unknown =>
    body === undefined ? body : JSON.parse(JSON.stringify(body, (key, value) => (MONEY_KEYS.has(key) ? undefined : value)));

/** Events and pricing is where the public prices are set, so its own answers keep them. */
export const hidesMoney = (admin: { role: string; areas: string[] }, path: string): boolean => !can(admin, 'money') && !/^\/events(\/|$)/i.test(path);
