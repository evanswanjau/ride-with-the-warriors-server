import { Router } from 'express';
import type { Prisma } from '../../generated/client/index.js';
import { requireAdmin, requireRole } from '../../middleware/auth.js';
import { prisma } from '../../storage/prisma.js';
import { pageOf } from '../../services/adminFilters.js';
import { referralList, referralsForExport } from '../../services/adminReferrals.js';
import { toCsv } from '../../utils/csv.js';

export const adminReferralsRouter = Router();

// Every route in this router is admin-only.
adminReferralsRouter.use(requireAdmin);

// ─── GET / — Referral codes with their clicks and tickets ─────────────────────
// status=active|inactive, search, sort, dir and year (services/adminReferrals.ts), page and limit.
adminReferralsRouter.get('/', async (req, res) => {
  try {
    const { skip, limit, answer } = pageOf(req.query, 25);
    const { count, ...list } = await referralList(req.query, skip, limit);
    return res.json({ ...list, pagination: answer(count) });
  } catch (err) {
    console.error('[Admin Referral] List error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch referrals' } });
  }
});

// ─── GET /tickets/:code — Get raffle tickets for a specific referral code ────
adminReferralsRouter.get('/tickets/:code', async (req, res) => {
  try {
    const code = req.params.code.toUpperCase().trim();
    const tickets = await prisma.raffleTicket.findMany({
      where: { referralCode: code },
      orderBy: { createdAt: 'desc' },
      select: { id: true, ticketNumber: true, status: true, firstName: true, lastName: true, createdAt: true },
    });
    return res.json({ tickets, code });
  } catch (err) {
    console.error('[Admin Referral] Tickets error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch tickets' } });
  }
});

// ─── POST / — Create a new referral code ─────────────────────────────────────
adminReferralsRouter.post('/', async (req, res) => {
  try {
    const { code, influencerName, influencerEmail, influencerPhone } = req.body;
    if (!String(code ?? '').trim() || !String(influencerName ?? '').trim()) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'code and influencerName are required' } });
    }

    const upper = code.toUpperCase().trim().replace(/\s+/g, '');

    // Check uniqueness
    const existing = await prisma.referral.findUnique({ where: { code: upper } });
    if (existing) {
      return res.status(409).json({ error: { code: 'DUPLICATE', message: 'Referral code already exists' } });
    }

    const referral = await prisma.referral.create({
      data: {
        code: upper,
        influencerName: influencerName.trim(),
        influencerEmail: influencerEmail?.trim() || null,
        influencerPhone: influencerPhone?.trim() || null,
      },
    });

    console.log(`[Admin Referral] Created: ${upper} for ${influencerName}`);
    return res.status(201).json({ referral });
  } catch (err) {
    console.error('[Admin Referral] Create error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to create referral' } });
  }
});

// ─── PATCH /:id — Update a referral ──────────────────────────────────────────
adminReferralsRouter.patch('/:id', async (req, res) => {
  try {
    const { influencerName, influencerEmail, influencerPhone, isActive } = req.body;
    const data: Prisma.ReferralUpdateInput = {};
    if (influencerName !== undefined) data.influencerName = influencerName.trim();
    if (influencerEmail !== undefined) data.influencerEmail = influencerEmail?.trim() || null;
    if (influencerPhone !== undefined) data.influencerPhone = influencerPhone?.trim() || null;
    if (isActive !== undefined) data.isActive = isActive;

    const referral = await prisma.referral.update({
      where: { id: req.params.id },
      data,
    });

    return res.json({ referral });
  } catch (err) {
    if ((err as { code?: string }).code === 'P2025') return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Referral not found' } });
    console.error('[Admin Referral] Update error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to update referral' } });
  }
});

// ─── DELETE /:id — Deactivate a referral ─────────────────────────────────────
adminReferralsRouter.delete('/:id', async (req, res) => {
  try {
    await prisma.referral.update({
      where: { id: req.params.id },
      data: { isActive: false },
    });
    return res.json({ ok: true });
  } catch (err) {
    if ((err as { code?: string }).code === 'P2025') return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Referral not found' } });
    console.error('[Admin Referral] Delete error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to deactivate referral' } });
  }
});

// ─── GET /export — CSV of the list, then the tickets bought with its codes ────
adminReferralsRouter.get('/export', requireRole('admin'), async (req, res) => {
  try {
    const { referrals, tickets } = await referralsForExport(req.query);
    const csv = [
      toCsv(['Referral Code', 'Name', 'Email', 'Phone', 'Clicks', 'Total Tickets', 'Paid Tickets', 'Active', 'Created At'],
        referrals.map((r) => [r.code, r.influencerName, r.influencerEmail, r.influencerPhone, r.clicks, r.totalTickets, r.paidTickets, r.isActive, r.createdAt])),
      toCsv(['Ticket ID', 'Referral Code', 'Name', 'Email', 'Phone', 'Status', 'Created At'],
        tickets.map((t) => [t.id, t.referralCode, `${t.firstName} ${t.lastName}`, t.email, t.phoneNumber, t.status, t.createdAt])),
    ].join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=referrals_${new Date().toISOString().split('T')[0]}.csv`);
    return res.send('\uFEFF' + csv); // BOM so Excel reads UTF-8
  } catch (err) {
    console.error('[Admin Referral] Export error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Export failed' } });
  }
});
