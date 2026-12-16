import mongoose from 'mongoose';
import { CAMPAIGN_STATUSES, SUBSCRIBER_SOURCES } from 'config/marketing';

/** Who a campaign goes to: subscribed people matching every rule given. */
const SegmentSchema = new mongoose.Schema(
    {
        /** Any of these sources; empty means all. */
        sources: { type: [String], enum: SUBSCRIBER_SOURCES, default: [] },
        /** Has at least one of these tags; empty means no tag filter. */
        tagsAny: { type: [String], default: [] },
        /** Has none of these tags. */
        tagsNone: { type: [String], default: [] },
        /** Only people who joined on or after this date. */
        joinedAfter: { type: Date },
    },
    { _id: false },
);

const CampaignSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 120 },
        subject: { type: String, trim: true, maxlength: 200, default: '' },
        /** The grey preview line inbox apps show after the subject. */
        preheader: { type: String, trim: true, maxlength: 200, default: '' },
        fromName: { type: String, trim: true, maxlength: 80 },
        /** The message body, as sanitized HTML from the editor. */
        html: { type: String, default: '' },
        segment: { type: SegmentSchema, default: () => ({}) },
        status: { type: String, enum: CAMPAIGN_STATUSES, default: 'draft', index: true },
        scheduledAt: { type: Date, index: true },
        startedAt: { type: Date },
        sentAt: { type: Date },
        cancelledAt: { type: Date },
        createdBy: { type: mongoose.Types.ObjectId, ref: 'User' },
        stats: {
            recipients: { type: Number, default: 0 },
            sent: { type: Number, default: 0 },
            failed: { type: Number, default: 0 },
            opened: { type: Number, default: 0 },
            clicked: { type: Number, default: 0 },
            unsubscribed: { type: Number, default: 0 },
        },
    },
    { timestamps: true },
);

CampaignSchema.index({ createdAt: -1 });

export default mongoose.model('Campaign', CampaignSchema);
