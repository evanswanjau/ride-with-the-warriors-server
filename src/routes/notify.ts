import { Router } from 'express';
import { publicFormIpLimiter, publicFormLimiter } from '../middleware/rateLimit.js';
import { z } from 'zod';
import { prisma } from '../storage/prisma.js';
import { requireAdmin } from '../middleware/auth.js';
import { yearParam } from '../services/events.js';
import { notifyEventYear } from '../services/eventYears.js';

export const notifyRouter = Router();

const subscribeSchema = z.object({
    email: z.string().email('Invalid email address'),
    firstName: z.string().min(1).max(100).optional(),
});

// POST /api/v1/notify — store an interest email
notifyRouter.post('/', publicFormIpLimiter, publicFormLimiter, async (req, res, next) => {
    try {
        const { email: typed, firstName } = subscribeSchema.parse(req.body);
        const email = typed.toLowerCase();
        const eventYear = await notifyEventYear();

        await prisma.notifyInterest.upsert({
            where: { email },
            // Asked again: it is the coming event they want to hear about now.
            update: { firstName: firstName ?? undefined, eventYear },
            create: { email, firstName: firstName ?? null, eventYear },
        });

        res.json({ success: true });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res.status(400).json({
                error: 'Validation failed',
                details: error.errors.map(e => ({ path: e.path.join('.'), message: e.message })),
            });
        }
        next(error);
    }
});

// GET /api/v1/admin/notify — everyone who asked to be told when registration opens; ?year for one event (admin only)
export const adminNotifyRouter = Router();

adminNotifyRouter.get('/', requireAdmin, async (req, res, next) => {
    try {
        const entries = await prisma.notifyInterest.findMany({
            where: { eventYear: yearParam(req.query.year) },
            orderBy: { createdAt: 'desc' },
            select: { id: true, email: true, firstName: true, eventYear: true, createdAt: true },
        });
        res.json({ total: entries.length, entries });
    } catch (error) {
        next(error);
    }
});
