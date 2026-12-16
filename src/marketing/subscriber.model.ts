import crypto from 'crypto';
import mongoose from 'mongoose';
import { SUBSCRIBER_SOURCES, SUBSCRIBER_STATUSES } from 'config/marketing';

/**
 * Someone who agreed to receive marketing email. Separate from accounts: only
 * people who opted in are here, and unsubscribing never touches their account.
 */
const SubscriberSchema = new mongoose.Schema(
    {
        email: { type: String, required: true, unique: true, lowercase: true, trim: true },
        name: { type: String, trim: true, maxlength: 80, default: '' },
        user: { type: mongoose.Types.ObjectId, ref: 'User', index: true },
        /** pending: opted in, email not yet verified. Only "subscribed" people get campaigns. */
        status: { type: String, enum: SUBSCRIBER_STATUSES, default: 'pending', index: true },
        source: { type: String, enum: SUBSCRIBER_SOURCES, required: true, index: true },
        /** e.g. "healthy-plate" for the game, or an import's file name. */
        sourceDetail: { type: String, trim: true, maxlength: 120 },
        tags: { type: [String], default: [], index: true },
        /** Proof of consent: when, how, and the words they agreed to. */
        consent: {
            at: { type: Date },
            method: { type: String, maxlength: 60 },
            text: { type: String, maxlength: 500 },
            ip: { type: String, maxlength: 64 },
        },
        /** Estimated from the sign-up IP address (geoip-lite). */
        location: {
            country: { type: String, maxlength: 4 },
            region: { type: String, maxlength: 80 },
            city: { type: String, maxlength: 80 },
        },
        /** Under 18 until this date: kept on the list but never sent campaigns until then. */
        minorUntil: { type: Date },
        subscribedAt: { type: Date },
        unsubscribedAt: { type: Date },
        unsubscribeReason: { type: String, maxlength: 500 },
        /** Secret for this subscriber's unsubscribe link. */
        token: { type: String, required: true, unique: true, default: () => crypto.randomBytes(24).toString('hex') },
        lastEmailedAt: { type: Date },
        lastOpenedAt: { type: Date },
        lastClickedAt: { type: Date },
        stats: {
            sent: { type: Number, default: 0 },
            opened: { type: Number, default: 0 },
            clicked: { type: Number, default: 0 },
        },
    },
    { timestamps: true },
);

SubscriberSchema.index({ createdAt: -1 });
SubscriberSchema.index({ status: 1, source: 1, tags: 1 });

export default mongoose.model('Subscriber', SubscriberSchema);
