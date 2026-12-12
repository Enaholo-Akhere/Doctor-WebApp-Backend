import mongoose from 'mongoose';
import Booking from 'models/BookingSchema';
import Earning, { EarningDoc } from 'models/EarningSchema';
import Payout, { PayoutCycle } from 'models/PayoutSchema';
import { PAYOUTS } from 'config/payouts';
import { winston_logger } from '@utils/logger';

/**
 * The doctor earnings ledger and the monthly payout cycle.
 *
 * Money rules (see config/payouts.ts):
 * - The doctor's price is in USD. Each paid booking earns the doctor
 *   price × (1 − commission); CareConnect keeps the commission and pays the
 *   payment processors' fees out of it.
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

/** Splits a fee into CareConnect's commission and the doctor's share. */
export const splitFee = (grossCents: number, rate = PAYOUTS.commissionRate) => {
    const commissionCents = Math.round(grossCents * rate);
    return { grossCents, commissionRate: rate, commissionCents, amountCents: grossCents - commissionCents };
};

type BookingLike = {
    _id: mongoose.Types.ObjectId;
    doctor: mongoose.Types.ObjectId;
    ticketPrice?: string | number;
    paymentDetail?: { baseAmount?: number } | null;
    appointmentStart?: Date | null;
    appointmentEnd?: Date | null;
    needsReschedule?: boolean | null;
    isPaid?: boolean;
    status?: string;
};

/** The fee in USD cents: the base price stored at payment, or the booking's price. */
export const grossCentsOf = (b: BookingLike) => {
    const base = Number(b.paymentDetail?.baseAmount);
    if (Number.isFinite(base) && base > 0) return toCents(base);
    const price = Number(b.ticketPrice);
    return Number.isFinite(price) && price > 0 ? toCents(price) : 0;
};

/** When the earning may be paid: consultation end + hold. Null while it has no time. */
export const availableAtOf = (b: BookingLike) => {
    if (!b.appointmentStart || b.needsReschedule) return null;
    const end = b.appointmentEnd ?? b.appointmentStart;
    return new Date(end.getTime() + PAYOUTS.holdHours * HOUR);
};

const isDuplicateKey = (err: unknown) => (err as { code?: number })?.code === 11000;

/**
 * Makes the ledger match a booking. Safe to call any number of times:
 * - paid and active: the booking line exists, and its ready date follows the appointment
 * - cancelled before payout: the line is voided
 * - cancelled after it went onto a statement: a negative adjustment, taken off the next payout
 */
export const syncEarningForBooking = async (bookingId: unknown, now = new Date()): Promise<EarningDoc | null> => {
    const booking = (await Booking.findById(bookingId).lean()) as BookingLike | null;
    if (!booking || !booking.isPaid) return null;
    const cancelled = booking.status === 'cancelled';

    let earning = await Earning.findOne({ booking: booking._id, type: 'booking' });

    if (!earning) {
        if (cancelled) return null;
        try {
            earning = await Earning.create({
                doctor: booking.doctor,
                booking: booking._id,
                type: 'booking',
                ...splitFee(grossCentsOf(booking)),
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

    if (!cancelled) {
        if (earning.status !== 'pending') return earning;
        const availableAt = availableAtOf(booking);
        const start = booking.appointmentStart ?? null;
        if (earning.availableAt?.getTime() !== availableAt?.getTime() || earning.appointmentStart?.getTime() !== start?.getTime()) {
            return Earning.findOneAndUpdate(
                { _id: earning._id, status: 'pending' },
                { $set: { availableAt, appointmentStart: start } },
                { new: true }
            );
        }
        return earning;
    }

    // Cancelled.
    if (earning.status === 'void') return earning;
    if (earning.status === 'pending') {
        const voided = await Earning.findOneAndUpdate(
            { _id: earning._id, status: 'pending' },
            { $set: { status: 'void', voidedAt: now, note: 'Booking cancelled' } },
            { new: true }
        );
        if (voided) return voided;
        // It went onto a statement in the meantime: fall through to a reversal.
        earning = (await Earning.findById(earning._id))!;
    }

    // Already on a statement or paid: claim the reversal once, then add a negative line.
    const claimed = await Earning.findOneAndUpdate(
        { _id: earning._id, reversedAt: { $exists: false } },
        { $set: { reversedAt: now } },
        { new: true }
    );
    if (!claimed) return earning;
    await Earning.create({
        doctor: earning.doctor,
        booking: earning.booking,
        type: 'adjustment',
        grossCents: -earning.grossCents,
        commissionRate: earning.commissionRate,
        commissionCents: -earning.commissionCents,
        amountCents: -earning.amountCents,
        status: 'pending',
        availableAt: now,
        note: 'Booking cancelled after it was added to a payout',
    });
    return claimed;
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
                { $setOnInsert: { doctor, period, cutoff, status: 'due', amountCents: 0, grossCents: 0, commissionCents: 0, earningCount: 0 } },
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
        const [t] = await Earning.aggregate<{ amount: number; gross: number; commission: number; n: number }>([
            { $match: { payout: payout._id } },
            { $group: { _id: null, amount: { $sum: '$amountCents' }, gross: { $sum: '$grossCents' }, commission: { $sum: '$commissionCents' }, n: { $sum: 1 } } },
        ]);
        await Payout.updateOne(
            { _id: payout._id },
            { $set: { amountCents: t?.amount ?? 0, grossCents: t?.gross ?? 0, commissionCents: t?.commission ?? 0, earningCount: t?.n ?? 0 } }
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
            .populate({ path: 'booking', select: 'user appointmentStart status', populate: { path: 'user', select: 'name photo' } })
            .populate({ path: 'payout', select: 'period status paidAt' })
            .lean(),
        Earning.countDocuments({ doctor }),
    ]);
    return { items, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE)) };
};

export const doctorPayouts = (doctorId: string) =>
    Payout.find({ doctor: asId(doctorId) }).sort({ period: -1 }).select('-paidBy').lean();
