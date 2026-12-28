import { randomUUID } from 'crypto';
import { Router } from 'express';
import { requireAdmin, requireRole, type AuthenticatedRequest } from '../../middleware/auth.js';
import { can } from '../../services/adminAreas.js';
import { maskEmail, maskPhone } from '../../utils/masking.js';
import { prisma } from '../../storage/prisma.js';
import { verifyEmailConnection, sendEmail } from '../../services/emailService.js';
import { getTemplatePreview } from '../../services/emailTemplates.js';
import { mailEvent, type EmailType } from '../../services/emailLayout.js';
import { runReminders } from '../../services/reminderScheduler.js';
import { PAID_STATUSES } from '../../services/registrations/entries.js';
import { smsService } from '../../services/smsService.js';
import { GROUPS, MODES, planMessage, sendPlan, type BulkRequest, type Group, type Mode } from '../../services/bulkMessages.js';

export const emailRouter = Router();

// Every route in this router is admin-only.
emailRouter.use(requireAdmin);

// Preview email templates (returns HTML)
emailRouter.get('/preview/:type', async (req, res, next) => {
    const { type } = req.params;
    const validTypes = ['confirmation', 'payment_reminder_periodic', 'reminder_7d', 'reminder_1d', 'reminder_day', 'raffle_payment_reminder_periodic'];

    if (!validTypes.includes(type)) {
        return res.status(400).json({ error: `Invalid type. Valid types: ${validTypes.join(', ')}` });
    }

    try {
        const html = getTemplatePreview(type as EmailType, await mailEvent());
        res.setHeader('Content-Type', 'text/html');
        res.send(html);
    } catch (error) {
        next(error);
    }
});

// Test email connection
emailRouter.get('/test-connection', async (_req, res) => {
    try {
        const connected = await verifyEmailConnection();
        res.json({
            ok: connected,
            message: connected ? 'SMTP connection successful' : 'SMTP connection failed'
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

// Manually trigger reminder check
emailRouter.post('/trigger-reminders', requireRole('super_admin'), async (_req, res) => {
    try {
        await runReminders();
        res.json({ ok: true, message: 'Reminder check triggered' });
    } catch (error) {
        res.status(500).json({
            ok: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

// Get SMS balance from Africa's Talking
emailRouter.get('/sms-balance', async (_req, res) => {
    try {
        const balanceData = await smsService.checkBalance();
        if (!balanceData) {
            return res.status(500).json({ ok: false, error: 'Could not fetch balance' });
        }
        res.json({
            ok: true,
            ...balanceData
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

// Get email logs
emailRouter.get('/logs', async (req, res) => {
    try {
        const logs = await prisma.emailLog.findMany({
            orderBy: { sentAt: 'desc' },
            take: 100,
        });
        res.json({ logs });
    } catch (error) {
        res.status(500).json({
            ok: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

// Get email logs for a specific registration
emailRouter.get('/logs/:registrationId', async (req, res) => {
    try {
        const logs = await prisma.emailLog.findMany({
            where: { registrationId: req.params.registrationId },
            orderBy: { sentAt: 'desc' },
        });
        res.json({ logs });
    } catch (error) {
        res.status(500).json({
            ok: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

// ── Force-resend confirmation to a single registration (bypasses dedup guard) ──
emailRouter.post('/resend/:registrationId', async (req: AuthenticatedRequest, res) => {
    try {
        const { registrationId } = req.params;

        const registration = await prisma.registration.findUnique({
            where: { id: registrationId },
        });

        if (!registration) {
            return res.status(404).json({ ok: false, error: 'Registration not found' });
        }

        if (!registration.email) {
            return res.status(400).json({ ok: false, error: 'Registration has no email address' });
        }

        if (!PAID_STATUSES.includes(registration.status)) {
            return res.status(409).json({ ok: false, error: 'This rider has not paid, so there is nothing to confirm yet' });
        }

        // Delete any existing log so sendEmail won't skip it
        await prisma.emailLog.deleteMany({
            where: { registrationId: registrationId, type: 'confirmation' },
        });

        const sent = await sendEmail(registrationId, 'confirmation', {
            id: registration.id,
            eventYear: registration.eventYear,
            bibNumber: registration.bibNumber,
            firstName: registration.firstName,
            lastName: registration.lastName,
            email: registration.email,
            circuitId: registration.circuitId,
            totalAmount: registration.totalAmount,
            status: registration.status,
            category: registration.category || undefined,
            gender: registration.gender,
            dob: registration.dob,
            idNumber: registration.idNumber,
            tshirtSize: registration.tshirtSize,
            emergencyContactName: registration.emergencyContactName,
            emergencyPhone: registration.emergencyPhone,
            teamName: registration.teamName || undefined,
        }, { force: true });

        res.json({
            ok: sent,
            registrationId,
            email: can(req.admin, 'registrations') ? registration.email : maskEmail(registration.email ?? ''),
            name: `${registration.firstName} ${registration.lastName}`,
            message: sent ? 'Confirmation email sent successfully' : 'Failed to send email'
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

// ── Communications page: who gets it, the preview, and the real send (services/bulkMessages.ts) ──

/** The request in one shape, or what is wrong with it. */
function bulkRequest({ body = {}, admin }: AuthenticatedRequest): BulkRequest | string {
    const { mode, targetEntity, message, subject, filters } = body as Record<string, unknown>;
    if (!MODES.includes(mode as Mode)) return 'Choose SMS, email or both';
    if (!GROUPS.includes(targetEntity as Group)) return 'Choose who gets the message';
    return {
        ...body,
        mode: mode as Mode,
        targetEntity: targetEntity as Group,
        filters: filters && typeof filters === 'object' ? { ...(filters as BulkRequest['filters']), withoutId: !can(admin, 'registrations') } : undefined,
        message: typeof message === 'string' ? message.trim() : '',
        subject: typeof subject === 'string' ? subject.trim() : '',
    };
}

// How many people the choice reaches. Takes the same body as bulk-send; the message may be only its {names}.
emailRouter.post('/recipients', async (req: AuthenticatedRequest, res, next) => {
    try {
        const request = bulkRequest(req);
        if (typeof request === 'string') return res.status(400).json({ ok: false, error: request });
        res.json({ ok: true, ...(await planMessage(request)).numbers });
    } catch (error) {
        next(error);
    }
});

/**
 * A preview unless testMode is false. The preview answers with `check` (a fingerprint of every
 * message) and `sendId`; the real send must bring both back, and is refused when the people or
 * the texts are no longer the ones that were previewed.
 */
emailRouter.post('/bulk-send', async (req: AuthenticatedRequest, res, next) => {
    try {
        const request = bulkRequest(req);
        if (typeof request === 'string') return res.status(400).json({ ok: false, error: request });
        if (!request.message) return res.status(400).json({ ok: false, error: 'Write a message' });
        if (request.mode !== 'sms' && !request.subject) return res.status(400).json({ ok: false, error: 'Write a subject for the email' });

        const plan = await planMessage(request);
        if (req.body.testMode !== false) {
            // Riders' contacts are only for someone who may open the riders.
            const hide = !can(req.admin, 'registrations') && ['cyclist', 'opening'].includes(request.targetEntity);
            return res.json({
                ok: true,
                ...plan.numbers,
                check: plan.check,
                sendId: randomUUID(),
                sampleRecipients: plan.receivers.slice(0, 5).map(r => ({
                    id: r.person.id, name: r.person.name, phone: hide && r.phone ? maskPhone(r.phone) : r.phone, email: hide && r.email ? maskEmail(r.email) : r.email,
                    subject: r.email ? r.subject : null, compiledMessage: r.text,
                })),
            });
        }

        const { check, sendId } = req.body;
        if (typeof check !== 'string' || typeof sendId !== 'string' || !/^[\w-]{16,64}$/.test(sendId)) {
            return res.status(400).json({ ok: false, error: 'Preview the message before sending it' });
        }
        if (check !== plan.check) {
            return res.status(409).json({ ok: false, error: 'The list of people changed since the preview, so nothing was sent. Preview it again.' });
        }
        if (plan.receivers.length === 0) return res.status(400).json({ ok: false, error: 'Nobody would get this message' });

        const stats = await sendPlan(plan, sendId);
        res.json({ ok: true, ...plan.numbers, ...stats });
    } catch (error) {
        next(error);
    }
});
