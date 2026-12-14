import mongoose from 'mongoose';

/**
 * A doctor's monthly payout statement. Made on the payout day from every
 * earning that was ready by the cutoff; an admin then pays it and marks it paid.
 */
export interface PayoutDoc {
    _id: mongoose.Types.ObjectId;
    doctor: mongoose.Types.ObjectId;
    /** Month it is paid in, "YYYY-MM". */
    period: string;
    /** Earnings ready before this instant are on the statement. */
    cutoff: Date;
    amountCents: number;
    grossCents: number;
    processorFeeCents: number;
    commissionCents: number;
    earningCount: number;
    status: 'due' | 'paid';
    paidAt?: Date;
    paidBy?: mongoose.Types.ObjectId;
    reference?: string;
    /** Masked copy of the payout account at the time it was paid. */
    accountSnapshot?: { country?: string; currency?: string; bankName?: string; accountName?: string; accountLast4?: string };
    createdAt: Date;
    updatedAt: Date;
}

const PayoutSchema = new mongoose.Schema<PayoutDoc>(
    {
        doctor: { type: mongoose.Schema.Types.ObjectId, ref: 'Doctor', required: true },
        period: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
        cutoff: { type: Date, required: true },
        amountCents: { type: Number, required: true, default: 0 },
        grossCents: { type: Number, required: true, default: 0 },
        processorFeeCents: { type: Number, required: true, default: 0 },
        commissionCents: { type: Number, required: true, default: 0 },
        earningCount: { type: Number, required: true, default: 0 },
        status: { type: String, enum: ['due', 'paid'], default: 'due', required: true },
        paidAt: { type: Date },
        paidBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        reference: { type: String, maxLength: 120 },
        accountSnapshot: {
            country: String,
            currency: String,
            bankName: String,
            accountName: String,
            accountLast4: String,
        },
    },
    { timestamps: true }
);

// One statement per doctor per month, however often the monthly job runs.
PayoutSchema.index({ doctor: 1, period: 1 }, { unique: true });
PayoutSchema.index({ period: 1, status: 1 });

export default mongoose.model<PayoutDoc>('Payout', PayoutSchema);

/** Records that a month's statements were made (so a missed day is caught up, and never run twice). */
export interface PayoutCycleDoc {
    period: string;
    cutoff: Date;
    ranAt: Date;
    statementCount: number;
    totalCents: number;
}

const PayoutCycleSchema = new mongoose.Schema<PayoutCycleDoc>({
    period: { type: String, required: true, unique: true },
    cutoff: { type: Date, required: true },
    ranAt: { type: Date, required: true },
    statementCount: { type: Number, default: 0 },
    totalCents: { type: Number, default: 0 },
});

export const PayoutCycle = mongoose.model<PayoutCycleDoc>('PayoutCycle', PayoutCycleSchema);
