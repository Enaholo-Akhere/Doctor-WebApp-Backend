import { NextFunction, Request, Response } from 'express';
import { initialBookingService, SchedulingError, verifyBookingFlutterwaveService } from 'Services/bookingFlutterwaveService';
import { confirmPaidBooking } from 'Services/schedulingService';
import { notifyConfirmed } from 'Services/appointmentNotifications';
import { handleError } from '@utils/handledError';
import { winston_logger } from '@utils/logger';
import Booking from 'models/BookingSchema';
import { flutterwavePaymentFacts } from 'Services/paymentFacts';
import { patientPaidUsdCents } from 'Services/pricingService';
import { handleWebhook as handleSayItWebhook } from 'sayit/sayit.pay';

export const flutterInitialPayment = async (req: Request, res: Response, next: NextFunction) => {
    const { start, timezone, policyVersion } = req.body ?? {};
    const { doctorId } = req.params;
    const { id: userId } = res.locals.auth;
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() ||
        req.socket.remoteAddress ||
        req.ip ||
        "";

    const { message, error, data } = await initialBookingService({ userId, doctorId, ip, start, patientTimezone: timezone, policyVersion });

    if (error instanceof SchedulingError) {
        res.status(error.status).json({ status: 'failed', message: error.message });
        return;
    }
    if (error) {
        next(handleError(error))
        return;
    };

    res.status(200).json({ data, message });
    return;

};

export const verifyFlutterwavePayment = async (req: Request, res: Response, next: NextFunction) => {
    const transactionId = req.query.transactionId as string;
    const { doctorId } = req.params;
    const { id: userId } = res.locals.auth;

    const { data, message, error, bookingId, firstTime } = await verifyBookingFlutterwaveService({ transactionId, userId, doctorId });

    if (error) {
        next(handleError(error));
        return;
    }
    if (firstTime) void notifyConfirmed(bookingId);

    res.status(200).json({
        data: {
            amount: data.amount,
            currency: data.currency,
            tx_ref: data.tx_ref,
            transaction_id: data.id,
            status: data.status,
            created_at: data.created_at,
            bookingId,
        },
        message,
        status: true,
    });
    return
};


export const flutterwaveWebhook = async (req: Request, res: Response) => {

    try {
        const signature = req.headers['verif-hash'];

        if (!signature || signature !== process.env.FLUTTER_SECRET_WEBHOOK_KEY) {
            res.status(401).end();
            return;
        }

        const payload = req.body;


        // Flutterwave sends either { status, txRef } or { event, data: { status, tx_ref } }.
        const status = payload?.data?.status ?? payload?.status;
        const txRef = payload?.data?.tx_ref ?? payload?.txRef ?? payload?.tx_ref;

        // Flutterwave allows one webhook URL per account, so Say It payments
        // arrive here too. They are re-verified with Flutterwave there.
        if (String(txRef ?? '').startsWith('sayit-')) {
            await handleSayItWebhook(String(signature), payload);
            res.status(200).end();
            return;
        }

        if (status === 'successful' && txRef) {
            const pending = await Booking.findOne({ sessionId: txRef }).lean();
            const facts = pending && payload?.data ? flutterwavePaymentFacts(payload.data, patientPaidUsdCents(pending as any)) : {};
            const { booking, firstTime } = await confirmPaidBooking({ sessionId: txRef }, new Date(), facts);
            if (!booking) throw new Error('booking not found');
            if (firstTime) void notifyConfirmed(booking._id);
        }
        res.status(200).end();
        return;

    } catch (error: any) {
        winston_logger.error(error.message, error.stack)
        res.status(500).end();
        return;
    }
};