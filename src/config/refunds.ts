/**
 * Cancellation, refund and pricing policy.
 *
 * Patients pay the doctor's price plus a cancellation fee (10% by default,
 * editable by admins). The fee is part of the one price patients see
 * everywhere; it is never shared with doctors and goes into the
 * Cancellation fee account, which pays the costs of refunds.
 *
 * Refunds when a patient cancels:
 *   - `fullRefundHours` or more before the appointment: 100% of what they paid
 *   - later than that, up to the start: `lateRefundPercent`% of what they paid
 *   - after it has started (or a no-show): nothing
 * The doctor declining or cancelling always refunds 100%.
 *
 * Every value can be overridden by env var.
 */

const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
};
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

export const REFUNDS = {
    /** Cancel at least this many hours before the start for a full refund. */
    fullRefundHours: clamp(num(process.env.CANCEL_FULL_REFUND_HOURS, 24), 0, 24 * 14),
    /** Refund for a later cancellation, as a % of what the patient paid. */
    lateRefundPercent: clamp(num(process.env.CANCEL_LATE_REFUND_PERCENT, 50), 0, 100),
    /** Cancellation fee for new bookings until an admin changes it (0.10 = 10%). */
    defaultCancellationFeeRate: clamp(num(process.env.CANCELLATION_FEE_RATE, 0.1), 0, 0.3),
    /** Highest fee an admin can set, so a typo can't make prices jump. */
    maxCancellationFeeRate: 0.3,
    /**
     * Payment processors' fees used only when the real fee can't be read from
     * Stripe / Flutterwave (it is fetched for every payment). Percent + fixed USD.
     */
    estimatedFees: {
        stp: { percent: num(process.env.STRIPE_FEE_PERCENT, 2.9), fixedUsd: num(process.env.STRIPE_FEE_FIXED_USD, 0.3) },
        flw: { percent: num(process.env.FLUTTERWAVE_FEE_PERCENT, 3.8), fixedUsd: num(process.env.FLUTTERWAVE_FEE_FIXED_USD, 0) },
    },
    /** A failed refund is retried this many times by the hourly job before it waits for an admin. */
    maxAutoAttempts: 5,
    refundCron: process.env.REFUND_RETRY_CRON || '17 * * * *',
    /**
     * Bump whenever the policy wording or numbers change. Patients agree to a
     * version at checkout; each booking stores the version it was sold under.
     */
    policyVersion: process.env.CANCELLATION_POLICY_VERSION || '2026-12-14',
};

/** The policy as shown to patients and doctors (policy page, checkout, dashboards). */
export const publicPolicy = (cancellationFeeRate?: number) => ({
    version: REFUNDS.policyVersion,
    fullRefundHours: REFUNDS.fullRefundHours,
    lateRefundPercent: REFUNDS.lateRefundPercent,
    ...(cancellationFeeRate === undefined ? {} : { cancellationFeeRate }),
});
