/**
 * Who gets the announcements: every email address and phone number we know, each one once.
 * Never an admin's email, an emergency contact, or someone who asked to stop (services/optOut.ts).
 */
import { prisma } from '../storage/prisma.js';
import { MAX_EMAIL_LENGTH, normalizeEmail, smsNumber } from '../utils/identity.js';
import { optedOut } from './optOut.js';
import { PAID_RIDER_STATUSES } from './riderCap.js';

export type Contact = { channel: 'EMAIL' | 'SMS'; to: string; firstName: string };

type Known = { name?: string | null; email?: string | null; phone?: string | null };

const NEWEST_FIRST = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

/**
 * The name to greet someone with, or null. Anyone can type anything next to another person's
 * address, so only a plain name passes: never a web address or a message.
 */
export function greetingName(raw: string | null | undefined): string | null {
    const [first = ''] = (raw ?? '').normalize('NFC').replace(/[‘’ʼ]/g, "'").trim().split(/\s+/);
    return first.length <= 20 && /^\p{L}+(['-]\p{L}+)*$/u.test(first) ? first : null;
}

/**
 * An email as we send to it. "jane@x.com,", "<jane@x.com>" or "jane@x.com." would reach Jane a second
 * time, also when she asked to stop, so it is not used. Nor is one too long to be an address.
 */
export function usableEmail(raw: string | null | undefined): string | null {
    const email = normalizeEmail(raw);
    return email && email.length <= MAX_EMAIL_LENGTH && !/[,;:<>()[\]"\\]|\.$/.test(email) ? email : null;
}

/** One row per email and one per phone, with the first name found for it. Without admins. */
async function onePerContact(people: Known[]): Promise<Contact[]> {
    const admins = await prisma.admin.findMany({ select: { email: true } });
    const adminEmails = new Set(admins.map(a => normalizeEmail(a.email)));
    const found = new Map<string, { channel: Contact['channel']; name: string | null }>();
    const add = (channel: Contact['channel'], to: string | null, name: string | null) => {
        if (to) found.set(to, { channel, name: found.get(to)?.name ?? name });
    };
    for (const person of people) {
        const name = greetingName(person.name);
        const email = usableEmail(person.email);
        if (!adminEmails.has(email)) add('EMAIL', email, name);
        add('SMS', smsNumber(person.phone), name);
    }
    return [...found].map(([to, { channel, name }]) => ({ channel, to, firstName: name ?? 'Friend' }));
}

/** Everyone who ever gave us a contact of their own. The first table with a name for it wins, newest first. */
async function everyoneWeKnow(): Promise<Known[]> {
    const names = { firstName: true, email: true } as const;
    // One after another: these are big reads, and payments need the database too.
    const riders = await prisma.registration.findMany({ orderBy: NEWEST_FIRST, select: { ...names, phoneNumber: true } });
    const profiles = await prisma.riderProfile.findMany({ orderBy: NEWEST_FIRST, select: { ...names, phoneNumber: true } });
    const accounts = await prisma.account.findMany({ orderBy: NEWEST_FIRST, select: { ...names, phone: true } });
    const buyers = await prisma.raffleTicket.findMany({ orderBy: NEWEST_FIRST, select: { ...names, phoneNumber: true } });
    const donors = await prisma.donation.findMany({ orderBy: NEWEST_FIRST, select: { name: true, email: true, phone: true } });
    const invited = await prisma.teamInvite.findMany({ orderBy: NEWEST_FIRST, select: { ...names, phone: true } });
    const askers = await prisma.enquiry.findMany({ orderBy: NEWEST_FIRST, select: { name: true, email: true, phone: true } });
    const influencers = await prisma.referral.findMany({ orderBy: NEWEST_FIRST, select: { influencerName: true, influencerEmail: true, influencerPhone: true } });
    const waiting = await prisma.notifyInterest.findMany({ orderBy: NEWEST_FIRST, select: names });
    const withNumber = (x: { firstName: string; email: string | null; phoneNumber: string | null }): Known => ({ name: x.firstName, email: x.email, phone: x.phoneNumber });
    const withPhone = (x: { firstName: string | null; email: string | null; phone?: string | null }): Known => ({ name: x.firstName, email: x.email, phone: x.phone });
    return [
        ...riders.map(withNumber),
        ...profiles.map(withNumber),
        ...accounts.map(withPhone),
        ...buyers.map(withNumber),
        ...donors,
        ...invited.map(withPhone),
        ...askers,
        ...influencers.map(x => ({ name: x.influencerName, email: x.influencerEmail, phone: x.influencerPhone })),
        ...waiting.map(withPhone),
    ];
}

/** The riders with a place that year. `login` is the rider's own account, when it is not the one that entered them. */
async function ridersWithAPlace(year: number): Promise<(Known & { login: Known | null })[]> {
    const contact = { select: { firstName: true, email: true, phone: true } } as const;
    const riders = await prisma.registration.findMany({
        where: { eventYear: year, status: { in: [...PAID_RIDER_STATUSES] } },
        orderBy: NEWEST_FIRST,
        select: { firstName: true, email: true, phoneNumber: true, account: contact, participantAccount: contact, registrationGroup: { select: { account: contact } } },
    });
    return riders.map(r => {
        // A rider with no phone or email of their own that works: whoever entered them, by their own name.
        const own = usableEmail(r.email) || smsNumber(r.phoneNumber);
        const holder = r.registrationGroup?.account ?? r.account;
        const from = own ? { name: r.firstName, email: r.email, phone: r.phoneNumber } : { name: holder?.firstName, email: holder?.email, phone: holder?.phone };
        return { ...from, login: r.participantAccount };
    });
}

/** Every contact, also those who asked to stop: whoever sends to this list must leave them out. */
export async function everyoneBeforeOptOuts({ withoutConfirmed }: { withoutConfirmed?: number } = {}): Promise<Contact[]> {
    const all = await onePerContact(await everyoneWeKnow());
    if (withoutConfirmed === undefined) return all;
    const confirmed = (await ridersWithAPlace(withoutConfirmed)).flatMap(r => [r, r.login]);
    const taken = new Set(confirmed.flatMap(c => [usableEmail(c?.email), smsNumber(c?.phone)]));
    return all.filter(c => !taken.has(c.to));
}

async function withoutOptedOut(contacts: Contact[]): Promise<Contact[]> {
    const stopped = await optedOut(contacts.map(c => c.to));
    return contacts.filter(c => !stopped.has(c.to));
}

/** Everyone who may get news. `withoutConfirmed`: without the riders who have a place in that year. */
export async function everyone(opts: { withoutConfirmed?: number } = {}): Promise<Contact[]> {
    return withoutOptedOut(await everyoneBeforeOptOuts(opts));
}

/** The riders who have a place in that year, by their own contact or else that of the account that entered them. */
export async function confirmedRiders(year: number): Promise<Contact[]> {
    return withoutOptedOut(await onePerContact(await ridersWithAPlace(year)));
}
