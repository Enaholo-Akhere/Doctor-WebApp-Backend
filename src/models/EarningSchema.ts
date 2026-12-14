import mongoose from 'mongoose';

/**
 * One line in a doctor's earnings ledger. Amounts are integer US cents.
 *
 * - `booking`: one per paid booking: the fee, CareConnect's commission and the doctor's share.
 * - `adjustment`: a correction when a booking that is already on a statement
 *   changes (cancelled, refunded); a negative one is deducted from the next payout.
 *
 * The split: doctor = (kept price − processor fee) × (1 − commission). The
 * cancellation fee never enters it (see the Cancellation fee account).
 *
 * Status:
 * - `pending`: not paid out yet. Ready for the next payout once `availableAt`
 *   has passed (consultation ended + hold). No `availableAt` means the
 *   consultation has no time yet.
 * - `in_payout`: on a statement (`payout`), waiting for the transfer.
 * - `paid`: the doctor has been paid.
 * - `void`: cancelled before it was paid out; never paid.
 */
export interface EarningDoc {
    _id: mongoose.Types.ObjectId;
    doctor: mongoose.Types.ObjectId;
    booking?: mongoose.Types.ObjectId;
    type: 'booking' | 'adjustment';
    /** The doctor's price that was kept (after refunds and the cancellation fee). */
    grossCents: number;
    /** The payment processor's fee, taken before the split. */
    processorFeeCents: number;
    commissionRate: number;
    commissionCents: number;
    amountCents: number;
    status: 'pending' | 'in_payout' | 'paid' | 'void';
    availableAt?: Date | null;
    appointmentStart?: Date | null;
    payout?: mongoose.Types.ObjectId | null;
    note?: string;
    voidedAt?: Date;
    /** On a booking line that was paid out and then cancelled: when its negative adjustment was made. */
    reversedAt?: Date;
    /** Makes each adjustment happen once. */
    key?: string;
    createdAt: Date;
    updatedAt: Date;
}

const EarningSchema = new mongoose.Schema<EarningDoc>(
    {
        doctor: { type: mongoose.Schema.Types.ObjectId, ref: 'Doctor', required: true },
        booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
        type: { type: String, enum: ['booking', 'adjustment'], required: true },
        grossCents: { type: Number, required: true, default: 0 },
        processorFeeCents: { type: Number, required: true, default: 0 },
        commissionRate: { type: Number, required: true, default: 0 },
        commissionCents: { type: Number, required: true, default: 0 },
        amountCents: { type: Number, required: true },
        status: { type: String, enum: ['pending', 'in_payout', 'paid', 'void'], default: 'pending', required: true },
        availableAt: { type: Date, default: null },
        appointmentStart: { type: Date, default: null },
        payout: { type: mongoose.Schema.Types.ObjectId, ref: 'Payout', default: null },
        note: { type: String, maxLength: 300 },
        voidedAt: { type: Date },
        reversedAt: { type: Date },
        key: { type: String },
    },
    { timestamps: true }
);

// Exactly one booking line per booking, however many times payment is confirmed.
EarningSchema.index({ booking: 1 }, { unique: true, partialFilterExpression: { type: 'booking' } });
EarningSchema.index({ doctor: 1, status: 1, availableAt: 1 });
EarningSchema.index({ payout: 1 });
EarningSchema.index({ key: 1 }, { unique: true, partialFilterExpression: { key: { $type: 'string' } } });
EarningSchema.index({ doctor: 1, appointmentStart: 1 });

export default mongoose.model<EarningDoc>('Earning', EarningSchema);
