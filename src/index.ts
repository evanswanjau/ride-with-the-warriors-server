// import 'dotenv/config'; // Moved to conditional or command line
import { initSentry, Sentry } from './instrument.js';
import express from 'express';
import cors from 'cors';
import { assertConfig, shouldListen } from './config.js';

import { circuitsRouter } from './routes/circuits.js';
import { registrationsRouter } from './routes/registrations.js';
import { adminRegistrationsRouter } from './routes/admin/registrations.js';
import { adminPaymentsRouter } from './routes/admin/payments.js';
import { adminRaffleRouter } from './routes/admin/raffle.js';
import { adminDonationsRouter } from './routes/admin/donations.js';
import { authRouter } from './routes/admin/auth.js';
import { adminAdminsRouter } from './routes/admin/admins.js';
import { adminCheckInRouter } from './routes/admin/checkin.js';
import { emailRouter } from './routes/admin/email.js';
import { adminDashboardRouter } from './routes/admin/dashboard.js';
import { raffleRouter } from './routes/raffle.js';
import { enquiryRouter } from './routes/enquiry.js';
import { donationsRouter } from './routes/donations.js';
import { dtbCallbacksRouter } from './routes/dtbCallbacks.js';
import { cronRouter } from './routes/cron.js';
import smsCallbacksRouter from './routes/smsCallbacks.js';
import shortenerRouter from './routes/shortLinks.js';
import { referralsRouter } from './routes/referrals.js';
import { adminReferralsRouter } from './routes/admin/referrals.js';
import { notifyRouter, adminNotifyRouter } from './routes/notify.js';
import { feedbackRouter } from './routes/feedback.js';
import { adminFeedbackRouter } from './routes/admin/feedback.js';
import { bikeHiresRouter } from './routes/admin/bike-hires.js';
import { adminEnquiriesRouter } from './routes/admin/enquiries.js';
import { adminBibsRouter } from './routes/admin/bibs.js';
import { adminNotificationsRouter } from './routes/admin/notifications.js';
import { authRouter as userAuthRouter } from './routes/auth.js';
import { meRouter } from './routes/me.js';
import { galleryRouter } from './routes/gallery.js';
import { eventsRouter } from './routes/events.js';
import { meRidersRouter } from './routes/meRiders.js';
import { entriesRouter } from './routes/entries.js';
import { invitesRouter } from './routes/invites.js';
import { payLinksRouter } from './routes/payLinks.js';
import { paymentReportsRouter } from './routes/paymentReports.js';
import { adminEventsRouter } from './routes/admin/events.js';
import { adminWaitlistRouter } from './routes/admin/waitlist.js';
import { adminAnnouncementsRouter } from './routes/admin/announcements.js';
import { keepLogPrivate } from './utils/logPrivacy.js';
import { unsubscribePageRouter, unsubscribeRouter } from './routes/unsubscribe.js';
import { adminExportsRouter } from './routes/admin/exports.js';
import { prisma } from './storage/prisma.js';
import { auditAdminChanges } from './middleware/adminAudit.js';
import { corsOptions, securityHeaders, errorHandler } from './middleware/security.js';


keepLogPrivate();

// Refuse to start with unsafe settings (see src/config.ts).
const config = assertConfig();
initSentry(config.env);

const app = express();

app.set('trust proxy', 1);

app.use(securityHeaders);
app.use(cors(corsOptions()));
app.use(express.json({ limit: '1mb' }));

app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true, database: 'connected' });
  } catch (err) {
    // The reason goes to the logs only; it can contain host names.
    console.error('[health] Database check failed:', err);
    res.status(503).json({ ok: false, database: 'disconnected' });
  }
});

app.use('/api/v1/circuits', circuitsRouter);
app.use('/api/v1/registrations', registrationsRouter);
app.use('/api/v1/raffle', raffleRouter);
app.use('/api/v1/enquiry', enquiryRouter);
app.use('/api/v1/donations', donationsRouter);
app.use('/api/dtb', dtbCallbacksRouter);
app.use('/api/cron', cronRouter);
app.use('/api/sms', smsCallbacksRouter);
app.use('/s', shortenerRouter);
app.use('/u', unsubscribePageRouter);
app.use('/api/v1/unsubscribe', unsubscribeRouter);
app.use('/api/v1/referrals', referralsRouter);
app.use('/api/v1/notify', notifyRouter);
app.use('/api/v1/feedback', feedbackRouter);

// Participant accounts (OTP login) and their own data
app.use('/api/v1/auth', userAuthRouter);
app.use('/api/v1/me/rider-profiles', meRidersRouter);
app.use('/api/v1/entries', entriesRouter);
app.use('/api/v1/invites', invitesRouter);
app.use('/api/v1/pay', payLinksRouter);
app.use('/api/v1/payment-reports', paymentReportsRouter);
app.use('/api/v1/me', meRouter);
app.use('/api/v1/gallery', galleryRouter);
app.use('/api/v1/events', eventsRouter);


// Admin Routes. Every successful change is written to AdminAuditLog.
app.use('/api/v1/admin', auditAdminChanges);
app.use('/api/v1/admin/auth', authRouter);
app.use('/api/v1/admin/admins', adminAdminsRouter);
app.use('/api/v1/admin/checkin', adminCheckInRouter);
app.use('/api/v1/admin/registrations', adminRegistrationsRouter);
app.use('/api/v1/admin/payments', adminPaymentsRouter);
app.use('/api/v1/admin/raffle', adminRaffleRouter);
app.use('/api/v1/admin/donations', adminDonationsRouter);
app.use('/api/v1/admin/email', emailRouter);
app.use('/api/v1/admin/dashboard', adminDashboardRouter);
app.use('/api/v1/admin/referrals', adminReferralsRouter);
app.use('/api/v1/admin/bike-hires', bikeHiresRouter);
app.use('/api/v1/admin/bibs', adminBibsRouter);
app.use('/api/v1/admin/notifications', adminNotificationsRouter);
app.use('/api/v1/admin/notify', adminNotifyRouter);
app.use('/api/v1/admin/feedback', adminFeedbackRouter);
app.use('/api/v1/admin/enquiries', adminEnquiriesRouter);
app.use('/api/v1/admin/events', adminEventsRouter);
app.use('/api/v1/admin/exports', adminExportsRouter);
app.use('/api/v1/admin/waitlist', adminWaitlistRouter);
app.use('/api/v1/admin/announcements', adminAnnouncementsRouter);

// Reports unhandled errors to Sentry (no-op when SENTRY_DSN is not set).
Sentry.setupExpressErrorHandler(app);

// No stack traces or internal messages in UAT/production (see src/middleware/security.ts).
app.use(errorHandler);

const port = Number(process.env.PORT ?? 4000);
// On Vercel the app is only exported; it never listens and never starts node-cron,
// whatever NODE_ENV is. Vercel Cron calls /api/cron/* instead (see vercel.json).
if (shouldListen()) {
  const server = app.listen(port, async () => {
    console.log(`[server] listening on http://localhost:${port} in ${process.env.NODE_ENV || 'development'} mode`);

    // Initialize email scheduler
    try {
      const { startJobs } = await import('./services/jobs.js');
      const { verifyEmailConnection } = await import('./services/emailService.js');

      // Verify email connection
      const emailOk = await verifyEmailConnection();
      if (!emailOk) {
        console.warn('[server] Email SMTP connection failed - check your .env settings');
      }

      // Start scheduler
      startJobs();
    } catch (error) {
      console.error('[server] Failed to initialize email services:', error);
    }
  });

  // A restart (PM2 sends SIGINT) lets requests that are being answered finish, so a payment
  // answer or a registration is not cut off half way. Keep PM2's kill_timeout above this.
  const SHUTDOWN_MS = 10_000;
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[server] ${signal}: finishing open requests`);
    const force = setTimeout(() => process.exit(1), SHUTDOWN_MS);
    force.unref();
    server.close(() => { prisma.$disconnect().finally(() => process.exit(0)); });
    server.closeIdleConnections();
  };
  // One request's forgotten error must not stop the server for everyone who is paying.
  process.on('unhandledRejection', (err) => {
    console.error('[server] Unhandled rejection:', err);
  });
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

export default app;

