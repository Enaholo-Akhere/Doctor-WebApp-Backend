import mongoose from 'mongoose';

export type RefundStatus = 'pending' | 'processing' | 'succeeded' | 'failed' | 'cancelled';
export type RefundReason = 'patient_early' | 'patient_late' | 'doctor_cancelled' | 'unscheduled' | 'admin';

/**
 * One refund of (part of) a booking's payment, back to the card or account
 * the patient paid with, in the currency they paid.
 *
 * Status: `pending` → `processing` (sent to Stripe / Flutterwave, waiting for
 * them) → `succeeded`, or `failed` (retried by the hourly job and from the
 * admin Refunds page). An admin can `cancelled` a failed refund to give up on it.
 *
 * `key` makes each refund happen once: one cancellation refund per booking.
 */
export interface RefundDoc {
    _id: mongoose.Types.ObjectId;
    key: string;
    booking: mongoose.Types.ObjectId;
    user: mongoose.Types.ObjectId;
    doctor: mongoose.Types.ObjectId;
    provider: 'stp' | 'flw';
    reason: RefundReason;
    /** Share of what the patient paid (0–100). */
    percent: number;
    /** In the currency the patient paid (major units, e.g. 27.5). */
    amount: number;
    currency: string;
    /** The same amount in US cents, for the ledgers. */
    usdCents: number;
    /** True when the whole payment is returned (the processor refunds the charge in full). */
    full: boolean;
    status: RefundStatus;
    providerRefundId?: string;
    attempts: number;
    lastError?: string;
    note?: string;
    initiatedBy: { role: 'patient' | 'doctor' | 'admin' | 'system'; id?: mongoose.Types.ObjectId | null };
    policyVersion?: string;
    succeededAt?: Date;
    /** When the patient was told the refund is on its way. */
    notifiedAt?: Date;
    nextAttemptAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

const RefundSchema = new mongoose.Schema<RefundDoc>(
    {
        key: { type: String, required: true },
        booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        doctor: { type: mongoose.Schema.Types.ObjectId, ref: 'Doctor', required: true },
        provider: { type: String, enum: ['stp', 'flw'], required: true },
        reason: { type: String, enum: ['patient_early', 'patient_late', 'doctor_cancelled', 'unscheduled', 'admin'], required: true },
        percent: { type: Number, required: true, min: 0, max: 100 },
        amount: { type: Number, required: true, min: 0 },
        currency: { type: String, required: true },
        usdCents: { type: Number, required: true, min: 0 },
        full: { type: Boolean, default: false },
        status: { type: String, enum: ['pending', 'processing', 'succeeded', 'failed', 'cancelled'], default: 'pending', required: true },
        providerRefundId: { type: String },
        attempts: { type: Number, default: 0 },
        lastError: { type: String, maxLength: 500 },
        note: { type: String, maxLength: 300 },
        initiatedBy: {
            role: { type: String, enum: ['patient', 'doctor', 'admin', 'system'], required: true },
            id: { type: mongoose.Schema.Types.ObjectId, default: null },
        },
        policyVersion: { type: String },
        succeededAt: { type: Date },
        notifiedAt: { type: Date },
        nextAttemptAt: { type: Date, default: null },
    },
    { timestamps: true }
);

RefundSchema.index({ key: 1 }, { unique: true });
RefundSchema.index({ booking: 1 });
RefundSchema.index({ status: 1, nextAttemptAt: 1 });
RefundSchema.index({ createdAt: -1 });

export default mongoose.model<RefundDoc>('Refund', RefundSchema);
