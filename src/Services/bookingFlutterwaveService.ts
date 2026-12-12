
import { winston_logger } from "@utils/logger";
import axios from "axios";
import Booking from 'models/BookingSchema';
import { detectPaymentProvider } from "@utils/paymentProvider";
import { confirmPaidBooking, holdSlot, releaseHold, SchedulingError } from "Services/schedulingService";



export const initialBookingService = async ({ amount, userId, ip, doctorId, start, patientTimezone }: { ip: string, doctorId: string, userId: string, amount: string, name: string, email: string, start?: string, patientTimezone?: string }) => {
    const secK = process.env.FLUTTER_SECRET_KEY;
    const DEV_CLIENT_URL = process.env.DEV_CLIENT_URL
    const PROD_CLIENT_URL = process.env.PROD_CLIENT_URL
    const baseUrl = process.env.NODE_ENV === 'production' ? PROD_CLIENT_URL : DEV_CLIENT_URL
    const redirectUrl = `${baseUrl}/payment-success-fl?doctorId=${doctorId}`


    let holdId: unknown = null;
    try {
        const { currency, exchangeRate } = await detectPaymentProvider(ip);

        // Reserve the time first (also checks the doctor is verified and bookable).
        const { booking, doctor, user } = await holdSlot({ doctorId, userId, start, patientTimezone });
        holdId = booking._id;

        const price = exchangeRate * Number(doctor?.ticketPrice);

        const paymentDetail = {
            baseAmount: Number(doctor?.ticketPrice),
            baseCurrency: 'USD',
            customerCurrency: currency,
            exchangeRate,
            ipAddress: ip,
            amountPaid: price
        }

        const tx_ref = `tx-${String(booking._id)}-${Date.now()}`;

        const response = await axios.post(
            'https://api.flutterwave.com/v3/payments',
            {
                tx_ref,
                amount: price,
                currency: currency,
                redirect_url: redirectUrl,
                customer: { email: user.email, name: user.name, phone: user.phone },
                customizations: {
                    title: 'CareConnect Payment',
                    description: 'Appointment booking payment',
                },
                meta: {
                    doctorId: doctor?.toObject()._id.toString(),
                    userId: user?.toObject()._id.toString(),
                    ticketPrice: amount,
                    bookingId: String(booking._id),
                    appointmentStart: booking.appointmentStart?.toISOString(),
                }
            },
            {
                headers: {
                    Authorization: `Bearer ${secK}`,
                },
            }
        );
        await Booking.updateOne({ _id: booking._id }, { paymentPlatform: 'flw', sessionId: tx_ref, paymentDetail });

        return { data: response.data }
    } catch (error: any) {
        if (holdId) await releaseHold(holdId).catch(() => undefined);
        winston_logger.error(error.message, error.stack);
        return { error, message: error.message };
    }
};


/**
 * Patient is redirected back from Flutterwave. Verify the transaction with
 * Flutterwave, check it belongs to this patient's pending booking and covers
 * the amount, then confirm that booking (never create a second one).
 */
export const verifyBookingFlutterwaveService = async ({ transactionId, userId, doctorId }: { transactionId: string, userId: string, doctorId: string }) => {
    try {
        if (!transactionId) throw new Error('could not get user transaction');
        const response = await axios.get(
            `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
            { headers: { Authorization: `Bearer ${process.env.FLUTTER_SECRET_KEY}` } }
        );

        const data = response.data?.data;
        if (!data) throw new Error('could not get user transaction');
        if (data.status !== 'successful') throw new Error('Payment was not successful');

        const booking = await Booking.findOne({ sessionId: data.tx_ref, user: userId, doctor: doctorId });
        if (!booking) throw new Error('Booking not found for this payment');

        const expected = Number(booking.paymentDetail?.amountPaid ?? 0);
        const currency = booking.paymentDetail?.customerCurrency;
        if ((currency && data.currency !== currency) || Number(data.amount) + 0.01 < expected) {
            throw new Error('Payment amount does not match the booking');
        }

        const { firstTime } = await confirmPaidBooking({ _id: booking._id });
        return { data, bookingId: String(booking._id), firstTime };
    }
    catch (error: any) {
        winston_logger.info(error.message, error.stack);
        return { message: error.message, error }
    }
}

export { SchedulingError };
