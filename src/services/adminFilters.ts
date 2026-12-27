/** How every admin list reads its address: words and phones to search for, days, and lists with commas. */
import { normalizePhone } from '../utils/identity.js';

export type ListQuery = Record<string, unknown>;
export const DAY_MS = 86_400_000;

const PHONE_CHARS = /^[\d\s+().-]+$/;
const digitsOf = (s: string) => s.replace('(0)', '').replace(/\D/g, '');

/** A phone, or the beginning of one, without its 0 or 254; null when it is not one. */
function localPhone(term: string): string | null {
    if (!PHONE_CHARS.test(term)) return null;
    const digits = digitsOf(term);
    const whole = normalizePhone(digits);
    if (whole) return whole.slice(3);
    return digits.match(/^(?:0|254)([17]\d{2,8})$/)?.[1] ?? null;
}

/** How a phone typed in any form may be stored: 2547…, or in a few old rows 07… or +2547…. Empty when it is not a phone. */
export function phoneStarts(term: string): string[] {
    const local = localPhone(term);
    return local ? ['254', '0', '+254'].map(p => `${p}${local}`) : [];
}

/** The words to look for. A phone typed with spaces counts as one word. */
export function searchTerms(search: unknown): string[] {
    const text = String(search ?? '').trim();
    if (/^(\+|0|254)/.test(text) && PHONE_CHARS.test(text)) return [digitsOf(text)];
    // "Kiptoo 0700 010 486": join the numbers only when together they are a phone.
    const joined = text.replace(/\+?\d[\d\s().-]*\d/g, run => (normalizePhone(digitsOf(run)) ? digitsOf(run) : run));
    return joined.split(/\s+/).filter(Boolean);
}

export const listOf = (v: unknown): string[] => (v === undefined || v === null ? [] : String(v).split(',').map(s => s.trim()).filter(Boolean));
export const known = <T extends string>(values: string[], all: readonly T[]) => values.filter((v): v is T => (all as readonly string[]).includes(v));

/** The start of a Kenyan day (UTC+3), or the given moment when a full date and time is sent. */
function startOfDay(v: string): Date | null {
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00+03:00` : v);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** ?dateFrom and ?dateTo as Kenyan days, both included; empty when neither is set. */
export function createdWhere(q: ListQuery): { createdAt: { gte?: Date; lt?: Date } }[] {
    const from = q.dateFrom ? startOfDay(String(q.dateFrom)) : null;
    const to = q.dateTo ? startOfDay(String(q.dateTo)) : null;
    return [
        ...(from ? [{ createdAt: { gte: from } }] : []),
        ...(to ? [{ createdAt: { lt: new Date(to.getTime() + DAY_MS) } }] : []),
    ];
}

/** ?page and ?limit for a paged list. */
export function pageOf(q: ListQuery, usual: number) {
    const page = Math.max(1, Math.floor(Number(q.page)) || 1);
    const limit = Math.max(1, Math.floor(Number(q.limit)) || usual);
    return { page, limit, skip: (page - 1) * limit, answer: (total: number) => ({ total, pages: Math.ceil(total / limit), page, limit }) };
}
