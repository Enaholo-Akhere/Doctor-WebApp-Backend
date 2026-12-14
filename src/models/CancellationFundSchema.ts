import mongoose from 'mongoose';

/**
 * The Cancellation fee account: a ledger that mirrors the money set aside
 * from every booking's cancellation fee and what it has paid for. Amounts are
 * US cents; money in is positive, money out negative. The real money stays in
 * the Stripe / Flutterwave balances unless an admin moves it (`transfer`).
 *
 * - `fee_raised`     +fee when a booking is paid
 * - `fee_returned`   −fee when a refund gives the patient back the fee too
 * - `processor_fee`  −the processor's fee on a refunded payment that the booking's split could not cover
 * - `manual`         ± an admin correction, with a note
 * - `transfer`       − money an admin moved to the separate bank account
 *
 * `key` makes each entry happen once however often the code runs.
 */
export type FundEntryType = 'fee_raised' | 'fee_returned' | 'processor_fee' | 'manual' | 'transfer';

export interface FundEntryDoc {
    _id: mongoose.Types.ObjectId;
    key: string;
    type: FundEntryType;
    amountCents: number;
    booking?: mongoose.Types.ObjectId | null;
    refund?: mongoose.Types.ObjectId | null;
    note?: string;
    createdBy?: mongoose.Types.ObjectId | null;
    createdAt: Date;
}

const FundEntrySchema = new mongoose.Schema<FundEntryDoc>(
    {
        key: { type: String, required: true },
        type: { type: String, enum: ['fee_raised', 'fee_returned', 'processor_fee', 'manual', 'transfer'], required: true },
        amountCents: { type: Number, required: true },
        booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', default: null },
        refund: { type: mongoose.Schema.Types.ObjectId, ref: 'Refund', default: null },
        note: { type: String, maxLength: 300 },
        createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

FundEntrySchema.index({ key: 1 }, { unique: true });
FundEntrySchema.index({ createdAt: -1 });
FundEntrySchema.index({ booking: 1 });

export default mongoose.model<FundEntryDoc>('CancellationFundEntry', FundEntrySchema);
