/**
 * GET /api/v1/admin/feedback?year=2027: event feedback, newest first, with the average and how many
 * gave each rating. Takes role, rating, search, dateFrom, dateTo (services/adminFeedback.ts), page
 * and limit. Every year when ?year is missing. (The public form is in routes/feedback.ts.)
 */
import { Router } from 'express';
import { requireAdmin } from '../../middleware/auth.js';
import { feedbackList } from '../../services/adminFeedback.js';
import { pageOf } from '../../services/adminFilters.js';

export const adminFeedbackRouter = Router();

adminFeedbackRouter.get('/', requireAdmin, async (req, res, next) => {
    try {
        const { skip, limit, answer } = pageOf(req.query, 25);
        const { count, ...list } = await feedbackList(req.query, skip, limit);
        res.json({ ...list, pagination: answer(count) });
    } catch (error) {
        next(error);
    }
});
