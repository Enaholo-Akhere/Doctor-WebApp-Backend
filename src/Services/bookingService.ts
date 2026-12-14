import Booking from "models/BookingSchema";
import Stripe from "stripe";
import { winston_logger } from "@utils/logger";
import { detectPaymentProvider } from "@utils/paymentProvider";
import { fitsStripeLimit, toStripeUnitAmount, unitsPerMajor } from "@utils/stripeAmount";
import { holdSlot, releaseHold } from "Services/schedulingService";
import { formatAppointment } from "@utils/calendar";

interface BookingInterface {
    doctorId: string;
    userId: string;
    ip: string;
    /** Chosen slot start (ISO, UTC). */
    start?: string;
    patientTimezone?: string;
    policyVersion?: string;
}

export const bookingSessionService = async ({ doctorId, userId, ip, start, patientTimezone, policyVersion }: BookingInterface) => {
    const stripeKey: string = process.env.STRIPE_SECRET_KEY || "";
    const devUrl: string = process.env.DEV_CLIENT_URL || "";
    const prodUrl: string = process.env.PROD_CLIENT_URL || "";
    const clientUrl = process.env.NODE_ENV === 'production' ? prodUrl : devUrl;
    const cancelUrl = `${clientUrl}/doctor/${doctorId}`;

    let holdId: unknown = null;
    try {
        const { currency, exchangeRate, countryCode, provider } = await detectPaymentProvider(ip);

        // Reserve the time first, so two patients can never pay for the same slot.
        const { booking, doctor, user } = await holdSlot({ doctorId, userId, start, patientTimezone, policyVersion });
        // The final price (doctor's price + cancellation fee), fixed when the slot was held.
        const priceUsd = (booking.pricing?.patientPriceCents ?? 0) / 100;
        holdId = booking._id;
        const when = formatAppointment(booking.appointmentStart!, patientTimezone || booking.doctorTimezone);

        const stripe = new Stripe(stripeKey);

        const createSession = (cur: string, unitAmount: number) => stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            mode: 'payment',
            success_url: `${clientUrl}/payment-success-st?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: cancelUrl,
            customer_email: user.email,
            client_reference_id: doctorId,
            // Stripe's minimum; the slot hold lasts a little longer than the session.
            expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
            metadata: {
                userId: userId.toString(),
                doctorId,
                bookingId: String(booking._id),
                appointmentStart: booking.appointmentStart!.toISOString(),
            },
            line_items: [
                {
                    price_data: {
                        currency: cur.toLowerCase(),
                        unit_amount: unitAmount,
                        product_data: {
                            name: `Appointment with Dr. ${doctor.name}`,
                            description: when,
                            images: doctor.photo?.imageUrl ? [doctor.photo.imageUrl] : [],
                        },
                    },
                    quantity: 1,
                },
            ],
        });

        // Charge in the visitor's currency when Stripe can; otherwise fall back
        // to USD (currency not enabled on the account, or amount over Stripe's limit).
        const usdAmount = toStripeUnitAmount(priceUsd, 'USD');
        const localAmount = toStripeUnitAmount(priceUsd * exchangeRate, currency);
        let session: Awaited<ReturnType<typeof createSession>>;
        let chargedCurrency = 'USD';
        if (currency.toUpperCase() === 'USD' || !fitsStripeLimit(localAmount)) {
            session = await createSession('USD', usdAmount);
        } else {
            try {
                session = await createSession(currency, localAmount);
                chargedCurrency = currency.toUpperCase();
            } catch (err) {
                if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) throw err;
                winston_logger.error(`stripe ${currency} checkout failed, retrying in USD: ${err.message}`);
                session = await createSession('USD', usdAmount);
            }
        }

        // Same shape the Flutterwave flow stores, so dashboards and emails can show the fee.
        const paymentDetail = {
            baseAmount: priceUsd,
            baseCurrency: 'USD',
            customerCurrency: chargedCurrency,
            exchangeRate: chargedCurrency === 'USD' ? 1 : exchangeRate,
            ipAddress: ip,
            // What Stripe charges, in the charged currency's major units.
            amountPaid: chargedCurrency === 'USD' ? usdAmount / 100 : localAmount / unitsPerMajor(chargedCurrency),
        };

        await Booking.updateOne({ _id: booking._id }, { sessionId: session.id, paymentPlatform: 'stp', paymentDetail });

        return {
            message: 'Checkout session created',
            url: session.url,
            sessionId: session.id,
        };

    } catch (error: any) {
        if (holdId) await releaseHold(holdId).catch(() => undefined);
        winston_logger.error(error.message, error.stack);
        return { message: error.message, error, url: null };
    }
};