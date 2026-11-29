import User from "models/UserSchema";
import Booking from "models/BookingSchema";
import Doctor from "models/DoctorSchema";
import Stripe from "stripe";
import { winston_logger } from "@utils/logger";
import { detectPaymentProvider } from "@utils/paymentProvider";
import { fitsStripeLimit, toStripeUnitAmount } from "@utils/stripeAmount";

interface BookingInterface {
    doctorId: string;
    userId: string;
    ip: string;
}

export const bookingSessionService = async ({ doctorId, userId, ip }: BookingInterface) => {
    const stripeKey: string = process.env.STRIPE_SECRET_KEY || "";
    const devUrl: string = process.env.DEV_CLIENT_URL || "";
    const prodUrl: string = process.env.PROD_CLIENT_URL || "";
    const clientUrl = process.env.NODE_ENV === 'production' ? prodUrl : devUrl;
    const cancelUrl = `${clientUrl}/doctor/${doctorId}`;

    try {
        const { currency, exchangeRate, countryCode, provider } = await detectPaymentProvider(ip);

        const [doctor, user] = await Promise.all([
            Doctor.findById(doctorId),
            User.findById(userId)
        ]);

        const userAppointments = new Set(user?.appointments?.map(String));
        const hasBooked = doctor?.appointments?.some((appt) => userAppointments.has(String(appt)));

        if (hasBooked) throw new Error('You have booked this doctor already');

        if (!doctor || !user || doctor.isApproved !== 'approved' || doctor.deletedAt) {
            throw new Error('Doctor or user not found');
        }

        const stripe = new Stripe(stripeKey);

        const createSession = (cur: string, unitAmount: number) => stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            mode: 'payment',
            success_url: `${clientUrl}/payment-success-st?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: cancelUrl,
            customer_email: user.email,
            client_reference_id: doctorId,
            metadata: {
                userId: userId.toString(),
                doctorId
            },
            line_items: [
                {
                    price_data: {
                        currency: cur.toLowerCase(),
                        unit_amount: unitAmount,
                        product_data: {
                            name: `Appointment with Dr. ${doctor.name}`,
                            description: doctor.bio || 'Medical consultation',
                            images: doctor.photo?.imageUrl ? [doctor.photo.imageUrl] : [],
                        },
                    },
                    quantity: 1,
                },
            ],
        });

        // Charge in the visitor's currency when Stripe can; otherwise fall back
        // to USD (currency not enabled on the account, or amount over Stripe's limit).
        const usdAmount = toStripeUnitAmount(doctor.ticketPrice, 'USD');
        const localAmount = toStripeUnitAmount(doctor.ticketPrice * exchangeRate, currency);
        let session: Awaited<ReturnType<typeof createSession>>;
        if (currency.toUpperCase() === 'USD' || !fitsStripeLimit(localAmount)) {
            session = await createSession('USD', usdAmount);
        } else {
            try {
                session = await createSession(currency, localAmount);
            } catch (err) {
                if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) throw err;
                winston_logger.error(`stripe ${currency} checkout failed, retrying in USD: ${err.message}`);
                session = await createSession('USD', usdAmount);
            }
        }

        const booking = new Booking({
            doctor: doctor._id,
            user: user._id,
            ticketPrice: doctor.ticketPrice,
            sessionId: session.id,
            isPaid: false,
            status: 'pending',
            paymentPlatform: 'stp'
        });

        await booking.save();

        return {
            message: 'Checkout session created',
            url: session.url,
            sessionId: session.id,
        };

    } catch (error: any) {
        winston_logger.error(error.message, error.stack);
        return { message: error.message, error, url: null };
    }
};