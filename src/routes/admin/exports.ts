/**
 * Admin CSV exports, built on the server (replaces exporting from the browser).
 *
 *   GET /api/v1/admin/exports/registrations.csv?year=2026
 *   GET /api/v1/admin/exports/raffle.csv?year=2026
 *   GET /api/v1/admin/exports/donations.csv?year=2026
 *   GET /api/v1/admin/exports/payments.csv?year=2026
 *   GET /api/v1/admin/exports/feedback.csv?year=2026
 *   GET /api/v1/admin/exports/notify.csv?year=2026      people who asked to be told when registration opens
 *   GET /api/v1/admin/exports/waitlist.csv?year=2026
 *   GET /api/v1/admin/exports/enquiries.csv             contact form messages
 *
 * Every year when ?year is missing. Each file takes the same search and filters as its page
 * (services/registrations/adminList.ts, adminRaffle.ts, adminDonations.ts, adminPayments.ts, adminFeedback.ts).
 * Viewers may not export; every download is in the admin audit log (middleware/adminAudit.ts).
 */
import { Router, type Response } from 'express';
import { prisma } from '../../storage/prisma.js';
import { can } from '../../services/adminAreas.js';
import { requireAdmin, requireRole, type AuthenticatedRequest } from '../../middleware/auth.js';
import { currentEvent, yearParam } from '../../services/events.js';
import { toCsv, type CsvValue } from '../../utils/csv.js';
import { donationsForExport } from '../../services/adminDonations.js';
import { enquiriesForExport } from '../../services/enquiries.js';
import { feedbackForExport } from '../../services/adminFeedback.js';
import { paymentsForExport } from '../../services/adminPayments.js';
import { ticketsForExport } from '../../services/adminRaffle.js';
import { registrationOrder, registrationWhere } from '../../services/registrations/adminList.js';
import { listWaitlist } from '../../services/registrations/waitlist.js';
import { entryCodeOf } from '../../services/registrations/entries.js';

export const adminExportsRouter = Router();
adminExportsRouter.use(requireAdmin, requireRole('admin'));

function send(res: Response, name: string, year: number | undefined, header: string[], rows: CsvValue[][]) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}-${year ?? 'all'}.csv"`);
    res.send('\uFEFF' + toCsv(header, rows)); // BOM so Excel reads UTF-8
}

adminExportsRouter.get('/registrations.csv', async (req: AuthenticatedRequest, res, next) => {
    try {
        const year = yearParam(req.query.year);
        const money = can(req.admin, 'money');
        const regs = await prisma.registration.findMany({
            where: registrationWhere(req.query),
            orderBy: req.query.sort && (money || req.query.sort !== 'amount') ? registrationOrder(req.query) : [{ eventYear: 'desc' }, { createdAt: 'asc' }],
            omit: { payload: true, pricing: true, classifications: true },
            include: { bikeHire: { select: { status: true } }, registrationGroup: { select: { legacyGroupId: true, type: true, circuitId: true, teamName: true } } },
        });
        // groupId is the entry code riders know; type, circuit and team are the entry's;
        // totalAmount is the rider's share of the entry in whole KES.
        send(res, 'registrations', year, [
            'id', 'eventYear', 'groupId', 'registrationGroupId', 'riderProfileId', 'type', 'circuit', 'category', 'status', 'bib',
            'firstName', 'lastName', 'gender', 'dob', 'idNumber', 'email', 'phone', 'tshirtSize', 'teamName', 'isCaptain',
            'guardianName', 'emergencyContactName', 'emergencyPhone', 'isMilitary', ...(money ? ['totalAmount'] : []), 'bikeHire', ...(money ? ['mpesaCode'] : []), 'createdAt', 'cancelledAt',
            'service', 'rank', 'serviceNumber', 'unit',
        ], regs.map(r => [
            r.id, r.eventYear, r.registrationGroup ? entryCodeOf({ id: r.registrationGroupId!, legacyGroupId: r.registrationGroup.legacyGroupId }, r.id) : r.id,
            r.registrationGroupId, r.riderProfileId, r.registrationGroup?.type ?? '', r.registrationGroup?.circuitId ?? '', r.category, r.status, r.bibNumber,
            r.firstName, r.lastName, r.gender, r.dob, r.idNumber, r.email, r.phoneNumber, r.tshirtSize, r.registrationGroup?.teamName ?? '', r.isCaptain,
            r.guardianName, r.emergencyContactName, r.emergencyPhone, r.isMilitary, ...(money ? [r.amountKes ?? 0] : []), r.bikeHire?.status ?? '', ...(money ? [r.mpesaCode] : []), r.createdAt, r.cancelledAt,
            r.service, r.rank, r.serviceNumber, r.unit,
        ]));
    } catch (err) {
        next(err);
    }
});

adminExportsRouter.get('/raffle.csv', async (req, res, next) => {
    try {
        const year = yearParam(req.query.year);
        const tickets = await ticketsForExport(req.query);
        send(res, 'raffle', year, ['id', 'eventYear', 'ticketNumber', 'status', 'firstName', 'lastName', 'email', 'phone', 'referralCode', 'mpesaCode', 'createdAt'],
            tickets.map(t => [t.id, t.eventYear, t.ticketNumber, t.status, t.firstName, t.lastName, t.email, t.phoneNumber, t.referralCode, t.mpesaCode, t.createdAt]));
    } catch (err) {
        next(err);
    }
});

adminExportsRouter.get('/donations.csv', async (req, res, next) => {
    try {
        const year = yearParam(req.query.year);
        const donations = await donationsForExport(req.query);
        send(res, 'donations', year, ['id', 'eventYear', 'amount', 'status', 'name', 'email', 'phone', 'mpesaCode', 'createdAt'],
            donations.map(d => [d.id, d.eventYear, d.amount, d.status, d.name, d.email, d.phone, d.mpesaCode, d.createdAt]));
    } catch (err) {
        next(err);
    }
});

adminExportsRouter.get('/payments.csv', async (req, res, next) => {
    try {
        const payments = await paymentsForExport(req.query);
        send(res, 'payments', yearParam(req.query.year), ['id', 'mpesaCode', 'payer', 'team', 'phone', 'paidFor', 'bib', 'tickets', 'amount', 'status', 'reason', 'registrationId', 'createdAt'],
            payments.map(p => [p.id, p.mpesaReceiptNumber ?? p.mismatch?.receipt, p.payer?.name, p.teamName, p.phone, p.paidFor, p.bibNumber, p.ticketNumbers.join(' '), p.amountKes ?? p.amount, p.status, p.reason, p.registrationId, p.createdAt]));
    } catch (err) {
        next(err);
    }
});

adminExportsRouter.get('/feedback.csv', async (req, res, next) => {
    try {
        const entries = await feedbackForExport(req.query);
        send(res, 'feedback', yearParam(req.query.year), ['id', 'eventYear', 'role', 'rating', 'firstName', 'lastName', 'wentWell', 'toImprove', 'createdAt'],
            entries.map(e => [e.id, e.eventYear, e.role, e.rating, e.firstName, e.lastName, e.highlights, e.improvements, e.createdAt]));
    } catch (err) {
        next(err);
    }
});

adminExportsRouter.get('/notify.csv', async (req, res, next) => {
    try {
        const year = yearParam(req.query.year);
        const people = await prisma.notifyInterest.findMany({ where: { eventYear: year }, orderBy: { createdAt: 'desc' } });
        send(res, 'notify', year, ['email', 'firstName', 'eventYear', 'createdAt'], people.map(p => [p.email, p.firstName, p.eventYear, p.createdAt]));
    } catch (err) {
        next(err);
    }
});

adminExportsRouter.get('/enquiries.csv', async (req, res, next) => {
    try {
        const messages = await enquiriesForExport(req.query);
        send(res, 'enquiries', undefined, ['id', 'name', 'email', 'phone', 'subject', 'message', 'createdAt', 'doneAt', 'doneBy'],
            messages.map(m => [m.id, m.name, m.email, m.phone, m.subject, m.message, m.createdAt, m.doneAt, m.doneBy]));
    } catch (err) {
        next(err);
    }
});

adminExportsRouter.get('/waitlist.csv', async (req, res, next) => {
    try {
        const year = yearParam(req.query.year) ?? (await currentEvent()).year;
        const waiting = await listWaitlist(year);
        send(res, 'waitlist', year, ['position', 'firstName', 'lastName', 'phone', 'email', 'riders', 'circuit', 'type', 'teamName', 'joinedAt'],
            waiting.map(w => [w.position, w.contact?.firstName, w.contact?.lastName, w.contact?.phone, w.contact?.email, w.riders, w.circuitId, w.type, w.teamName, w.joinedAt]));
    } catch (err) {
        next(err);
    }
});
