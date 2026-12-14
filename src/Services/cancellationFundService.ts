import mongoose from 'mongoose';
import FundEntry, { FundEntryType } from 'models/CancellationFundSchema';

/**
 * The Cancellation fee account ledger (see models/CancellationFundSchema).
 * Entries are made by `syncFundForBooking`, which earningsService calls every
 * time a booking's money changes, so the account always matches the bookings.
 */

export class FundError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
        this.name = 'FundError';
        Object.setPrototypeOf(this, FundError.prototype);
    }
}

const isDuplicateKey = (err: unknown) => (err as { code?: number })?.code === 11000;

const createOnce = async (doc: Record<string, unknown>) => {
    try {
        await FundEntry.create(doc);
    } catch (err) {
        if (!isDuplicateKey(err)) throw err;
    }
};

/**
 * Makes a booking's entries match what it should hold:
 * - `feeCents` raised when it was paid
 * - minus the part of the fee given back by refunds
 * - minus the processor fee the booking's split could not cover (on refunds)
 */
export const syncFundForBooking = async ({
    bookingId,
    paid,
    feeCents,
    fundKeepsCents,
    processorFromFundCents,
}: {
    bookingId: mongoose.Types.ObjectId;
    paid: boolean;
    feeCents: number;
    fundKeepsCents: number;
    processorFromFundCents: number;
}) => {
    if (!paid) return;
    if (feeCents > 0) await createOnce({ key: `${bookingId}:fee_raised`, type: 'fee_raised', amountCents: feeCents, booking: bookingId });

    const targets: Partial<Record<FundEntryType, number>> = {
        fee_returned: -(feeCents - fundKeepsCents),
        processor_fee: -processorFromFundCents,
    };
    for (const [type, target] of Object.entries(targets) as [FundEntryType, number][]) {
        const rows = await FundEntry.find({ booking: bookingId, type }, { amountCents: 1 }).lean();
        const current = rows.reduce((s, r) => s + r.amountCents, 0);
        const delta = target - current;
        if (delta === 0) continue;
        // Keyed by how many entries exist, so two syncs at once still make one.
        await createOnce({
            key: `${bookingId}:${type}:${rows.length}`,
            type,
            amountCents: delta,
            booking: bookingId,
            note: type === 'fee_returned' ? (delta < 0 ? 'Fee returned with a refund' : 'Refund reversed') : delta < 0 ? 'Processor fee on a refunded payment' : 'Refund reversed',
        });
    }
};

/** An admin's correction or a transfer to the separate bank account. */
export const addManualFundEntry = async ({
    type,
    amountCents,
    note,
    adminId,
}: {
    type: 'manual' | 'transfer';
    amountCents: number;
    note: string;
    adminId?: string;
}) => {
    if (!Number.isInteger(amountCents) || amountCents === 0) throw new FundError('Enter an amount');
    if (Math.abs(amountCents) > 100_000_000) throw new FundError('That amount is too large');
    if (!note?.trim()) throw new FundError('Add a note explaining this entry');
    const amount = type === 'transfer' ? -Math.abs(amountCents) : amountCents;
    return FundEntry.create({
        key: `manual:${new mongoose.Types.ObjectId()}`,
        type,
        amountCents: amount,
        note: note.trim().slice(0, 300),
        createdBy: adminId && mongoose.isValidObjectId(adminId) ? adminId : null,
    });
};

const MONTHS = 12;

/** What the admin sees: totals, the last 12 months, and recent entries. */
export const fundSummary = async (now = new Date()) => {
    const [byType] = await FundEntry.aggregate<Record<string, number>>([
        {
            $group: {
                _id: null,
                balance: { $sum: '$amountCents' },
                raised: { $sum: { $cond: [{ $eq: ['$type', 'fee_raised'] }, '$amountCents', 0] } },
                returned: { $sum: { $cond: [{ $eq: ['$type', 'fee_returned'] }, '$amountCents', 0] } },
                processor: { $sum: { $cond: [{ $eq: ['$type', 'processor_fee'] }, '$amountCents', 0] } },
                manual: { $sum: { $cond: [{ $eq: ['$type', 'manual'] }, '$amountCents', 0] } },
                transferred: { $sum: { $cond: [{ $eq: ['$type', 'transfer'] }, '$amountCents', 0] } },
                bookings: { $sum: { $cond: [{ $eq: ['$type', 'fee_raised'] }, 1, 0] } },
            },
        },
    ]);

    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MONTHS - 1), 1));
    const rows = await FundEntry.aggregate<{ _id: string; in: number; out: number }>([
        { $match: { createdAt: { $gte: from } } },
        {
            $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                in: { $sum: { $cond: [{ $gt: ['$amountCents', 0] }, '$amountCents', 0] } },
                out: { $sum: { $cond: [{ $lt: ['$amountCents', 0] }, '$amountCents', 0] } },
            },
        },
    ]);
    const map = new Map(rows.map((r) => [r._id, r]));
    const months = Array.from({ length: MONTHS }, (_, i) => {
        const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + i, 1));
        const period = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        const r = map.get(period);
        return { period, inCents: r?.in ?? 0, outCents: Math.abs(r?.out ?? 0) };
    });

    return {
        currency: 'USD' as const,
        balanceCents: byType?.balance ?? 0,
        raisedCents: byType?.raised ?? 0,
        returnedCents: byType?.returned ?? 0,
        processorFeesCents: byType?.processor ?? 0,
        manualCents: byType?.manual ?? 0,
        transferredCents: byType?.transferred ?? 0,
        bookings: byType?.bookings ?? 0,
        months,
    };
};

const PAGE = 25;

export const fundEntries = async ({ page = 1, type }: { page?: number; type?: string }) => {
    const p = Math.max(1, Math.trunc(page) || 1);
    const filter: Record<string, unknown> = {};
    if (type && ['fee_raised', 'fee_returned', 'processor_fee', 'manual', 'transfer'].includes(type)) filter.type = type;
    const [items, total] = await Promise.all([
        FundEntry.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip((p - 1) * PAGE)
            .limit(PAGE)
            .populate({
                path: 'booking',
                select: 'user doctor appointmentStart',
                populate: [
                    { path: 'user', select: 'name' },
                    { path: 'doctor', select: 'name' },
                ],
            })
            .populate({ path: 'createdBy', select: 'name' })
            .lean(),
        FundEntry.countDocuments(filter),
    ]);
    return { items, total, page: p, pages: Math.max(1, Math.ceil(total / PAGE)) };
};
