/**
 * POST /api/v1/registrations/pay/stk-push { registrationId | entryId, phoneNumber }: the M-Pesa
 * prompt for an entry the account owns. registrationId is any rider row of the entry; entryId is
 * the entry itself (a saved draft's id). The rules are in services/registrations/entryPayment.ts.
 * A team paying rider by rider (services/registrations/splitPayment.ts): registrationId pays
 * that rider's share; entryId is refused with SPLIT_PAYMENT.
 */
import { Router } from 'express';
import { prisma } from '../storage/prisma.js';
import { requireUser, UserRequest } from '../middleware/userAuth.js';
import { getRider } from '../services/registrations/entries.js';
import { SPLIT_PAYMENT, startEntryPayment } from '../services/registrations/entryPayment.js';
import { isSplit, payShareForRider } from '../services/registrations/splitPayment.js';

export const registrationPaymentsRouter = Router();

/** The entry and the rider row to record the payment on; null when the account does not own it. */
async function ownedEntry(accountId: string, body: { registrationId?: unknown; entryId?: unknown }) {
  if (body.entryId) {
    const entry = await prisma.registrationGroup.findUnique({ where: { id: String(body.entryId) } });
    if (!entry || entry.accountId !== accountId) return null;
    const first = await prisma.registration.findFirst({
      where: { registrationGroupId: entry.id },
      orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      select: { id: true },
    });
    // A draft without riders is refused by its check (NO_RIDERS) before a rider id is needed.
    return { entry, riderId: first?.id ?? '' };
  }
  const rider = await getRider(String(body.registrationId));
  const entry = rider?.registrationGroup;
  // A team rider with an account of their own may pay their own share.
  const ownShare = !!entry?.splitStartedAt && rider?.participantAccountId === accountId;
  return rider && entry && (entry.accountId === accountId || ownShare) ? { entry, riderId: rider.id } : null;
}

registrationPaymentsRouter.post('/pay/stk-push', requireUser, async (req: UserRequest, res) => {
  const { registrationId, entryId, phoneNumber } = req.body ?? {};
  if ((!registrationId && !entryId) || !phoneNumber) {
    return res.status(400).json({ error: { code: 'VALIDATION', message: 'Missing required payment details' } });
  }
  try {
    const owned = await ownedEntry(req.account!.id, { registrationId, entryId });
    if (!owned) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Registration not found' } });
    const reply = !isSplit(owned.entry) ? await startEntryPayment(owned.entry, owned.riderId, String(phoneNumber))
      : registrationId ? await payShareForRider(owned.entry, owned.riderId, String(phoneNumber))
        : SPLIT_PAYMENT;
    return res.status(reply.status).json(reply.body);
  } catch (err) {
    // Express 4 does not answer a request whose async handler throws: answer it here.
    console.error('[STK Push] Could not start the payment:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'The payment could not be started. Try again.' } });
  }
});
