/**
 * Doctor payouts and platform commission.
 *
 * CareConnect collects every payment itself. For each paid booking the doctor
 * earns the fee minus the commission. Earnings become payable a short while
 * after the consultation ends, and everyone is paid once a month on PAYOUT_DAY.
 */

const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
};

export const PAYOUTS = {
    /**
     * CareConnect's share (0.30 = 30%). It is taken after the payment
     * processor's fee: doctor = (price − processor fee) × 70%.
     */
    commissionRate: Math.min(Math.max(num(process.env.COMMISSION_RATE, 0.3), 0), 1),
    /** Day of the month statements are made and doctors are paid (1–28). */
    payoutDay: Math.min(Math.max(Math.trunc(num(process.env.PAYOUT_DAY, 22)), 1), 28),
    /**
     * Hours after a consultation ends before its earning can go into a payout,
     * leaving time for no-show or complaint reports.
     */
    holdHours: Math.max(num(process.env.PAYOUT_HOLD_HOURS, 48), 0),
    /** Doctors' prices are set in USD, so earnings are kept in US cents. */
    currency: 'USD' as const,
    /** Hourly check that makes this month's statements once the payout day arrives (UTC). */
    cycleCron: process.env.PAYOUT_CYCLE_CRON || '7 * * * *',
};
