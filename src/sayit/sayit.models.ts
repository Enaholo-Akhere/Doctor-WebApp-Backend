import mongoose from 'mongoose';
import { SAYIT } from 'config/sayit';

/** A recipient's public link and settings. One per account. */
const ProfileSchema = new mongoose.Schema(
    {
        user: { type: mongoose.Types.ObjectId, ref: 'User', required: true, unique: true },
        handle: { type: String, required: true, unique: true, lowercase: true, trim: true, minlength: 3, maxlength: 20 },
        displayName: { type: String, required: true, trim: true, maxlength: 40 },
        email: { type: String, required: true, lowercase: true, trim: true },
        birthYear: { type: Number, required: true },
        prompt: { type: String, trim: true, maxlength: 80, default: SAYIT.prompts[0] },
        paused: { type: Boolean, default: false },
        emailAlerts: { type: Boolean, default: true },
        /** Hashed IPs of senders this person blocked. */
        blockedIpHashes: { type: [String], default: [] },
        /** Email alerts: the last one sent, and messages since then not yet told about. */
        lastAlertAt: { type: Date },
        pendingAlerts: { type: Number, default: 0 },
    },
    { timestamps: true },
);
ProfileSchema.index({ pendingAlerts: 1, lastAlertAt: 1 });

/** One anonymous conversation: a sender and a recipient, both able to write. */
const ThreadSchema = new mongoose.Schema(
    {
        owner: { type: mongoose.Types.ObjectId, ref: 'SayItProfile', required: true, index: true },
        /** sha256 of the sender's secret key; the key itself lives only in their browser. */
        keyHash: { type: String, required: true, unique: true },
        prompt: { type: String, maxlength: 80 },
        status: { type: String, enum: ['open', 'deleted', 'reported'], default: 'open', index: true },
        /** The owner blocked this sender: neither side can write any more. */
        blocked: { type: Boolean, default: false },
        reportReason: { type: String, maxlength: 300 },
        reportedAt: { type: Date },
        /** For abuse handling only, and only ever shown to admins. Cleared after SAYIT.senderDataDays. */
        senderIp: { type: String, maxlength: 64 },
        senderIpHash: { type: String, index: true },
        senderLocation: {
            country: { type: String, maxlength: 4 },
            region: { type: String, maxlength: 80 },
            city: { type: String, maxlength: 80 },
        },
        lastMessageAt: { type: Date, default: () => new Date(), index: true },
        /** Preview for the inbox list. */
        lastText: { type: String, maxlength: 120 },
        lastFrom: { type: String, enum: ['sender', 'owner'] },
        /** An admin looked at this report. */
        reviewedAt: { type: Date },
        reviewAction: { type: String, enum: ['dismiss', 'remove', 'ban'] },
        ownerUnread: { type: Number, default: 0 },
        senderUnread: { type: Number, default: 0 },
    },
    { timestamps: true },
);
ThreadSchema.index({ owner: 1, status: 1, lastMessageAt: -1 });

const MessageSchema = new mongoose.Schema(
    {
        thread: { type: mongoose.Types.ObjectId, ref: 'SayItThread', required: true, index: true },
        from: { type: String, enum: ['sender', 'owner'], required: true },
        text: { type: String, required: true, maxlength: SAYIT.maxText },
    },
    { timestamps: true },
);
MessageSchema.index({ thread: 1, createdAt: 1 });

/** A sender an admin banned from sending anywhere, for a while. */
const BanSchema = new mongoose.Schema(
    {
        ipHash: { type: String, required: true, index: true },
        until: { type: Date, required: true },
        reason: { type: String, maxlength: 300 },
    },
    { timestamps: true },
);

export const SayItProfile = mongoose.model('SayItProfile', ProfileSchema);
export const SayItThread = mongoose.model('SayItThread', ThreadSchema);
export const SayItMessage = mongoose.model('SayItMessage', MessageSchema);
export const SayItBan = mongoose.model('SayItBan', BanSchema);
