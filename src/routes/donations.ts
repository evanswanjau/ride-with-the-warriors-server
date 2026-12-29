import { Router } from 'express';
import { prisma } from '../storage/prisma.js';
import { optionalUser, UserRequest } from '../middleware/userAuth.js';
import { promptReply, sendItemPrompt } from '../services/prompt.js';
import { ownerToken, checkOwnerToken } from '../utils/ownerToken.js';
import { MAX_EMAIL_LENGTH } from '../utils/identity.js';
import { currentEvent } from '../services/events.js';
import { reportFor } from '../services/paymentReports/open.js';
import { donationIpLimiter, donationLimiter, promptIpLimiter, promptLimiter } from '../middleware/rateLimit.js';

const MIN_DONATION = 10;
const MAX_DONATION = 1_000_000;
/** The most letters of each contact detail: far more than a donor types, so only junk is refused. */
const MAX_LENGTH = { name: 300, email: MAX_EMAIL_LENGTH, phone: 100 };


export const donationsRouter = Router();

/**
 * Paying for a donation or reading its status needs the donationToken returned
 * at creation, or the logged-in account that made it. Anything else gets 404,
 * so ids cannot be probed.
 */
function mayUseDonation(req: UserRequest, donation: { id: string; accountId: string | null }) {
    const token = req.body?.donationToken ?? req.query.token ?? req.headers['x-donation-token'];
    if (checkOwnerToken('donation', donation.id, token)) return true;
    return !!req.account && donation.accountId === req.account.id;
}

// Create a PENDING donation record
// Logging in is optional for donations; when logged in, the donation is
// linked to the account and missing contact details come from it.
donationsRouter.post('/', donationIpLimiter, donationLimiter, optionalUser, async (req: UserRequest, res) => {
    try {
        const account = req.account;
        const {
            amount,
            name = account ? `${account.firstName} ${account.lastName}`.trim() : undefined,
            email = account?.email ?? undefined,
            phone = account?.phone ?? undefined,
        } = req.body;

        const value = Number(amount);
        if (!Number.isFinite(value) || value < MIN_DONATION || value > MAX_DONATION) {
            return res.status(400).json({ error: { code: 'VALIDATION', message: `Amount must be between KES ${MIN_DONATION} and KES ${MAX_DONATION.toLocaleString()}.` } });
        }

        if (!name || !email) {
            return res.status(400).json({ error: { code: 'VALIDATION', message: 'Full Name and Email are required' } });
        }
        const tooLong = Object.entries({ name, email, phone }).find(([field, value]) => String(value ?? '').length > MAX_LENGTH[field as keyof typeof MAX_LENGTH]);
        if (tooLong) {
            return res.status(400).json({ error: { code: 'VALIDATION', message: `The ${tooLong[0]} is too long.` } });
        }

        const donation = await prisma.donation.create({
            data: {
                amount: Math.round(value),
                name: name || null,
                email: email || null,
                phone: phone || null,
                status: 'PENDING',
                accountId: account?.id ?? null,
                // Donations count towards the current event.
                eventYear: (await currentEvent()).year,
            },
        });

        console.log(`[Donation] Created PENDING donation record: ${donation.id} for KES ${amount}`);
        return res.status(201).json({ donationId: donation.id, donationToken: ownerToken('donation', donation.id), amount: donation.amount });
    } catch (err) {
        console.error('[Donation] Create error:', err);
        return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to create donation record' } });
    }
});

// Initiate STK Push
donationsRouter.post('/pay/stk-push', promptIpLimiter, promptLimiter, optionalUser, async (req: UserRequest, res) => {
    const { donationId, phoneNumber } = req.body;

    if (!donationId || !phoneNumber) {
        return res.status(400).json({ error: { code: 'VALIDATION', message: 'donationId and phoneNumber are required' } });
    }

    try {
        const donation = await prisma.donation.findUnique({ where: { id: donationId } });
        if (!donation || !mayUseDonation(req, donation)) {
            return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Donation record not found' } });
        }
        if (donation.status === 'PAID') {
            return res.status(400).json({ error: { code: 'ALREADY_PAID', message: 'This donation is already paid. Thank you!' } });
        }

        const reply = promptReply(await sendItemPrompt({ purpose: 'DONATION', donationId: donation.id }, donation.amount, String(phoneNumber)));
        return res.status(reply.status).json(reply.body);
    } catch (err) {
        console.error('[Donation STK Push] Error:', err);
        return res.status(500).json({ error: { code: 'INTERNAL', message: 'Payment initiation failed. Please try again.' } });
    }
});


// Fetch donation status (for polling)

donationsRouter.get('/:id', optionalUser, async (req: UserRequest, res) => {
    try {
        const donation = await prisma.donation.findUnique({ where: { id: req.params.id } });
        if (!donation || !mayUseDonation(req, donation)) {
            return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Donation not found' } });
        }
        // Status only, no contact details.
        const { id, status, amount, failureReason } = donation;
        const paymentReport = status === 'PAID' ? null : await reportFor({ purpose: 'DONATION', donationId: id });
        return res.json({ donation: { id, status, amount, failureReason, paymentReport } });
    } catch (err) {
        console.error('[Donation] Fetch error:', err);
        return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch donation status' } });
    }
});
