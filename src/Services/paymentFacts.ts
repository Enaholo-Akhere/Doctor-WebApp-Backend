import Stripe from 'stripe';
import { winston_logger } from '@utils/logger';

/**
 * Reads what a payment really cost from the processor: the fee it kept and
 * the ids needed to refund it. The fee is converted to USD cents in
 * proportion to what the patient paid, so it works whatever currency the
 * patient paid in or the account settles in.
 */

export interface PaymentFacts {
    paymentIntentId?: string;
    transactionId?: string;
    processorFeeCents?: number;
    processorFeeSource?: 'actual' | 'estimate';
}

const proportional = (patientUsdCents: number, fee: number, amount: number) =>
    amount > 0 && fee >= 0 ? Math.round((patientUsdCents * fee) / amount) : undefined;

const withTimeout = <T>(p: Promise<T>, ms: number) =>
    Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), ms))]);

/** From a completed Checkout Session: the payment intent and Stripe's fee. */
export const stripePaymentFacts = async (
    session: { id: string; payment_intent?: string | { id: string } | null },
    patientUsdCents: number
): Promise<PaymentFacts> => {
    const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
    if (!paymentIntentId || !process.env.STRIPE_SECRET_KEY) return { paymentIntentId };
    try {
        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
        const pi = await withTimeout(stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge.balance_transaction'] }), 8000);
        const charge = pi.latest_charge as { balance_transaction?: unknown } | string | null;
        const bt = (charge && typeof charge === 'object' ? charge.balance_transaction : null) as { fee: number; amount: number } | string | null;
        const fee = bt && typeof bt === 'object' ? proportional(patientUsdCents, bt.fee, bt.amount) : undefined;
        return fee === undefined ? { paymentIntentId } : { paymentIntentId, processorFeeCents: fee, processorFeeSource: 'actual' };
    } catch (err) {
        winston_logger.error(`stripe fee lookup failed for ${session.id}: ${(err as Error).message}`);
        return { paymentIntentId };
    }
};

/** From a verified Flutterwave transaction (verify response or webhook `data`). */
export const flutterwavePaymentFacts = (
    data: { id?: number | string; app_fee?: number | string; amount?: number | string; charged_amount?: number | string } | null | undefined,
    patientUsdCents: number
): PaymentFacts => {
    if (!data) return {};
    const transactionId = data.id !== undefined && data.id !== null ? String(data.id) : undefined;
    const fee = Number(data.app_fee);
    const amount = Number(data.amount ?? data.charged_amount);
    const cents = Number.isFinite(fee) && Number.isFinite(amount) ? proportional(patientUsdCents, fee, amount) : undefined;
    return cents === undefined ? { transactionId } : { transactionId, processorFeeCents: cents, processorFeeSource: 'actual' };
};
