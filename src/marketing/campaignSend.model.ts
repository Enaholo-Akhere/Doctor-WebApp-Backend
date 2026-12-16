import mongoose from 'mongoose';

/**
 * One campaign email to one person. The list is fixed when sending starts, so
 * people who join later don't get a half-sent campaign.
 */
const CampaignSendSchema = new mongoose.Schema(
    {
        campaign: { type: mongoose.Types.ObjectId, ref: 'Campaign', required: true },
        subscriber: { type: mongoose.Types.ObjectId, ref: 'Subscriber', required: true },
        email: { type: String, required: true },
        /** "sending" briefly while one job run holds it, so two runs never send it twice. */
        status: { type: String, enum: ['queued', 'sending', 'sent', 'failed', 'skipped', 'cancelled'], default: 'queued' },
        sentAt: { type: Date, index: true },
        openedAt: { type: Date },
        clickedAt: { type: Date },
        clicks: { type: Number, default: 0 },
        unsubscribedAt: { type: Date },
        error: { type: String, maxlength: 500 },
    },
    { timestamps: true },
);

CampaignSendSchema.index({ campaign: 1, subscriber: 1 }, { unique: true });
CampaignSendSchema.index({ campaign: 1, status: 1 });

export default mongoose.model('CampaignSend', CampaignSendSchema);
