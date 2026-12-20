/**
 * Error tracking. Sentry starts only on the test website (APP_ENV=uat) and production, and
 * only when SENTRY_DSN is set; local runs and tests send nothing. Events are tagged with
 * APP_ENV. Nothing a rider typed or can be identified by leaves the server: request bodies,
 * headers, cookies, query strings and users are dropped, and emails, phone numbers, ID
 * numbers and link tokens are blanked out of every message (scrubEvent).
 */
import * as Sentry from '@sentry/node';
import type { AppEnv } from './config.js';

let started = false;

const PATTERNS: [RegExp, string][] = [
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
    // Kenyan mobile numbers in any form: 0712…, 254712…, +254 712 …
    [/(?:\+?254|\b0)[\s-]?[17]\d{2}[\s-]?\d{3}[\s-]?\d{3}\b/g, '[phone]'],
    // Long random tokens (invite, pay-later and login links) and any other long id.
    [/\b[A-Za-z0-9_-]{24,}\b/g, '[token]'],
    // M-Pesa receipts: 10 capital letters and digits.
    [/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{10}\b/g, '[receipt]'],
    // National ID and passport numbers.
    [/\b[A-Z]{0,2}\d{6,10}\b/g, '[number]'],
];

/** Blanks personal data out of a string. */
export function scrubText(text: string): string {
    return PATTERNS.reduce((s, [re, label]) => s.replace(re, label), text);
}

/** Query strings carry what people typed (admin ?search=, names): never sent. */
const QUERY_KEYS = new Set(['url.query', 'http.query', 'query', 'query_string']);
const withoutQuery = (text: string) => text.replace(/\?[^\s#]*/g, '');

/** Drops query keys and cuts the query off every other string. */
function dropQueries<T>(value: T, depth = 0): T {
    if (depth > 6) return value;
    if (typeof value === 'string') return withoutQuery(value) as T;
    if (Array.isArray(value)) return value.map(v => dropQueries(v, depth + 1)) as T;
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value)
            .filter(([k]) => !QUERY_KEYS.has(k))
            .map(([k, v]) => [k, dropQueries(v, depth + 1)])) as T;
    }
    return value;
}

function scrubDeep<T>(value: T, depth = 0): T {
    if (depth > 6) return '[deep]' as T;
    if (typeof value === 'string') return scrubText(withoutQuery(value)) as T;
    if (Array.isArray(value)) return value.map(v => scrubDeep(v, depth + 1)) as T;
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).filter(([k]) => !QUERY_KEYS.has(k)).map(([k, v]) => [k, scrubDeep(v, depth + 1)])) as T;
    }
    return value;
}

/** Removes what could identify a rider from an event before it is sent. */
export function scrubEvent<E extends Sentry.Event>(event: E): E {
    delete event.user;
    if (event.request) {
        const { method, url } = event.request;
        event.request = { method, url: url ? scrubText(withoutQuery(url)) : undefined };
    }
    if (event.message) event.message = scrubText(event.message);
    for (const ex of event.exception?.values ?? []) {
        if (ex.value) ex.value = scrubText(ex.value);
        for (const frame of ex.stacktrace?.frames ?? []) delete frame.vars;
    }
    if (event.breadcrumbs) {
        event.breadcrumbs = event.breadcrumbs.map(b => ({
            ...b,
            message: b.message ? scrubText(withoutQuery(b.message)) : b.message,
            data: b.data ? scrubDeep(b.data) : b.data,
        }));
    }
    if (event.extra) event.extra = scrubDeep(event.extra);
    if (event.contexts) event.contexts = scrubDeep(event.contexts);
    if (event.transaction) event.transaction = scrubText(withoutQuery(event.transaction));
    for (const span of event.spans ?? []) {
        if (span.description) span.description = scrubText(withoutQuery(span.description));
        if (span.data) span.data = scrubDeep(dropQueries(span.data));
    }
    return event;
}

/** Whether Sentry should run here. */
export function sentryEnabled(env: AppEnv, dsn: string | undefined): boolean {
    return !!dsn && (env === 'uat' || env === 'production');
}

export function initSentry(env: AppEnv) {
    const dsn = process.env.SENTRY_DSN;
    if (started || !sentryEnabled(env, dsn)) return;
    Sentry.init({
        dsn,
        environment: env,
        release: process.env.VERCEL_GIT_COMMIT_SHA,
        tracesSampleRate: env === 'production' ? 0.1 : 0.2,
        // Never send request bodies, headers or IP addresses: they carry personal data and tokens.
        sendDefaultPii: false,
        maxValueLength: 500,
        beforeSend: event => scrubEvent(event),
        beforeSendTransaction: event => scrubEvent(event),
        beforeBreadcrumb: crumb => (crumb.category === 'console' && crumb.level !== 'error' && crumb.level !== 'warning' ? null : crumb),
    });
    started = true;
}

export { Sentry };
