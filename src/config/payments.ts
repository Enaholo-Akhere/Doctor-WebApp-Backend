/**
 * The switch for CareConnect's own payments: booking checkouts (Stripe and
 * Flutterwave) and refunds. Say It payments are separate and never paused here.
 *
 * Paused unless BOOKING_PAYMENTS=on, so the platform can't take money by
 * accident before it's ready. While paused:
 *   - new checkouts are refused with 503 and a clear message;
 *   - refunds are recorded but held, and go out once payments are back on.
 */
export const bookingPaymentsOn = () => process.env.BOOKING_PAYMENTS === 'on';

export const PAYMENTS_PAUSED_MESSAGE = "Online booking isn't open yet. We're putting the finishing touches on CareConnect, so please check back soon.";
