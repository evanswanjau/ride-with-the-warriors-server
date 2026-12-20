import { Router } from 'express';
import { requireAdmin, requireRole } from '../../middleware/auth.js';
import { prisma } from '../../storage/prisma.js';
import { sendConfirmationEmail, verifyEmailConnection, sendEmail, sendBulkCustomEmail } from '../../services/emailService.js';
import { getTemplatePreview } from '../../services/emailTemplates.js';
import type { EmailType } from '../../services/emailLayout.js';
import { triggerReminderCheck } from '../../services/reminderScheduler.js';
import { smsService } from '../../services/smsService.js';
import { yearParam } from '../../services/events.js';

export const emailRouter = Router();

// Every route in this router is admin-only.
emailRouter.use(requireAdmin);

// Preview email templates (returns HTML)
emailRouter.get('/preview/:type', (req, res) => {
    const { type } = req.params;
    const validTypes = ['confirmation', 'payment_reminder_periodic', 'reminder_7d', 'reminder_1d', 'reminder_day', 'raffle_payment_reminder_periodic'];

    if (!validTypes.includes(type)) {
        return res.status(400).json({ error: `Invalid type. Valid types: ${validTypes.join(', ')}` });
    }

    const html = getTemplatePreview(type as EmailType);
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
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
        await triggerReminderCheck();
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

// Send test confirmation email to a specific registration
emailRouter.post('/send-confirmation/:registrationId', async (req, res) => {
    try {
        const { registrationId } = req.params;

        const registration = await prisma.registration.findUnique({
            where: { id: registrationId },
        });

        if (!registration) {
            return res.status(404).json({ ok: false, error: 'Registration not found' });
        }

        if (!registration.email) {
            return res.status(400).json({ ok: false, error: 'Registration has no email' });
        }

        const sent = await sendConfirmationEmail({
            id: registration.id,
            bibNumber: registration.bibNumber,
            firstName: registration.firstName,
            lastName: registration.lastName,
            email: registration.email,
            circuitId: registration.circuitId,
            totalAmount: registration.totalAmount,
            status: registration.status,
            category: registration.category || undefined,
        });

        res.json({ ok: sent, message: sent ? 'Email queued' : 'Failed to queue email' });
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
emailRouter.post('/resend/:registrationId', async (req, res) => {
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

        // Delete any existing log so sendEmail won't skip it
        await prisma.emailLog.deleteMany({
            where: { registrationId: registrationId, type: 'confirmation' },
        });

        const sent = await sendEmail(registrationId, 'confirmation', {
            id: registration.id,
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
            email: registration.email,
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

// ── Admin: Send Unified Bulk Communications ──
emailRouter.post('/bulk-send', requireRole('super_admin'), async (req, res) => {
    try {
        const { mode, targetEntity, targetStatus, message, subject, customPhones, customEmails, csvRecipients, testMode } = req.body;
        if (!message) return res.status(400).json({ ok: false, error: 'Message is required' });
        if ((mode === 'email' || mode === 'both') && !subject) return res.status(400).json({ ok: false, error: 'Subject is required for email' });

        type Recipient = {
            firstName?: string;
            lastName?: string;
            name: string;
            phone?: string;
            email?: string;
            bibNumber?: string;
            entityId: string;
        };

        const getFirstName = (r: Recipient) => r.firstName || r.name.split(' ')[0] || '';
        const getLastName = (r: Recipient) => r.lastName || r.name.split(' ').slice(1).join(' ') || '';

        const compileMessage = (r: Recipient) => message
            .replace(/{firstName}/g, getFirstName(r))
            .replace(/{lastName}/g, getLastName(r))
            .replace(/{bibNumber}/g, r.bibNumber || '');

        let finalRecipients: Recipient[] = [];

        if (targetEntity === 'csv') {
            const list = Array.isArray(csvRecipients) ? csvRecipients : [];
            if (list.length === 0) {
                return res.status(400).json({ ok: false, error: 'CSV recipients are required. Upload a CSV with firstName and email columns.' });
            }
            finalRecipients = list.map((r: { firstName?: string; lastName?: string; email?: string; phone?: string }, i: number) => {
                const firstName = (r.firstName || '').trim();
                const lastName = (r.lastName || '').trim();
                const email = (r.email || '').trim().toLowerCase();
                return {
                    firstName,
                    lastName,
                    name: [firstName, lastName].filter(Boolean).join(' ') || 'Friend',
                    email: email || undefined,
                    phone: (r.phone || '').trim() || undefined,
                    bibNumber: '',
                    entityId: `csv-${i}`,
                };
            });
        } else if (targetEntity === 'custom') {
            const phonesList = (customPhones || '').split(',').map((p: string) => p.trim()).filter(Boolean);
            const emailsList = (customEmails || '').split(',').map((e: string) => e.trim()).filter(Boolean);

            const maxLen = Math.max(phonesList.length, emailsList.length);
            for (let i = 0; i < maxLen; i++) {
                finalRecipients.push({
                    name: 'Custom User',
                    phone: phonesList[i] || undefined,
                    email: emailsList[i] || undefined,
                    bibNumber: '',
                    entityId: `custom-${i}`
                });
            }
        } else {
            const whereClause: { status?: 'PAID' | 'UNPAID'; eventYear?: number } = {};
            // body.year: only that event's riders, ticket buyers or donors (every year when absent).
            const year = yearParam(req.body?.year);
            if (year) whereClause.eventYear = year;
            if (targetStatus === 'paid') whereClause.status = 'PAID';
            else if (targetStatus === 'unpaid') whereClause.status = 'UNPAID';

            if (targetEntity === 'cyclist') {
                const regs = await prisma.registration.findMany({ where: whereClause, select: { id: true, bibNumber: true, firstName: true, lastName: true, phoneNumber: true, email: true } });
                finalRecipients = regs.map(r => ({
                    firstName: r.firstName,
                    lastName: r.lastName,
                    name: `${r.firstName} ${r.lastName}`.trim(),
                    phone: r.phoneNumber || undefined,
                    email: r.email || undefined,
                    bibNumber: r.bibNumber || '',
                    entityId: r.id
                }));
            } else if (targetEntity === 'raffle') {
                const raffles = await prisma.raffleTicket.findMany({ where: whereClause, select: { id: true, ticketNumber: true, firstName: true, lastName: true, phoneNumber: true, email: true } });
                finalRecipients = raffles.map(r => ({
                    firstName: r.firstName,
                    lastName: r.lastName,
                    name: `${r.firstName} ${r.lastName}`.trim(),
                    phone: r.phoneNumber || undefined,
                    email: r.email || undefined,
                    bibNumber: r.ticketNumber || '',
                    entityId: r.id
                }));
            } else if (targetEntity === 'donor') {
                // Donors have name, email, phone. 
                const donors = await prisma.donation.findMany({ where: whereClause, select: { id: true, name: true, email: true, phone: true } });
                finalRecipients = donors.map(d => ({
                    name: d.name || 'Donor',
                    phone: d.phone || undefined,
                    email: d.email || undefined,
                    bibNumber: '',
                    entityId: d.id
                }));
            }
        }

        const validRecipients = finalRecipients.filter(r => {
            if (mode === 'sms') return Boolean(r.phone);
            if (mode === 'email') return Boolean(r.email);
            if (mode === 'both') return Boolean(r.phone) || Boolean(r.email);
            return false;
        });

        if (testMode) {
            const sample = validRecipients.slice(0, 5).map(r => ({
                name: r.name,
                contact: mode === 'sms' ? r.phone : mode === 'email' ? r.email : `${r.phone || 'N/A'} / ${r.email || 'N/A'}`,
                compiledMessage: compileMessage(r),
            }));
            return res.json({ ok: true, recipientsCount: validRecipients.length, sampleRecipients: sample });
        }

        let smsSuccess = 0;
        let smsFail = 0;
        let emailSuccess = 0;
        let emailFail = 0;

        if (mode === 'sms' || mode === 'both') {
            for (const r of validRecipients.filter(r => Boolean(r.phone))) {
                const compiledMessage = compileMessage(r);
                const result = await smsService.sendSMS([r.phone!], compiledMessage);
                smsSuccess += result.successCount;
                smsFail += result.failedCount;
            }
        }

        if (mode === 'email' || mode === 'both') {
            const emailTargets = validRecipients.filter(r => Boolean(r.email)).map(r => ({
                email: r.email!,
                firstName: getFirstName(r),
                lastName: getLastName(r),
                bibNumber: r.bibNumber,
                message: compileMessage(r),
            }));
            // We need a way to pass the custom message to sendBulkCustomEmail
            const eResult = await sendBulkCustomEmail(emailTargets, subject);
            emailSuccess = eResult.successCount;
            emailFail = eResult.failedCount;
        }

        res.json({
            ok: true,
            message: 'Communication broadcast complete',
            recipientsCount: validRecipients.length,
            smsStats: { success: smsSuccess, failed: smsFail },
            emailStats: { success: emailSuccess, failed: emailFail }
        });
    } catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : 'Unknown error' });
    }
});

