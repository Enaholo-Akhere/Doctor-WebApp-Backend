import mongoose from 'mongoose';

/**
 * Admin-editable pricing (one document, `_id: 'pricing'`). A change applies
 * to checkouts started after it; every booking keeps the rate it was sold at.
 */
export interface PricingSettingsDoc {
    _id: string;
    /** Added on top of the doctor's price (0.10 = 10%). */
    cancellationFeeRate: number;
    updatedBy?: mongoose.Types.ObjectId | null;
    updatedAt?: Date;
    /** Every change, newest last: who changed it, when, from what. */
    history: { from: number; to: number; by: mongoose.Types.ObjectId | null; at: Date }[];
}

const PricingSettingsSchema = new mongoose.Schema<PricingSettingsDoc>(
    {
        _id: { type: String, required: true },
        cancellationFeeRate: { type: Number, required: true, min: 0, max: 1 },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        updatedAt: { type: Date },
        history: [
            {
                _id: false,
                from: { type: Number, required: true },
                to: { type: Number, required: true },
                by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
                at: { type: Date, required: true },
            },
        ],
    },
    { versionKey: false }
);

export default mongoose.model<PricingSettingsDoc>('PricingSettings', PricingSettingsSchema);
