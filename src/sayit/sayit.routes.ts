import express from 'express';
import rateLimit from 'express-rate-limit';
import validate from 'DTO_Validations/zod_validate';
import { asyncHandler } from '@utils/asyncHandler';
import { sanitizedUser } from 'Middleware/sanitized';
import { restrict } from 'Middleware/auth';
import * as c from './sayit.controller';
import * as v from './sayit.validation';
import { clientIp } from '@utils/clientIp';

const limit = (windowMs: number, max: number, message = 'Too many messages. Please wait a little and try again.') =>
    rateLimit({
        windowMs,
        limit: max,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        keyGenerator: clientIp,
        message: { status: false, message },
    });

const MIN = 60_000;
/** Each anonymous sender: about 5 messages a minute and 30 a day. */
const sendPerMinute = limit(MIN, 5);
const sendPerDay = limit(24 * 60 * MIN, 30, "You've sent a lot of messages today. Try again tomorrow.");

/** CareConnect – Say It. Mounted at /sayit. */
export const sayItRoutes = express.Router();
const r = sayItRoutes;

r.post('/auth/google', limit(15 * MIN, 30, 'Too many requests. Please wait a few minutes and try again.'), validate(v.signInSchema), asyncHandler(c.signIn));

r.get('/me', sanitizedUser, asyncHandler(c.getMe));
r.patch('/me', sanitizedUser, validate(v.updateMeSchema), asyncHandler(c.updateMe));
r.delete('/me', limit(15 * MIN, 5), sanitizedUser, validate(v.deleteMeSchema), asyncHandler(c.deleteMe));
r.post('/me/shared', limit(MIN, 20), sanitizedUser, validate(v.sharedSchema), asyncHandler(c.shared));

r.get('/inbox', sanitizedUser, validate(v.inboxSchema), asyncHandler(c.inbox));
r.get('/inbox/:id', sanitizedUser, validate(v.threadSchema), asyncHandler(c.thread));
r.post('/inbox/:id/reply', limit(MIN, 20), sanitizedUser, validate(v.ownerReplySchema), asyncHandler(c.reply));
r.post('/inbox/:id/pin', sanitizedUser, validate(v.pinSchema), asyncHandler(c.pin));
r.delete('/inbox/:id', sanitizedUser, validate(v.threadSchema), asyncHandler(c.remove));
r.post('/inbox/:id/block', sanitizedUser, validate(v.threadSchema), asyncHandler(c.block));
r.post('/inbox/:id/report', sanitizedUser, validate(v.reportSchema), asyncHandler(c.report));

// Anonymous senders: no account, just the link (and their secret conversation key).
r.get('/u/:handle', validate(v.handleSchema), asyncHandler(c.publicProfile));
r.post('/u/:handle/messages', sendPerMinute, sendPerDay, validate(v.sendSchema), asyncHandler(c.send));
r.get('/t/:key', limit(MIN, 60), validate(v.keySchema), asyncHandler(c.senderThread));
r.post('/t/:key/replies', sendPerMinute, sendPerDay, validate(v.senderReplySchema), asyncHandler(c.senderReply));

// Push notifications (Web Push). The public key is at GET /push/public-key.
const pushLimit = limit(MIN, 10, 'Too many requests. Please wait a little and try again.');
r.post('/push', pushLimit, sanitizedUser, validate(v.ownerPushSchema), asyncHandler(c.ownerPushOn));
r.post('/push/off', pushLimit, sanitizedUser, validate(v.ownerPushOffSchema), asyncHandler(c.ownerPushOff));
r.post('/t/:key/push', pushLimit, validate(v.senderPushSchema), asyncHandler(c.senderPushOn));
r.post('/t/:key/push/off', pushLimit, validate(v.senderPushOffSchema), asyncHandler(c.senderPushOff));

// Say It Plus and chat unlocks (Flutterwave).
const payLimit = limit(15 * MIN, 20, 'Too many payment attempts. Please wait a few minutes.');
r.get('/plus/prices', asyncHandler(c.prices));
r.post('/plus/checkout', payLimit, sanitizedUser, validate(v.plusCheckoutSchema), asyncHandler(c.plusCheckout));
r.post('/t/:key/unlock', payLimit, validate(v.unlockCheckoutSchema), asyncHandler(c.unlockCheckout));
r.get('/pay/verify', limit(MIN, 30), validate(v.verifyPaymentSchema), asyncHandler(c.verifyPayment));
r.post('/pay/webhook', asyncHandler(c.webhook));

/** Admin review of reported conversations. Mounted at /admin/sayit. */
export const adminSayItRoutes = express.Router();
adminSayItRoutes.use(sanitizedUser, restrict(['admin']));
adminSayItRoutes.get('/reports', validate(v.listReportsSchema), asyncHandler(c.listReports));
adminSayItRoutes.get('/payments', validate(v.listPaymentsSchema), asyncHandler(c.listPayments));
adminSayItRoutes.get('/analytics', asyncHandler(c.paymentAnalytics));
adminSayItRoutes.get('/growth', validate(v.growthSchema), asyncHandler(c.growth));
adminSayItRoutes.post('/reports/:id', validate(v.actOnReportSchema), asyncHandler(c.actOnReport));
