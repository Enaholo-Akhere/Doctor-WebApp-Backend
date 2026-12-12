import { handleError } from "@utils/handledError";
import { NextFunction, Request, Response } from "express";
import { bookingSessionService } from "Services/bookingService";
import Booking from "models/BookingSchema";
import { winston_logger } from "@utils/logger";
import Stripe from "stripe";
import { confirmPaidBooking, SchedulingError } from "Services/schedulingService";
import { notifyConfirmed } from "Services/appointmentNotifications";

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
    const { start, timezone } = (req.body ?? {}) as { start?: string; timezone?: string };
    const { message, error, url, sessionId } = await bookingSessionService({ doctorId, userId, ip, start, patientTimezone: timezone });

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
                const { booking, firstTime } = await confirmPaidBooking({ sessionId: session.id });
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

        res.status(200).json({ message: 'Booking fetched', booking });

    } catch (error: any) {
        next(handleError(error));
    }
};