import axios from 'axios';
import Stripe from 'stripe';
import { toStripeUnitAmount } from '@utils/stripeAmount';

/**
 * Sends refunds to Stripe / Flutterwave. Each refund goes back to the card or
 * account the patient paid with, in the currency they paid.
 *
 * For local testing set REFUND_GATEWAY=mock (always succeeds) or mock_fail
 * (always fails); both are refused in production. Tests swap the gateway with
 * `setRefundGateway`.
 */

export interface RefundRequest {
    refundId: string;
    bookingId: string;
    provider: 'stp' | 'flw';
    /** Refund the whole charge (no amount sent, so there is no rounding). */
    full: boolean;
    /** Major units in `currency`, used when `full` is false. */
    amount: number;
    currency: string;
    sessionId?: string;
    paymentIntentId?: string;
    transactionId?: string;
    /** > 0 when this refund was tried before. */
    attempt: number;
}

export type GatewayStatus = 'succeeded' | 'processing' | 'failed';

export interface RefundResult {
    status: GatewayStatus;
    providerRefundId?: string;
    paymentIntentId?: string;
    transactionId?: string;
    error?: string;
}

export interface RefundGateway {
    refund(req: RefundRequest): Promise<RefundResult>;
    /** The latest state of a refund the provider is still processing. */
    check(provider: 'stp' | 'flw', providerRefundId: string): Promise<RefundResult>;
}

const errorText = (err: unknown) => {
    const e = err as { response?: { data?: { message?: string } }; message?: string };
    return String(e?.response?.data?.message || e?.message || 'Refund failed').slice(0, 400);
};

const stripeStatus = (s: string | null | undefined): GatewayStatus =>
    s === 'succeeded' ? 'succeeded' : s === 'failed' || s === 'canceled' ? 'failed' : 'processing';

const flwStatus = (s: string | null | undefined): GatewayStatus => {
    const v = String(s ?? '').toLowerCase();
    if (v === 'completed' || v === 'successful' || v === 'success') return 'succeeded';
    if (v.includes('fail') || v === 'cancelled' || v === 'declined') return 'failed';
    return 'processing';
};

const stripeClient = () => {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new Error('Stripe is not configured');
    return new Stripe(key);
};

const flwHeaders = () => {
    const key = process.env.FLUTTER_SECRET_KEY;
    if (!key) throw new Error('Flutterwave is not configured');
    return { Authorization: `Bearer ${key}` };
};

const FLW = 'https://api.flutterwave.com/v3';

export const liveGateway: RefundGateway = {
    async refund(req) {
        try {
            if (req.provider === 'stp') {
                const stripe = stripeClient();
                let paymentIntent = req.paymentIntentId;
                if (!paymentIntent) {
                    if (!req.sessionId) throw new Error('No Stripe payment found for this booking');
                    const session = await stripe.checkout.sessions.retrieve(req.sessionId);
                    paymentIntent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
                    if (!paymentIntent) throw new Error('No Stripe payment found for this booking');
                }
                // A retry first looks for the refund the last try may have made.
                if (req.attempt > 0) {
                    const existing = await stripe.refunds.list({ payment_intent: paymentIntent, limit: 100 });
                    const made = existing.data.find((r) => r.metadata?.refundId === req.refundId);
                    if (made) return { status: stripeStatus(made.status), providerRefundId: made.id, paymentIntentId: paymentIntent };
                }
                const refund = await stripe.refunds.create(
                    {
                        payment_intent: paymentIntent,
                        ...(req.full ? {} : { amount: toStripeUnitAmount(req.amount, req.currency) }),
                        metadata: { refundId: req.refundId, bookingId: req.bookingId },
                    },
                    { idempotencyKey: `careconnect-refund-${req.refundId}-${req.attempt}` }
                );
                return { status: stripeStatus(refund.status), providerRefundId: refund.id, paymentIntentId: paymentIntent };
            }

            let transactionId = req.transactionId;
            if (!transactionId) {
                if (!req.sessionId) throw new Error('No Flutterwave payment found for this booking');
                const { data } = await axios.get(`${FLW}/transactions/verify_by_reference`, {
                    params: { tx_ref: req.sessionId },
                    headers: flwHeaders(),
                    timeout: 20_000,
                });
                transactionId = data?.data?.id ? String(data.data.id) : undefined;
                if (!transactionId) throw new Error('No Flutterwave payment found for this booking');
            }
            const { data } = await axios.post(
                `${FLW}/transactions/${encodeURIComponent(transactionId)}/refund`,
                req.full ? {} : { amount: req.amount },
                { headers: flwHeaders(), timeout: 20_000 }
            );
            if (data?.status !== 'success') return { status: 'failed', error: data?.message || 'Flutterwave refused the refund', transactionId };
            return { status: flwStatus(data?.data?.status), providerRefundId: data?.data?.id ? String(data.data.id) : undefined, transactionId };
        } catch (err) {
            return { status: 'failed', error: errorText(err) };
        }
    },

    async check(provider, providerRefundId) {
        try {
            if (provider === 'stp') {
                const refund = await stripeClient().refunds.retrieve(providerRefundId);
                return { status: stripeStatus(refund.status), providerRefundId };
            }
            const { data } = await axios.get(`${FLW}/refunds/${encodeURIComponent(providerRefundId)}`, { headers: flwHeaders(), timeout: 20_000 });
            return { status: flwStatus(data?.data?.status), providerRefundId };
        } catch (err) {
            // Can't tell: leave it processing and look again later.
            return { status: 'processing', providerRefundId, error: errorText(err) };
        }
    },
};

const mockGateway = (fail: boolean): RefundGateway => ({
    async refund(req) {
        return fail ? { status: 'failed', error: 'Test mode: the refund was declined' } : { status: 'succeeded', providerRefundId: `mock_re_${req.refundId}` };
    },
    async check(_provider, providerRefundId) {
        return { status: fail ? 'failed' : 'succeeded', providerRefundId };
    },
});

let override: RefundGateway | null = null;

/** Tests only: replace the gateway (null restores the default). */
export const setRefundGateway = (g: RefundGateway | null) => {
    override = g;
};

export const refundGateway = (): RefundGateway => {
    if (override) return override;
    const mode = process.env.REFUND_GATEWAY;
    if ((mode === 'mock' || mode === 'mock_fail') && process.env.NODE_ENV !== 'production') return mockGateway(mode === 'mock_fail');
    return liveGateway;
};
