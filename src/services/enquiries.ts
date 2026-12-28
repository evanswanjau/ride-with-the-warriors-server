/** Contact form messages: kept here first, then emailed to support, so a failed email loses nothing. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { createdWhere, searchTerms, type ListQuery } from './adminFilters.js';
import type { EnquiryData } from './emailLayout.js';
import { sendEnquiryEmails } from './emailService.js';

export async function saveEnquiry(data: EnquiryData): Promise<void> {
    await prisma.enquiry.create({ data });
    await sendEnquiryEmails(data);
}

/** ?state=waiting | done; both by default. */
function enquiryWhere(q: ListQuery): Prisma.EnquiryWhereInput {
    return {
        AND: [
            q.state === 'waiting' ? { doneAt: null } : q.state === 'done' ? { doneAt: { not: null } } : {},
            ...createdWhere(q),
            ...searchTerms(q.search).map((term): Prisma.EnquiryWhereInput => {
                const has = { contains: term, mode: 'insensitive' as const };
                return { OR: [{ name: has }, { email: has }, { phone: has }, { subject: has }, { message: has }] };
            }),
        ],
    };
}

const NEWEST = [{ createdAt: 'desc' as const }, { id: 'asc' as const }];

export async function enquiryList(q: ListQuery, skip: number, take: number) {
    const where = enquiryWhere(q);
    const [enquiries, count, waiting] = await Promise.all([
        prisma.enquiry.findMany({ where, skip, take, orderBy: NEWEST }),
        prisma.enquiry.count({ where }),
        prisma.enquiry.count({ where: { doneAt: null } }),
    ]);
    return { enquiries, count, waiting };
}

export const enquiriesForExport = (q: ListQuery) => prisma.enquiry.findMany({ where: enquiryWhere(q), orderBy: NEWEST });

/** Answered (or not after all). Null when there is no such message. */
export async function setEnquiryDone(id: string, done: boolean, by: string) {
    const { count } = await prisma.enquiry.updateMany({ where: { id }, data: { doneAt: done ? new Date() : null, doneBy: done ? by : null } });
    return count ? prisma.enquiry.findUnique({ where: { id } }) : null;
}
