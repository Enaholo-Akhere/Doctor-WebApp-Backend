import express from 'express';
import { sanitizedUser } from 'Middleware/sanitized';
import { restrict } from 'Middleware/auth';
import { bookingSessionController, getBookingBySession } from 'Controllers/Bookings/StripeBookingController';
import { availabilityController, calendarController, cancelController, cancellationPolicyController, doctorPolicyController, policyController, rescheduleController } from 'Controllers/Bookings/scheduleController';
import { flutterInitialPayment, flutterwaveWebhook, verifyFlutterwavePayment } from 'Controllers/Bookings/flutterwaveBookingController';

const router = express.Router();

// router.post('flutterwave/webhook', flutterwaveWebhook);
router.get('/flutterwave/verify/:doctorId', sanitizedUser, verifyFlutterwavePayment);
router.post('/flutterwave/:doctorId', sanitizedUser, flutterInitialPayment);
router.post('/checkout-session/:doctorId', sanitizedUser, bookingSessionController);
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