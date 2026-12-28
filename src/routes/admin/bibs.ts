import { Router } from 'express';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { prisma } from '../../storage/prisma.js';
import { requireAdmin, AuthenticatedRequest } from '../../middleware/auth.js';
import { assignMissingBibs } from '../../services/numbering.js';
import { zodToApiError } from '../../validation/zodError.js';
import { getPricingCategories } from '../../services/pricing.js';
import { generateBibPdf, BibEntry } from '../../services/bibPdfService.js';
import { registrationOrder, registrationWhere, type ListQuery } from '../../services/registrations/adminList.js';
import { bibSiteUrl } from '../../utils/siteUrl.js';

export const adminBibsRouter = Router();

// ── In-memory job store ───────────────────────────────────────────────────────
interface BibJob {
    status: 'generating' | 'done' | 'error';
    processed: number;
    total: number;
    buffer?: Buffer;
    filename?: string;
    error?: string;
    createdAt: number;
}
const jobs = new Map<string, BibJob>();

// Purge jobs older than 15 minutes
setInterval(() => {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [id, job] of jobs) {
        if (job.createdAt < cutoff) jobs.delete(id);
    }
}, 60_000);

// ── Filters → bibs ────────────────────────────────────────────────────────────
/** The bibs of the riders the Bibs page lists: the same filters and order (services/registrations/adminList.ts). */
async function buildBibs(query: ListQuery): Promise<{ bibs: BibEntry[]; filename: string } | { error: string; code: string }> {
    const riders = await prisma.registration.findMany({
        where: registrationWhere({ ...query, bib: 'true' }),
        orderBy: registrationOrder({ ...query, sort: query.sort ?? 'category' }),
        select: { bibNumber: true, firstName: true, lastName: true, category: true, eventYear: true, registrationGroup: { select: { circuitId: true, type: true, teamName: true } } },
    });
    if (!riders.length) return { error: 'No bibs match the current filters.', code: 'NOT_FOUND' };

    // A category's colour is its year's.
    const years = [...new Set(riders.map(r => r.eventYear))];
    const categories = new Map(await Promise.all(years.map(async y => [y, await getPricingCategories(y)] as const)));

    const bibs: BibEntry[] = riders.map((reg) => ({
        id:        reg.bibNumber as string,
        firstName: reg.firstName || '',
        lastName:  reg.lastName  || '',
        category:  reg.category  || '',
        hexColor:  categories.get(reg.eventYear)?.find(
            (c) => c.categoryName === reg.category && c.circuitId === reg.registrationGroup?.circuitId
        )?.hexColor || '#000000',
        circuitId: reg.registrationGroup?.circuitId || '',
        teamName:  reg.registrationGroup?.teamName || null,
        type:      reg.registrationGroup?.type || 'individual',
        eventYear: reg.eventYear,
    }));

    return { bibs, filename: `RWTW_Bibs_${new Date().toISOString().split('T')[0]}.pdf` };
}

// ── POST /generate/start — kick off async generation, return jobId ────────────
adminBibsRouter.post('/generate/start', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
        const result = await buildBibs(req.query);
        if ('error' in result) {
            return res.status(404).json({ error: { code: result.code, message: result.error } });
        }
        const { bibs, filename } = result;

        const jobId = randomUUID();
        jobs.set(jobId, { status: 'generating', processed: 0, total: bibs.length, filename, createdAt: Date.now() });

        const siteUrl = bibSiteUrl();

        // Run generation asynchronously — do not await
        generateBibPdf(bibs, siteUrl, (processed, total) => {
            const job = jobs.get(jobId);
            if (job) { job.processed = processed; job.total = total; }
        }).then(buffer => {
            const job = jobs.get(jobId);
            if (job) { job.status = 'done'; job.buffer = buffer; }
        }).catch(err => {
            console.error('[Bib PDF] Generation error:', err);
            const job = jobs.get(jobId);
            if (job) { job.status = 'error'; job.error = err.message || 'Generation failed'; }
        });

        res.json({ jobId, total: bibs.length });

    } catch (err) {
        console.error('[Bib PDF] Start error:', err);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to start PDF generation' } });
    }
});

// ── GET /generate/progress/:jobId — SSE stream of progress events ─────────────
adminBibsRouter.get('/generate/progress/:jobId', requireAdmin, (req: AuthenticatedRequest, res) => {
    const { jobId } = req.params;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`);

    const tick = () => {
        const job = jobs.get(jobId);
        if (!job) {
            send({ type: 'error', message: 'Job not found' });
            res.end();
            return;
        }

        const pct = job.total > 0 ? Math.round((job.processed / job.total) * 100) : 0;
        send({ type: 'progress', processed: job.processed, total: job.total, pct });

        if (job.status === 'done') {
            send({ type: 'done' });
            res.end();
        } else if (job.status === 'error') {
            send({ type: 'error', message: job.error || 'Generation failed' });
            res.end();
        }
    };

    // Send an immediate tick then poll every 400 ms
    tick();
    const interval = setInterval(tick, 400);
    req.on('close', () => clearInterval(interval));
});

// ── GET /generate/download/:jobId — serve completed PDF ──────────────────────
adminBibsRouter.get('/generate/download/:jobId', requireAdmin, (req: AuthenticatedRequest, res) => {
    const { jobId } = req.params;
    const job = jobs.get(jobId);

    if (!job || job.status !== 'done' || !job.buffer) {
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Job not found or not yet complete' } });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${job.filename}"`);
    res.setHeader('Content-Length', job.buffer.length);
    res.send(job.buffer);

    // Free memory after download
    jobs.delete(jobId);
});

// Riders with a place and no bib get theirs (the list shows them with ?bib=missing).
adminBibsRouter.post('/assign-missing', requireAdmin, async (req: AuthenticatedRequest, res, next) => {
    try {
        const body = z.object({ year: z.number().int().min(2020).max(2100) }).strict().safeParse(req.body ?? {});
        if (!body.success) return res.status(400).json(zodToApiError(body.error));
        res.json(await assignMissingBibs(body.data.year));
    } catch (err) {
        next(err);
    }
});
