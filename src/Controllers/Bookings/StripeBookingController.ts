import { handleError } from "@utils/handledError";
import { NextFunction, Request, Response } from "express";
import { bookingSessionService } from "Services/bookingService";
import Booking from "models/BookingSchema";
import { winston_logger } from "@utils/logger";
import Stripe from "stripe";
import { confirmPaidBooking, SchedulingError } from "Services/schedulingService";
import { notifyConfirmed } from "Services/appointmentNotifications";
import { stripePaymentFacts } from "Services/paymentFacts";
import { patientPaidUsdCents, toDoctorBooking, toPatientBooking } from "Services/pricingService";
import { applyProviderRefundStatus } from "Services/refundService";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: '2026-04-22.dahlia',
});


// ─── Create Checkout Session ──────────────────────────────────────────────────
export const bookingSessionController = async (req: Request, res: Response, next: NextFunction) => {
    const doctorId = req.params.doctorId;
    const { id: userId, role } = res.locals.auth;
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() ||
        req.socket.remoteAddress ||
        req.ip ||
        "";

    if (role !== 'patient') {
        res.status(400).json({ status: 'failed', message: 'Only patients can book appointments' });
        return;
    }
    const { start, timezone, policyVersion } = (req.body ?? {}) as { start?: string; timezone?: string; policyVersion?: string };
    const { message, error, url, sessionId } = await bookingSessionService({ doctorId, userId, ip, start, patientTimezone: timezone, policyVersion });

    if (error instanceof SchedulingError) {
        res.status(error.status).json({ status: 'failed', message: error.message });
        return;
    }
    if (error) return next(handleError(error));

    res.status(200).json({ message, url, sessionId });
};


// ─── Stripe Webhook ───────────────────────────────────────────────────────────
export const stripeWebhook = async (req: Request, res: Response) => {
    const sig = req.headers['stripe-signature'];

    if (!sig) {
        res.status(400).send('Missing stripe-signature header');
        return;
    }

    let event: ReturnType<typeof stripe.webhooks.constructEvent>;

    try {
        event = stripe.webhooks.constructEvent(
            req.body,
            sig,
            process.env.STRIPE_WEBHOOK_SECRET!
        );
    } catch (err: any) {
        winston_logger.error('Webhook signature error:', err.message);
        res.status(400).send(`Webhook Error: ${err.message}`);
        return;
    }

    if (event.type === 'checkout.session.completed') {
        const session = event.data.object as any;

        if (session.payment_status === 'paid') {
            try {
                // Stripe's real fee and the payment id (for refunds), read before confirming.
                const pending = await Booking.findOne({ sessionId: session.id }).lean();
                const facts = pending ? await stripePaymentFacts(session, patientPaidUsdCents(pending as any)) : {};
                const { booking, firstTime } = await confirmPaidBooking({ sessionId: session.id }, new Date(), facts);
                if (!booking) {
                    winston_logger.error(`No booking found for session: ${session.id}`);
                    res.status(404).json({ message: 'Booking not found' });
                    return;
                }
                // Stripe retries webhooks: only the first delivery sends emails.
                if (firstTime) {
                    void notifyConfirmed(booking._id);
                    winston_logger.info(`Booking ${booking._id} paid and confirmed`);
                }
            } catch (error: any) {
                winston_logger.error(`Webhook handler error: ${error.message}`);
                res.status(500).json({ message: error.message });
                return;
            }
        }
    }

    // A refund we sent finished (or failed) after Stripe first answered "pending".
    if (event.type === 'refund.updated' || event.type === 'refund.failed' || event.type === 'charge.refund.updated') {
        const refund = event.data.object as any;
        const status = refund.status === 'succeeded' ? 'succeeded' : refund.status === 'failed' || refund.status === 'canceled' ? 'failed' : 'processing';
        await applyProviderRefundStatus(refund.id, status, refund.failure_reason ? `Stripe: ${refund.failure_reason}` : undefined).catch((e) =>
            winston_logger.error(`refund webhook failed: ${e.message}`)
        );
    }

    // Checkout abandoned: give the slot back straight away instead of waiting for the hold to lapse.
    if (event.type === 'checkout.session.expired') {
        const session = event.data.object as any;
        await Booking.updateOne(
            { sessionId: session.id, isPaid: false, status: 'pending' },
            { $unset: { slotKey: 1, holdExpiresAt: 1 } }
        ).catch((e) => winston_logger.error(`release on expiry failed: ${e.message}`));
    }

    res.json({ received: true });
};

// ─── Get Booking by ID ────────────────────────────────────────
export const getBookingBySession = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { sessionId } = req.params;

        const booking = await Booking.findOne({ sessionId })
            .populate({ path: 'doctor', select: 'name photo specialization' })
            .populate({ path: 'user', select: 'name email photo' });

        if (!booking) {
            res.status(404).json({ message: 'Booking not found' });
            return;
        }

        // Only the patient who booked (or their doctor) may see it, and only as they should see it.
        const { id: who, role } = res.locals.auth ?? {};
        const isPatient = String((booking.user as any)?._id ?? booking.user) === String(who);
        const isDoctor = role === 'doctor' && String((booking.doctor as any)?._id ?? booking.doctor) === String(who);
        if (!isPatient && !isDoctor) {
            res.status(404).json({ message: 'Booking not found' });
            return;
        }
        res.status(200).json({ message: 'Booking fetched', booking: isPatient ? toPatientBooking(booking) : toDoctorBooking(booking) });

    } catch (error: any) {
        next(handleError(error));
    }
};