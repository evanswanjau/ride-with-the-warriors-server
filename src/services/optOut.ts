/**
 * Who asked for no more news. Every news message carries the contact's own link; one row per
 * email address or phone number, made when the first link is. Messages about a rider's own entry
 * or payment do not look here.
 */
import { randomBytes } from 'crypto';
import { prisma } from '../storage/prisma.js';
import { MAX_EMAIL_LENGTH, normalizeEmail, smsNumber } from '../utils/identity.js';
import { serverUrl } from '../utils/shortLinkService.js';

export type OptOutChannel = 'EMAIL' | 'SMS';
/** page: what a person opens. oneClick: what a mail app POSTs to (the List-Unsubscribe header). */
export type OptOutLink = { page: string; oneClick: string };

/** The most contacts in one database query. */
const CHUNK = 5000;

function chunks<T>(all: T[]): T[][] {
    return Array.from({ length: Math.ceil(all.length / CHUNK) }, (_, i) => all.slice(i * CHUNK, (i + 1) * CHUNK));
}

/** Null for what is not a contact. One too long to be real would make the database refuse all the others with it. */
function normalise(contact: string, channel: OptOutChannel): string | null {
    if (channel === 'SMS') return smsNumber(contact);
    const email = normalizeEmail(contact);
    return email && email.length <= MAX_EMAIL_LENGTH ? email : null;
}

/** Of these emails and phone numbers, the ones that asked to stop (normalised). */
export async function optedOut(contacts: string[]): Promise<Set<string>> {
    const wanted = new Set(contacts.flatMap(c => normalise(c, c.includes('@') ? 'EMAIL' : 'SMS') ?? []));
    const stopped = new Set<string>();
    for (const part of chunks([...wanted])) {
        const rows = await prisma.contactOptOut.findMany({ where: { contact: { in: part }, optedOutAt: { not: null } }, select: { contact: true } });
        for (const row of rows) stopped.add(row.contact);
    }
    return stopped;
}

/** Each contact's unsubscribe link, keyed by the normalised contact. A contact keeps its link for good. */
export async function optOutLinks(contacts: { contact: string; channel: OptOutChannel }[]): Promise<Map<string, OptOutLink>> {
    const wanted = new Map<string, OptOutChannel>();
    for (const { contact, channel } of contacts) {
        const normal = normalise(contact, channel);
        if (normal) wanted.set(normal, channel);
    }
    const server = serverUrl();
    const links = new Map<string, OptOutLink>();
    for (const part of chunks([...wanted])) {
        // Rows that are there already stay as they are (also when two sends run at once).
        await prisma.contactOptOut.createMany({
            data: part.map(([contact, channel]) => ({ id: randomBytes(9).toString('base64url'), contact, channel })),
            skipDuplicates: true,
        });
        const rows = await prisma.contactOptOut.findMany({ where: { contact: { in: part.map(([contact]) => contact) } }, select: { id: true, contact: true } });
        for (const { id, contact } of rows) links.set(contact, { page: `${server}/u/${id}`, oneClick: `${server}/api/v1/unsubscribe/${id}` });
    }
    return links;
}
