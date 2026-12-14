import mongoose from 'mongoose';
import Booking from 'models/BookingSchema';
import Earning, { EarningDoc } from 'models/EarningSchema';
import Payout, { PayoutCycle } from 'models/PayoutSchema';
import Refund from 'models/RefundSchema';
import { PAYOUTS } from 'config/payouts';
import { patientPaidUsdCents } from 'Services/pricingService';
import { syncFundForBooking } from 'Services/cancellationFundService';
import { winston_logger } from '@utils/logger';
import { toCsv } from '@utils/csv';

/**
 * The doctor earnings ledger and the monthly payout cycle.
 *
 * Money rules (see config/payouts.ts):
 * - Prices are in USD. Patients pay the doctor's price plus a cancellation
 *   fee; the fee goes to the Cancellation fee account, never into the split.
 * - From the doctor's price the processor's fee comes off first; the doctor
 *   earns 70% of the rest and CareConnect keeps 30% (see shareOfBooking).
 * - An earning can be paid once the consultation has ended and the hold has passed.
 * - On the payout day each month, every doctor's ready earnings go onto one
 *   statement, which an admin pays and marks as paid.
 *
 * All amounts are integer US cents.
 */

export class PayoutError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
        this.name = 'PayoutError';
        Object.setPrototypeOf(this, PayoutError.prototype);
    }
}

const HOUR = 3_600_000;

export const toCents = (usd: number) => Math.round(usd * 100);

/** "YYYY-MM" for a UTC date. */
export const periodOf = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

/** The payout day (00:00 UTC) of a "YYYY-MM" period: earnings ready before it are paid that month. */
export const cutoffOf = (period: string) => {
    const [y, m] = period.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, PAYOUTS.payoutDay));
};

/** The next payout day after `now` (today's, if it hasn't been reached yet). */
export const nextPayoutDate = (now = new Date()) => {
    const thisMonth = cutoffOf(periodOf(now));
    if (now.getTime() < thisMonth.getTime()) return thisMonth;
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, PAYOUTS.payoutDay));
};

/** Splits what's left after the processor fee: CareConnect's commission and the doctor's share. */
export const splitFee = (grossCents: number, rate = PAYOUTS.commissionRate, processorFeeCents = 0) => {
    const processor = Math.min(Math.max(processorFeeCents, 0), Math.max(grossCents, 0));
    const net = Math.max(grossCents - processor, 0);
    const commissionCents = Math.round(net * rate);
    return { grossCents, processorFeeCents: processor, commissionRate: rate, commissionCents, amountCents: net - commissionCents };
};

type BookingLike = {
    _id: mongoose.Types.ObjectId;
    doctor: mongoose.Types.ObjectId;
    ticketPrice?: string | number;
    paymentDetail?: { baseAmount?: number } | null;
    pricing?: { patientPriceCents?: number; feeCents?: number } | null;
    payment?: { processorFeeCents?: number } | null;
    refund?: { percent?: number } | null;
    appointmentStart?: Date | null;
    appointmentEnd?: Date | null;
    needsReschedule?: boolean | null;
    isPaid?: boolean;
    status?: string;
};

/** What the patient paid in USD cents: the final price stored at payment, or the booking's price. */
export const grossCentsOf = (b: BookingLike) => patientPaidUsdCents(b);

/**
 * Where a booking's money goes, given what has been refunded (USD cents):
 *   kept      = paid − refunded
 *   fund      = the cancellation fee, as far as `kept` covers it
 *   gross     = kept − fund              (the doctor's price that was kept)
 *   processor = the processor's fee, out of gross; any rest is paid by the fund
 *   doctor    = (gross − processor) × 70%, CareConnect the other 30%
 * Bookings from before pricing existed have no fee and no recorded processor fee.
 */
export const shareOfBooking = (b: BookingLike, refundedUsdCents: number, rate = PAYOUTS.commissionRate) => {
    const paid = patientPaidUsdCents(b);
    const feeCents = Math.min(Math.max(b.pricing?.feeCents ?? 0, 0), paid);
    const processor = Math.max(b.payment?.processorFeeCents ?? 0, 0);
    const kept = paid - Math.min(Math.max(refundedUsdCents, 0), paid);
    const fundKeepsCents = Math.min(feeCents, kept);
    const gross = kept - fundKeepsCents;
    const split = splitFee(gross, rate, processor);
    return { ...split, paidCents: paid, feeCents, fundKeepsCents, processorFromFundCents: processor - split.processorFeeCents };
};

/** When the earning may be paid: consultation end + hold. Null while it has no time. */
export const availableAtOf = (b: BookingLike) => {
    if (!b.appointmentStart || b.needsReschedule) return null;
    const end = b.appointmentEnd ?? b.appointmentStart;
    return new Date(end.getTime() + PAYOUTS.holdHours * HOUR);
};

const isDuplicateKey = (err: unknown) => (err as { code?: number })?.code === 11000;

/** Refunds that count against a booking: all but those an admin gave up on. */
const refundedUsdCentsOf = async (bookingId: mongoose.Types.ObjectId) => {
    const [row] = await Refund.aggregate<{ total: number }>([
        { $match: { booking: bookingId, status: { $ne: 'cancelled' } } },
        { $group: { _id: null, total: { $sum: '$usdCents' } } },
    ]);
    return row?.total ?? 0;
};

const sameAmounts = (a: { grossCents: number; processorFeeCents?: number; commissionCents: number; amountCents: number }, b: typeof a) =>
    a.grossCents === b.grossCents && (a.processorFeeCents ?? 0) === (b.processorFeeCents ?? 0) && a.commissionCents === b.commissionCents && a.amountCents === b.amountCents;

/**
 * Makes the doctor's ledger and the Cancellation fee account match a booking.
 * Safe to call any number of times, from anywhere:
 * - paid: one booking line with the doctor's share (after refunds and fees)
 * - not on a statement yet: the line is updated in place, or voided if nothing is left
 * - already on a statement or paid out: an adjustment for the difference,
 *   taken off (or added to) the next payout
 * A cancelled booking with no refund decision (made before refunds existed) earns nothing.
 */
export const syncEarningForBooking = async (bookingId: unknown, now = new Date()): Promise<EarningDoc | null> => {
    const booking = (await Booking.findById(bookingId).lean()) as BookingLike | null;
    if (!booking || !booking.isPaid) return null;
    const cancelled = booking.status === 'cancelled';
    const legacyCancel = cancelled && booking.refund?.percent === undefined;

    let earning = await Earning.findOne({ booking: booking._id, type: 'booking' });
    const rate = earning?.commissionRate ?? PAYOUTS.commissionRate;
    const share = shareOfBooking(booking, legacyCancel ? patientPaidUsdCents(booking) : await refundedUsdCentsOf(booking._id), rate);
    const target = { grossCents: share.grossCents, processorFeeCents: share.processorFeeCents, commissionRate: rate, commissionCents: share.commissionCents, amountCents: share.amountCents };
    const nothingLeft = target.amountCents <= 0 && target.grossCents <= 0;

    await syncFundForBooking({
        bookingId: booking._id,
        paid: true,
        feeCents: share.feeCents,
        fundKeepsCents: share.fundKeepsCents,
        processorFromFundCents: share.processorFromFundCents,
    });

    if (!earning) {
        if (nothingLeft) return null;
        try {
            earning = await Earning.create({
                doctor: booking.doctor,
                booking: booking._id,
                type: 'booking',
                ...target,
                status: 'pending',
                availableAt: availableAtOf(booking),
                appointmentStart: booking.appointmentStart ?? null,
            });
            return earning;
        } catch (err) {
            if (!isDuplicateKey(err)) throw err;
            earning = await Earning.findOne({ booking: booking._id, type: 'booking' });
            if (!earning) throw err;
        }
    }

    // Not on a statement yet: the line itself follows the booking.
    if (earning.status === 'pending' || earning.status === 'void') {
        const availableAt = availableAtOf(booking);
        const start = booking.appointmentStart ?? null;
        if (nothingLeft) {
            if (earning.status === 'void') return earning;
            const voided = await Earning.findOneAndUpdate(
                { _id: earning._id, status: 'pending' },
                { $set: { status: 'void', voidedAt: now, note: cancelled ? 'Booking cancelled and refunded' : 'Refunded in full' } },
                { new: true }
            );
            if (voided) return voided;
            earning = (await Earning.findById(earning._id))!;
        } else {
            const unchanged =
                earning.status === 'pending' &&
                sameAmounts(earning, target) &&
                earning.availableAt?.getTime() === availableAt?.getTime() &&
                earning.appointmentStart?.getTime() === start?.getTime();
            if (unchanged) return earning;
            const updated = await Earning.findOneAndUpdate(
                { _id: earning._id, status: { $in: ['pending', 'void'] } },
                { $set: { ...target, status: 'pending', availableAt, appointmentStart: start }, $unset: { voidedAt: 1 } },
                { new: true }
            );
            if (updated) return updated;
            earning = (await Earning.findById(earning._id))!;
        }
    }

    // On a statement or paid: add an adjustment for whatever changed.
    const lines = await Earning.find({ booking: booking._id, status: { $ne: 'void' } }).lean();
    const sum = (k: 'grossCents' | 'processorFeeCents' | 'commissionCents' | 'amountCents') => lines.reduce((s, l) => s + (l[k] ?? 0), 0);
    const current = { grossCents: sum('grossCents'), processorFeeCents: sum('processorFeeCents'), commissionCents: sum('commissionCents'), amountCents: sum('amountCents') };
    if (sameAmounts(current, target)) return earning;
    try {
        await Earning.create({
            doctor: earning.doctor,
            booking: earning.booking,
            type: 'adjustment',
            // Keyed by the number of lines, so two syncs at once make one adjustment.
            key: `${String(booking._id)}:adj:${lines.length}`,
            grossCents: target.grossCents - current.grossCents,
            processorFeeCents: target.processorFeeCents - current.processorFeeCents,
            commissionRate: rate,
            commissionCents: target.commissionCents - current.commissionCents,
            amountCents: target.amountCents - current.amountCents,
            status: 'pending',
            availableAt: now,
            note: nothingLeft ? 'Booking cancelled after it was added to a payout' : 'Refund after it was added to a payout',
        });
    } catch (err) {
        if (!isDuplicateKey(err)) throw err;
    }
    if (nothingLeft) {
        await Earning.updateOne({ _id: earning._id, reversedAt: { $exists: false } }, { $set: { reversedAt: now } });
    }
    return Earning.findById(earning._id);
};

/** Ledger updates never block the booking itself: failures are logged and fixed by the monthly reconcile. */
export const syncEarningSafely = async (bookingId: unknown) => {
    try {
        await syncEarningForBooking(bookingId);
    } catch (err) {
        winston_logger.error(`earnings: sync failed for booking ${String(bookingId)}: ${(err as Error).message}`);
    }
};

/**
 * Creates any missing lines for bookings paid since earnings existed (they
 * have `confirmedAt`), e.g. if a sync failed. Bookings paid before this
 * feature are left alone; see scripts/backfillEarnings.ts.
 */
export const reconcileEarnings = async (now = new Date()) => {
    const known = await Earning.distinct('booking', { type: 'booking' });
    const missing = await Booking.find(
        { isPaid: true, status: { $ne: 'cancelled' }, confirmedAt: { $exists: true }, _id: { $nin: known } },
        { _id: 1 }
    ).lean();
    for (const b of missing) await syncEarningForBooking(b._id, now);
    return missing.length;
};

/**
 * Makes this month's statements once the payout day has arrived. Safe to run
 * every hour, on several servers at once, or days late: each doctor gets at
 * most one statement per month, and each earning goes on at most one.
 */
export const runPayoutCycle = async (now = new Date()) => {
    const period = periodOf(now);
    const cutoff = cutoffOf(period);
    if (now.getTime() < cutoff.getTime()) return { period, ran: false, reason: 'before payout day' as const, created: [] as string[] };
    if (await PayoutCycle.exists({ period })) return { period, ran: false, reason: 'already done' as const, created: [] as string[] };

    await reconcileEarnings(now);

    const ready = { status: 'pending' as const, availableAt: { $ne: null, $lte: cutoff } };
    const doctors = await Earning.distinct('doctor', ready);
    const created: string[] = [];
    let statementCount = 0;
    let totalCents = 0;

    for (const doctor of doctors) {
        const [sum] = await Earning.aggregate<{ amount: number }>([
            { $match: { doctor, ...ready } },
            { $group: { _id: null, amount: { $sum: '$amountCents' } } },
        ]);
        // Nothing owed (or only deductions): carry it to next month.
        if (!sum || sum.amount <= 0) continue;

        let payout;
        try {
            const res = await Payout.findOneAndUpdate(
                { doctor, period },
                { $setOnInsert: { doctor, period, cutoff, status: 'due', amountCents: 0, grossCents: 0, processorFeeCents: 0, commissionCents: 0, earningCount: 0 } },
                { upsert: true, new: true, includeResultMetadata: true }
            );
            payout = res.value!;
            if (res.lastErrorObject?.upserted) created.push(String(payout._id));
        } catch (err) {
            if (!isDuplicateKey(err)) throw err;
            payout = await Payout.findOne({ doctor, period });
        }
        if (!payout || payout.status === 'paid') continue;

        await Earning.updateMany({ doctor, ...ready }, { $set: { status: 'in_payout', payout: payout._id } });
        const [t] = await Earning.aggregate<{ amount: number; gross: number; processor: number; commission: number; n: number }>([
            { $match: { payout: payout._id } },
            {
                $group: {
                    _id: null,
                    amount: { $sum: '$amountCents' },
                    gross: { $sum: '$grossCents' },
                    processor: { $sum: { $ifNull: ['$processorFeeCents', 0] } },
                    commission: { $sum: '$commissionCents' },
                    n: { $sum: 1 },
                },
            },
        ]);
        await Payout.updateOne(
            { _id: payout._id },
            {
                $set: {
                    amountCents: t?.amount ?? 0,
                    grossCents: t?.gross ?? 0,
                    processorFeeCents: t?.processor ?? 0,
                    commissionCents: t?.commission ?? 0,
                    earningCount: t?.n ?? 0,
                },
            }
        );
        statementCount += 1;
        totalCents += t?.amount ?? 0;
    }

    try {
        await PayoutCycle.create({ period, cutoff, ranAt: now, statementCount, totalCents });
    } catch (err) {
        if (!isDuplicateKey(err)) throw err;
    }
    return { period, ran: true, reason: 'done' as const, created, statementCount, totalCents };
};

/** An admin has sent the money: close the statement and its earnings. */
export const markPayoutPaid = async ({
    payoutId,
    adminId,
    reference,
    accountSnapshot,
    now = new Date(),
}: {
    payoutId: string;
    adminId: string;
    reference: string;
    accountSnapshot?: Record<string, string | undefined>;
    now?: Date;
}) => {
    if (!mongoose.isValidObjectId(payoutId)) throw new PayoutError('Payout not found', 404);
    const payout = await Payout.findOneAndUpdate(
        { _id: payoutId, status: 'due' },
        { $set: { status: 'paid', paidAt: now, paidBy: adminId, reference: reference.trim(), accountSnapshot } },
        { new: true }
    );
    if (!payout) {
        const exists = await Payout.exists({ _id: payoutId });
        throw exists ? new PayoutError('This payout is already marked as paid', 409) : new PayoutError('Payout not found', 404);
    }
    await Earning.updateMany({ payout: payout._id, status: 'in_payout' }, { $set: { status: 'paid' } });
    return payout;
};

const asId = (id: string | mongoose.Types.ObjectId) => (typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id);

/** What a doctor sees at the top of their Earnings page. */
export const doctorEarningsSummary = async (doctorId: string | mongoose.Types.ObjectId, now = new Date()) => {
    const doctor = asId(doctorId);
    const next = nextPayoutDate(now);
    const cutoff = next; // statements on the payout day include earnings ready before it
    const [row] = await Earning.aggregate<{
        upcoming: number;
        nextPayout: number;
        later: number;
        onStatement: number;
        paid: number;
        gross: number;
        processor: number;
        commission: number;
        consultations: number;
    }>([
        { $match: { doctor, status: { $ne: 'void' } } },
        {
            $group: {
                _id: null,
                // Consultation not happened yet, or still in its hold.
                upcoming: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'pending'] }, { $or: [{ $eq: ['$availableAt', null] }, { $gt: ['$availableAt', now] }] }] }, '$amountCents', 0] } },
                // Will be on the next statement (ready by the next payout day).
                nextPayout: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'pending'] }, { $ne: ['$availableAt', null] }, { $lte: ['$availableAt', cutoff] }] }, '$amountCents', 0] } },
                later: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'pending'] }, { $or: [{ $eq: ['$availableAt', null] }, { $gt: ['$availableAt', cutoff] }] }] }, '$amountCents', 0] } },
                onStatement: { $sum: { $cond: [{ $eq: ['$status', 'in_payout'] }, '$amountCents', 0] } },
                paid: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, '$amountCents', 0] } },
                gross: { $sum: '$grossCents' },
                processor: { $sum: { $ifNull: ['$processorFeeCents', 0] } },
                commission: { $sum: '$commissionCents' },
                consultations: { $sum: { $cond: [{ $eq: ['$type', 'booking'] }, 1, 0] } },
            },
        },
    ]);
    const lastPaid = await Payout.findOne({ doctor, status: 'paid' }).sort({ paidAt: -1 }).lean();
    return {
        currency: PAYOUTS.currency,
        commissionRate: PAYOUTS.commissionRate,
        holdHours: PAYOUTS.holdHours,
        payoutDay: PAYOUTS.payoutDay,
        nextPayoutDate: next,
        upcomingCents: row?.upcoming ?? 0,
        nextPayoutCents: Math.max(row?.nextPayout ?? 0, 0),
        laterCents: row?.later ?? 0,
        onStatementCents: row?.onStatement ?? 0,
        paidCents: row?.paid ?? 0,
        lifetimeGrossCents: row?.gross ?? 0,
        lifetimeProcessorFeeCents: row?.processor ?? 0,
        lifetimeCommissionCents: row?.commission ?? 0,
        consultations: row?.consultations ?? 0,
        lastPayout: lastPaid ? { amountCents: lastPaid.amountCents, paidAt: lastPaid.paidAt, period: lastPaid.period } : null,
    };
};

const PAGE = 20;

export const doctorEarningsList = async (doctorId: string, page = 1) => {
    const doctor = asId(doctorId);
    const p = Math.max(1, Math.trunc(page) || 1);
    const [items, total] = await Promise.all([
        Earning.find({ doctor })
            .sort({ createdAt: -1 })
            .skip((p - 1) * PAGE)
            .limit(PAGE)
            .populate({ path: 'booking', select: 'user appointmentStart status cancelledBy refund.status refund.percent', populate: { path: 'user', select: 'name photo' } })
            .populate({ path: 'payout', select: 'period status paidAt' })
            .lean(),
        Earning.countDocuments({ doctor }),
    ]);
    return { items, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE)) };
};

export const doctorPayouts = (doctorId: string) =>
    Payout.find({ doctor: asId(doctorId) }).sort({ period: -1 }).select('-paidBy').lean();

export type EarningsRange = 'this_month' | 'last_month' | '3m' | '6m' | '12m' | 'all';
export const EARNINGS_RANGES: EarningsRange[] = ['this_month', 'last_month', '3m', '6m', '12m', 'all'];

/** [from, to) for a range, by consultation month (UTC). `all` has no lower bound. */
export const rangeBounds = (range: EarningsRange, now = new Date()) => {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    const month = (offset: number) => new Date(Date.UTC(y, m + offset, 1));
    switch (range) {
        case 'this_month':
            return { from: month(0), to: month(1) };
        case 'last_month':
            return { from: month(-1), to: month(0) };
        case '3m':
            return { from: month(-2), to: month(1) };
        case '6m':
            return { from: month(-5), to: month(1) };
        case '12m':
            return { from: month(-11), to: month(1) };
        default:
            return { from: null, to: month(1) };
    }
};

/**
 * Earnings accrued in a period, by consultation date (or the date it was
 * recorded, for consultations without a time), with a month-by-month series.
 */
export const doctorEarningsForRange = async (doctorId: string | mongoose.Types.ObjectId, range: EarningsRange, now = new Date()) => {
    const doctor = asId(doctorId);
    const { from, to } = rangeBounds(range, now);
    const when = { $ifNull: ['$appointmentStart', '$createdAt'] };
    const inRange = from
        ? { $and: [{ $gte: [when, from] }, { $lt: [when, to] }] }
        : { $lt: [when, to] };
    const rows = await Earning.aggregate<{
        _id: string;
        amount: number;
        gross: number;
        processor: number;
        commission: number;
        consultations: number;
        adjustments: number;
        paid: number;
    }>([
        { $match: { doctor, status: { $ne: 'void' } } },
        { $match: { $expr: inRange } },
        {
            $group: {
                _id: { $dateToString: { format: '%Y-%m', date: when } },
                amount: { $sum: '$amountCents' },
                gross: { $sum: '$grossCents' },
                processor: { $sum: { $ifNull: ['$processorFeeCents', 0] } },
                commission: { $sum: '$commissionCents' },
                consultations: { $sum: { $cond: [{ $eq: ['$type', 'booking'] }, 1, 0] } },
                adjustments: { $sum: { $cond: [{ $eq: ['$type', 'adjustment'] }, '$amountCents', 0] } },
                paid: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, '$amountCents', 0] } },
            },
        },
        { $sort: { _id: 1 } },
    ]);
    const total = rows.reduce(
        (t, r) => ({
            earnedCents: t.earnedCents + r.amount,
            grossCents: t.grossCents + r.gross,
            processorFeeCents: t.processorFeeCents + r.processor,
            commissionCents: t.commissionCents + r.commission,
            consultations: t.consultations + r.consultations,
            paidCents: t.paidCents + r.paid,
        }),
        { earnedCents: 0, grossCents: 0, processorFeeCents: 0, commissionCents: 0, consultations: 0, paidCents: 0 }
    );

    // A month for every month in the range (up to 12 for `all`), empty ones included.
    const months: { period: string; earnedCents: number; consultations: number }[] = [];
    const byPeriod = new Map(rows.map((r) => [r._id, r]));
    const start = from ?? (rows[0] ? new Date(`${rows[0]._id}-01T00:00:00Z`) : new Date(to.getTime() - 1));
    const first = range === 'all' ? new Date(Math.max(start.getTime(), Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - 12, 1))) : start;
    for (let d = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1)); d < to; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
        const period = periodOf(d);
        const r = byPeriod.get(period);
        months.push({ period, earnedCents: r?.amount ?? 0, consultations: r?.consultations ?? 0 });
    }
    return { range, from, to, currency: PAYOUTS.currency, ...total, outstandingCents: total.earnedCents - total.paidCents, months };
};

const money = (cents: number) => (cents / 100).toFixed(2);
const STATUS_LABEL: Record<string, string> = { pending: 'Not paid yet', in_payout: 'On a statement', paid: 'Paid', void: 'Cancelled' };

/**
 * The doctor's earnings in a period as CSV: one row per consultation or
 * adjustment, with the price, processing fee, commission and their share.
 * Amounts in USD. Cancelled (voided) lines are included so totals can be traced.
 */
export const doctorEarningsCsv = async (doctorId: string | mongoose.Types.ObjectId, range: EarningsRange, now = new Date()) => {
    const doctor = asId(doctorId);
    const { from, to } = rangeBounds(range, now);
    const when = { $ifNull: ['$appointmentStart', '$createdAt'] };
    const ids = await Earning.aggregate<{ _id: mongoose.Types.ObjectId }>([
        { $match: { doctor } },
        { $match: { $expr: from ? { $and: [{ $gte: [when, from] }, { $lt: [when, to] }] } : { $lt: [when, to] } } },
        { $project: { _id: 1 } },
    ]);
    const lines = await Earning.find({ _id: { $in: ids.map((i) => i._id) } })
        .sort({ appointmentStart: 1, createdAt: 1 })
        .populate({ path: 'booking', select: 'user status cancelledBy refund', populate: { path: 'user', select: 'name' } })
        .populate({ path: 'payout', select: 'period status' })
        .lean();

    const header = ['Consultation date (UTC)', 'Patient', 'Type', 'Your price (USD)', 'Payment processing (USD)', 'CareConnect commission (USD)', 'You earn (USD)', 'Status', 'Payout month', 'Cancellation / refund', 'Note'];
    const rows = lines.map((e: any) => {
        const b = e.booking;
        const cancel = b?.status === 'cancelled' ? `${b.cancelledBy === 'doctor' ? 'Doctor' : 'Patient'} cancelled${b.refund?.percent != null ? `, ${b.refund.percent}% refunded` : ''}` : '';
        const date = e.appointmentStart ?? e.createdAt;
        return [
            date ? new Date(date).toISOString().slice(0, 16).replace('T', ' ') : '',
            b?.user?.name ?? '',
            e.type === 'adjustment' ? 'Adjustment' : 'Consultation',
            money(e.grossCents ?? 0),
            money(e.processorFeeCents ?? 0),
            money(e.commissionCents ?? 0),
            money(e.amountCents ?? 0),
            STATUS_LABEL[e.status] ?? e.status,
            e.payout?.period ?? '',
            cancel,
            e.note ?? '',
        ];
    });
    const counted = lines.filter((e: any) => e.status !== 'void');
    const sum = (k: string) => counted.reduce((t: number, e: any) => t + (e[k] ?? 0), 0);
    rows.push(['Total (excluding cancelled)', '', '', money(sum('grossCents')), money(sum('processorFeeCents')), money(sum('commissionCents')), money(sum('amountCents')), '', '', '', '']);
    return toCsv(header, rows);
};
