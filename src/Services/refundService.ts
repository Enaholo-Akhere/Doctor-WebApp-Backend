import mongoose from 'mongoose';
import Booking from 'models/BookingSchema';
import Refund, { RefundDoc, RefundReason, RefundStatus } from 'models/RefundSchema';
import { REFUNDS } from 'config/refunds';
import { patientPaidUsdCents } from 'Services/pricingService';
import { syncEarningSafely } from 'Services/earningsService';
import { refundGateway } from 'Services/refundGateway';
import { bookingPaymentsOn } from 'config/payments';
import { notifyRefundUpdate } from 'Services/refundNotifications';
import { winston_logger } from '@utils/logger';

/**
 * Refunds: the policy (how much a cancellation gets back), issuing them
 * through Stripe / Flutterwave, retrying failures, and the admin tools.
 *
 * A refund counts against the booking's money as soon as it is created
 * (the doctor's share and the Cancellation fee account change at once); if an
 * admin gives up on a failed refund, it stops counting.
 */

export class RefundError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
        this.name = 'RefundError';
        Object.setPrototypeOf(this, RefundError.prototype);
    }
}

const HOUR = 3_600_000;

type BookingForRefund = {
    _id: mongoose.Types.ObjectId;
    user: mongoose.Types.ObjectId;
    doctor: mongoose.Types.ObjectId;
    isPaid?: boolean;
    status?: string;
    appointmentStart?: Date | null;
    needsReschedule?: boolean | null;
    paymentPlatform?: string;
    paymentDetail?: { amountPaid?: number; customerCurrency?: string } | null;
    pricing?: { patientPriceCents?: number; policyVersion?: string } | null;
    payment?: { paymentIntentId?: string; transactionId?: string } | null;
    ticketPrice?: string | number;
    sessionId?: string;
};

/** Decimal places of a currency (JPY 0, USD 2, KWD 3). */
const decimalsOf = (currency: string) => {
    try {
        return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
        return 2;
    }
};
const roundTo = (v: number, currency: string) => {
    const f = 10 ** decimalsOf(currency);
    return Math.round(v * f) / f;
};

/** What the patient paid, in their currency (falls back to USD). */
export const amountPaidOf = (b: BookingForRefund) => {
    const usd = patientPaidUsdCents(b) / 100;
    const amount = Number(b.paymentDetail?.amountPaid);
    const currency = (b.paymentDetail?.customerCurrency || 'USD').toUpperCase();
    return Number.isFinite(amount) && amount > 0 ? { amount, currency } : { amount: usd, currency: 'USD' };
};

export type RefundTier = 'full' | 'late' | 'none';

/**
 * What a patient would get back if they cancelled now. The single source of
 * truth for the policy: the cancel dialog, the cancel itself and the policy
 * page all use it.
 */
export const refundQuote = (b: BookingForRefund, now = new Date()) => {
    const paid = amountPaidOf(b);
    const quote = (tier: RefundTier, percent: number, reason: RefundReason | null, canCancel: boolean, message: string) => ({
        tier,
        percent,
        reason,
        canCancel,
        message,
        amount: roundTo((paid.amount * percent) / 100, paid.currency),
        paidAmount: paid.amount,
        currency: paid.currency,
        fullRefundUntil: b.appointmentStart && !b.needsReschedule ? new Date(b.appointmentStart.getTime() - REFUNDS.fullRefundHours * HOUR) : null,
    });

    if (!b.isPaid || b.status === 'cancelled') return quote('none', 0, null, false, 'This appointment is no longer active.');
    if (!b.appointmentStart || b.needsReschedule) return quote('full', 100, 'unscheduled', true, 'You will get a full refund.');
    const hours = (b.appointmentStart.getTime() - now.getTime()) / HOUR;
    if (hours <= 0) return quote('none', 0, null, false, 'This appointment has already started, so it can no longer be cancelled.');
    if (hours >= REFUNDS.fullRefundHours) return quote('full', 100, 'patient_early', true, 'You will get a full refund.');
    const late = REFUNDS.lateRefundPercent;
    return quote(
        late > 0 ? 'late' : 'none',
        late,
        'patient_late',
        true,
        late > 0
            ? `It is less than ${REFUNDS.fullRefundHours} hours before your appointment, so you will get ${late}% back.`
            : `It is less than ${REFUNDS.fullRefundHours} hours before your appointment, so this cancellation is not refunded.`
    );
};

/** Keeps the booking's refund summary (what patients and doctors see) in step with its refunds. */
const syncBookingSummary = async (bookingId: mongoose.Types.ObjectId, now = new Date()) => {
    const refunds = await Refund.find({ booking: bookingId }).sort({ createdAt: 1 }).lean();
    if (!refunds.length) return;
    const counting = refunds.filter((r) => r.status !== 'cancelled');
    const latest = refunds[refunds.length - 1];
    const status: RefundStatus = counting.length
        ? counting.some((r) => r.status === 'failed')
            ? 'failed'
            : counting.some((r) => r.status === 'pending' || r.status === 'processing')
              ? 'processing'
              : 'succeeded'
        : 'cancelled';
    await Booking.updateOne(
        { _id: bookingId },
        {
            $set: {
                'refund.status': status,
                'refund.percent': Math.min(counting.reduce((s, r) => s + r.percent, 0), 100),
                'refund.amount': counting.reduce((s, r) => s + r.amount, 0),
                'refund.currency': latest.currency,
                'refund.usdCents': counting.reduce((s, r) => s + r.usdCents, 0),
                'refund.reason': latest.reason,
                'refund.updatedAt': now,
            },
        }
    );
};

/**
 * Creates a refund and sends it. Idempotent by `key`: calling again returns
 * the refund already made. A 0% refund records the decision without one.
 */
export const issueRefund = async ({
    bookingId,
    percent,
    reason,
    initiatedBy,
    key,
    note,
    now = new Date(),
}: {
    bookingId: unknown;
    percent: number;
    reason: RefundReason;
    initiatedBy: { role: 'patient' | 'doctor' | 'admin' | 'system'; id?: string | null };
    key: string;
    note?: string;
    now?: Date;
}): Promise<RefundDoc | null> => {
    const b = (await Booking.findById(bookingId).lean()) as BookingForRefund | null;
    if (!b) throw new RefundError('Booking not found', 404);
    if (!b.isPaid) throw new RefundError('This booking was never paid, so there is nothing to refund.');
    const pct = Math.min(Math.max(Math.round(percent * 100) / 100, 0), 100);

    if (pct === 0) {
        // Recorded so the ledger knows the doctor keeps their share of this cancellation.
        await Booking.updateOne(
            { _id: b._id, 'refund.percent': { $exists: false } },
            { $set: { refund: { status: 'succeeded', percent: 0, amount: 0, currency: amountPaidOf(b).currency, usdCents: 0, reason, updatedAt: now } } }
        );
        await syncEarningSafely(b._id);
        return null;
    }

    const existing = await Refund.findOne({ key });
    if (existing) return existing;

    const paid = amountPaidOf(b);
    const paidUsd = patientPaidUsdCents(b);
    const already = await Refund.find({ booking: b._id, status: { $ne: 'cancelled' } }, { usdCents: 1, percent: 1 }).lean();
    const alreadyPct = already.reduce((s, r) => s + r.percent, 0);
    if (alreadyPct + pct > 100.0001) {
        throw new RefundError(`Only ${Math.max(100 - alreadyPct, 0)}% of this payment is left to refund.`, 409);
    }
    const full = pct === 100 && already.length === 0;
    const amount = full ? paid.amount : roundTo((paid.amount * pct) / 100, paid.currency);
    const usdCents = full ? paidUsd : Math.min(Math.round((paidUsd * pct) / 100), paidUsd - already.reduce((s, r) => s + r.usdCents, 0));

    let refund: RefundDoc;
    try {
        refund = await Refund.create({
            key,
            booking: b._id,
            user: b.user,
            doctor: b.doctor,
            provider: b.paymentPlatform === 'flw' ? 'flw' : 'stp',
            reason,
            percent: pct,
            amount,
            currency: paid.currency,
            usdCents,
            full,
            status: 'pending',
            note: note?.trim().slice(0, 300) || undefined,
            initiatedBy: { role: initiatedBy.role, id: initiatedBy.id && mongoose.isValidObjectId(initiatedBy.id) ? initiatedBy.id : null },
            policyVersion: b.pricing?.policyVersion,
        });
    } catch (err) {
        if ((err as { code?: number })?.code === 11000) return Refund.findOne({ key });
        throw err;
    }

    await syncBookingSummary(b._id, now);
    // The money is committed now: the doctor's share and the fee account follow.
    await syncEarningSafely(b._id);
    return processRefund(refund._id, now);
};

/** Backoff for automatic retries: 1 h, 2 h, 4 h, 8 h, 16 h. */
const nextAttempt = (attempts: number, now: Date) =>
    attempts >= REFUNDS.maxAutoAttempts ? null : new Date(now.getTime() + 2 ** Math.max(attempts - 1, 0) * HOUR);

/** Sends one refund to its processor. Only one caller can send it at a time. */
export const processRefund = async (refundId: unknown, now = new Date()): Promise<RefundDoc | null> => {
    // Payments paused: keep the refund and try again in an hour, without using up an attempt.
    if (!bookingPaymentsOn()) {
        await Refund.updateOne(
            { _id: refundId, status: { $in: ['pending', 'failed'] } },
            { $set: { lastError: 'Held: payments are paused', nextAttemptAt: new Date(now.getTime() + HOUR) } }
        );
        return Refund.findById(refundId);
    }
    const claimed = await Refund.findOneAndUpdate(
        { _id: refundId, status: { $in: ['pending', 'failed'] } },
        { $set: { status: 'processing', nextAttemptAt: null }, $inc: { attempts: 1 } },
        { new: true }
    );
    if (!claimed) return Refund.findById(refundId);

    const b = (await Booking.findById(claimed.booking).lean()) as BookingForRefund | null;
    const result = b
        ? await refundGateway().refund({
              refundId: String(claimed._id),
              bookingId: String(claimed.booking),
              provider: claimed.provider,
              full: claimed.full,
              amount: claimed.amount,
              currency: claimed.currency,
              sessionId: b.sessionId,
              paymentIntentId: b.payment?.paymentIntentId,
              transactionId: b.payment?.transactionId,
              attempt: claimed.attempts - 1,
          })
        : { status: 'failed' as const, error: 'Booking not found' };

    // Remember payment ids we had to look up, for next time.
    if (b && ('paymentIntentId' in result || 'transactionId' in result)) {
        const set: Record<string, string> = {};
        if (result.paymentIntentId && !b.payment?.paymentIntentId) set['payment.paymentIntentId'] = result.paymentIntentId;
        if (result.transactionId && !b.payment?.transactionId) set['payment.transactionId'] = result.transactionId;
        if (Object.keys(set).length) await Booking.updateOne({ _id: b._id }, { $set: set });
    }

    const update: Record<string, unknown> =
        result.status === 'failed'
            ? { status: 'failed', lastError: result.error, nextAttemptAt: nextAttempt(claimed.attempts, now) }
            : {
                  status: result.status,
                  providerRefundId: result.providerRefundId ?? claimed.providerRefundId,
                  lastError: undefined,
                  ...(result.status === 'succeeded' ? { succeededAt: now } : {}),
              };
    const saved = await Refund.findOneAndUpdate({ _id: claimed._id, status: 'processing' }, { $set: update }, { new: true });
    if (result.status === 'failed') winston_logger.error(`refund ${String(claimed._id)} failed: ${result.error}`);
    await syncBookingSummary(claimed.booking, now);
    // Tell the patient once, when the refund is on its way.
    if (saved && result.status !== 'failed') {
        const first = await Refund.updateOne({ _id: saved._id, notifiedAt: { $exists: false } }, { $set: { notifiedAt: now } });
        if (first.modifiedCount) void notifyRefundUpdate(saved._id);
    }
    return saved ?? Refund.findById(claimed._id);
};

/** A processor told us (webhook) or we asked: a refund in progress finished. */
export const applyProviderRefundStatus = async (providerRefundId: string, status: 'succeeded' | 'failed' | 'processing', error?: string, now = new Date()) => {
    if (status === 'processing') return null;
    const refund = await Refund.findOneAndUpdate(
        { providerRefundId, status: 'processing' },
        {
            $set:
                status === 'succeeded'
                    ? { status, succeededAt: now }
                    : { status, lastError: error || 'The payment processor could not complete the refund', nextAttemptAt: null },
        },
        { new: true }
    );
    if (!refund) return null;
    await syncBookingSummary(refund.booking, now);
    if (status === 'failed') winston_logger.error(`refund ${String(refund._id)} failed at the processor`);
    return refund;
};

/**
 * Hourly: resend failed refunds that are due, and ask the processor about
 * refunds still in progress. A refund stuck mid-send (server restarted) is
 * retried; retries first look for a refund the earlier try made.
 */
export const runRefundJob = async (now = new Date()) => {
    if (!bookingPaymentsOn()) return { retried: 0, checked: 0 };
    const due = await Refund.find({ status: { $in: ['pending', 'failed'] }, nextAttemptAt: { $ne: null, $lte: now } }, { _id: 1 }).lean();
    const orphaned = await Refund.find({ status: 'pending', createdAt: { $lte: new Date(now.getTime() - 10 * 60_000) } }, { _id: 1 }).lean();
    for (const r of [...due, ...orphaned]) await processRefund(r._id, now);

    const stuck = await Refund.find(
        { status: 'processing', updatedAt: { $lte: new Date(now.getTime() - 30 * 60_000) } },
        { _id: 1, provider: 1, providerRefundId: 1 }
    ).lean();
    for (const r of stuck) {
        if (r.providerRefundId) {
            const res = await refundGateway().check(r.provider, r.providerRefundId);
            await applyProviderRefundStatus(r.providerRefundId, res.status, res.error, now);
        } else {
            // Never reached the processor: let the next run retry it.
            await Refund.updateOne({ _id: r._id, status: 'processing', providerRefundId: { $exists: false } }, { $set: { status: 'failed', lastError: 'Interrupted, will retry', nextAttemptAt: now } });
        }
    }
    return { retried: due.length + orphaned.length, checked: stuck.length };
};

// ── Admin ───────────────────────────────────────────────────────────────

export const adminRetryRefund = async (id: string, now = new Date()) => {
    if (!mongoose.isValidObjectId(id)) throw new RefundError('Refund not found', 404);
    const refund = await Refund.findById(id);
    if (!refund) throw new RefundError('Refund not found', 404);
    if (refund.status !== 'failed' && refund.status !== 'pending') throw new RefundError('Only a failed refund can be retried.', 409);
    return processRefund(refund._id, now);
};

/** Give up on a failed refund (e.g. the patient was paid back another way). It stops counting. */
/**
 * An admin stops a failed refund, in one of two ways:
 * - `settled`: the patient was refunded another way (e.g. bank transfer). The refund
 *   counts as done, so the doctor's and CareConnect's shares stay reduced.
 * - otherwise: the refund is no longer owed. It is cancelled and the shares are restored.
 */
export const adminCancelRefund = async ({ id, note, settled = false, now = new Date() }: { id: string; note: string; settled?: boolean; now?: Date }) => {
    if (!mongoose.isValidObjectId(id)) throw new RefundError('Refund not found', 404);
    if (!note?.trim()) throw new RefundError('Add a note explaining why');
    const refund = await Refund.findOneAndUpdate(
        { _id: id, status: 'failed' },
        {
            $set: settled
                ? { status: 'succeeded', succeededAt: now, providerRefundId: 'settled_outside', lastError: null, note: `Refunded another way: ${note.trim()}`.slice(0, 300), nextAttemptAt: null }
                : { status: 'cancelled', note: note.trim().slice(0, 300), nextAttemptAt: null },
        },
        { new: true }
    );
    if (!refund) {
        const exists = await Refund.exists({ _id: id });
        throw exists ? new RefundError('Only a failed refund can be stopped.', 409) : new RefundError('Refund not found', 404);
    }
    await syncBookingSummary(refund.booking, now);
    await syncEarningSafely(refund.booking);
    return refund;
};

/** An admin refunds part or all of any paid booking (complaints, no-show doctors, goodwill). */
export const adminRefundBooking = async ({
    bookingId,
    percent,
    note,
    adminId,
    now = new Date(),
}: {
    bookingId: string;
    percent: number;
    note: string;
    adminId: string;
    now?: Date;
}) => {
    if (!mongoose.isValidObjectId(bookingId)) throw new RefundError('Booking not found', 404);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) throw new RefundError('Choose how much to refund (1–100%)');
    if (!note?.trim()) throw new RefundError('Add a reason for the refund');
    const count = await Refund.countDocuments({ booking: bookingId });
    return issueRefund({
        bookingId,
        percent,
        reason: 'admin',
        note,
        initiatedBy: { role: 'admin', id: adminId },
        key: `${bookingId}:admin:${count}`,
        now,
    });
};

const PAGE = 20;
const STATUSES: RefundStatus[] = ['pending', 'processing', 'succeeded', 'failed', 'cancelled'];

export const adminListRefunds = async ({ status, page = 1 }: { status?: string; page?: number }) => {
    const p = Math.max(1, Math.trunc(page) || 1);
    const filter: Record<string, unknown> = {};
    if (status && STATUSES.includes(status as RefundStatus)) filter.status = status;
    const [items, total] = await Promise.all([
        Refund.find(filter)
            .sort({ createdAt: -1 })
            .skip((p - 1) * PAGE)
            .limit(PAGE)
            .populate({ path: 'user', select: 'name email photo' })
            .populate({ path: 'doctor', select: 'name photo specialization' })
            .populate({ path: 'booking', select: 'appointmentStart cancelledAt cancelledBy status' })
            .lean(),
        Refund.countDocuments(filter),
    ]);
    return { items, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE)) };
};

export const adminRefundSummary = async () => {
    const rows = await Refund.aggregate<{ _id: RefundStatus; n: number; usd: number }>([
        { $group: { _id: '$status', n: { $sum: 1 }, usd: { $sum: '$usdCents' } } },
    ]);
    const by = Object.fromEntries(STATUSES.map((s) => [s, { count: 0, usdCents: 0 }])) as Record<RefundStatus, { count: number; usdCents: number }>;
    for (const r of rows) by[r._id] = { count: r.n, usdCents: r.usd };
    return { byStatus: by, needsAttention: by.failed.count };
};

/** Paid bookings an admin can refund, searched by patient or doctor name or the booking reference. */
export const adminFindBookings = async (q: string) => {
    const query = String(q ?? '').trim();
    if (query.length < 2) return [];
    const ref = query.replace(/^#/, '').toLowerCase();
    const bookings = await Booking.find({ isPaid: true })
        .sort({ createdAt: -1 })
        .limit(400)
        .populate({ path: 'user', select: 'name email' })
        .populate({ path: 'doctor', select: 'name' })
        .lean();
    const needle = query.toLowerCase();
    return bookings
        .filter((b: any) => String(b._id).toLowerCase().endsWith(ref) || b.user?.name?.toLowerCase().includes(needle) || b.user?.email?.toLowerCase().includes(needle) || b.doctor?.name?.toLowerCase().includes(needle))
        .slice(0, 20)
        .map((b: any) => {
            const paid = amountPaidOf(b);
            return {
                _id: b._id,
                ref: String(b._id).slice(-8).toUpperCase(),
                patient: b.user ? { name: b.user.name, email: b.user.email } : null,
                doctor: b.doctor ? { name: b.doctor.name } : null,
                appointmentStart: b.appointmentStart ?? null,
                status: b.status,
                paidAmount: paid.amount,
                currency: paid.currency,
                refundedPercent: b.refund?.status === 'cancelled' ? 0 : (b.refund?.percent ?? 0),
            };
        });
};
