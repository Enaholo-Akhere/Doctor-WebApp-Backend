import express from 'express';
import { sanitizedUser } from 'Middleware/sanitized';
import { restrict } from 'Middleware/auth';
import { bookingSessionController, getBookingBySession } from 'Controllers/Bookings/StripeBookingController';
import { availabilityController, calendarController, cancelController, cancellationPolicyController, doctorPolicyController, policyController, rescheduleController } from 'Controllers/Bookings/scheduleController';
import { flutterInitialPayment, flutterwaveWebhook, verifyFlutterwavePayment } from 'Controllers/Bookings/flutterwaveBookingController';
import { bookingPaymentsOn, PAYMENTS_PAUSED_MESSAGE } from 'config/payments';
import type { NextFunction, Request, Response } from 'express';

const router = express.Router();

/** Refuses new checkouts while CareConnect's payments are paused (see config/payments). */
const paymentsOpen = (_req: Request, res: Response, next: NextFunction) => {
    if (bookingPaymentsOn()) return next();
    res.status(503).json({ status: 'failed', reason: 'payments-paused', message: PAYMENTS_PAUSED_MESSAGE });
};

router.get('/payments-status', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ paused: !bookingPaymentsOn(), message: PAYMENTS_PAUSED_MESSAGE });
});

// router.post('flutterwave/webhook', flutterwaveWebhook);
router.get('/flutterwave/verify/:doctorId', sanitizedUser, verifyFlutterwavePayment);
router.post('/flutterwave/:doctorId', paymentsOpen, sanitizedUser, flutterInitialPayment);
router.post('/checkout-session/:doctorId', paymentsOpen, sanitizedUser, bookingSessionController);
router.get('/session/:sessionId', sanitizedUser, getBookingBySession);

// Scheduling
router.get('/cancellation-policy', cancellationPolicyController);
router.get('/cancellation-policy/doctors', sanitizedUser, restrict(['doctor', 'admin']), doctorPolicyController);
router.get('/availability/:doctorId', availabilityController);
router.get('/:id/policy', sanitizedUser, policyController);
router.get('/:id/calendar', sanitizedUser, calendarController);
router.patch('/:id/reschedule', sanitizedUser, rescheduleController);
router.patch('/:id/cancel', sanitizedUser, cancelController);

export default router;