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
        /** Say It Plus is active until this moment. */
        plusUntil: { type: Date },
        /** When their invite reward was given (once per person). */
        inviteRewardAt: { type: Date },
        /** Reminder pushes and emails: to share their link, and before Plus ends. */
        reminders: { type: Boolean, default: true },
        /** Last time they shared their link from the inbox (WhatsApp, copy or a card). */
        lastSharedAt: { type: Date },
        /** Last "share your link" reminder. */
        shareNudgeAt: { type: Date },
        /** The plusUntil they were last reminded about, so each pass is reminded once. */
        plusReminderFor: { type: Date },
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
        /**
         * Free conversations allow SAYIT.freeMessagesPerSide messages each side. Set
         * on new conversations only: ones from before the limit stay unlimited.
         */
        limited: { type: Boolean },
        /** The sender paid to unlock this conversation. */
        unlocked: { type: Boolean },
        /**
         * Approximate state and country, for Plus owners. Only stored when the send
         * page showed SAYIT.areaNoticeText; kept for the conversation's life (unlike senderIp).
         */
        senderArea: {
            state: { type: String, maxlength: 40 },
            country: { type: String, maxlength: 4 },
        },
        pinned: { type: Boolean },
        /** When each side used its last free message (for the admin growth funnel). */
        senderOutAt: { type: Date },
        ownerOutAt: { type: Date },
    },
    { timestamps: true },
);
ThreadSchema.index({ owner: 1, status: 1, pinned: -1, lastMessageAt: -1 });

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

/** A Plus pass or a chat unlock, paid with Flutterwave. */
const PaymentSchema = new mongoose.Schema(
    {
        product: { type: String, enum: Object.keys(SAYIT.products), required: true },
        /** Plus: the buyer. Unlock: the conversation (whose owner is not the buyer). */
        profile: { type: mongoose.Types.ObjectId, ref: 'SayItProfile', index: true },
        thread: { type: mongoose.Types.ObjectId, ref: 'SayItThread' },
        /** For the receipt and disputes only: never linked to the anonymous sender's messages elsewhere. */
        email: { type: String, lowercase: true, trim: true },
        amount: { type: Number, required: true },
        currency: { type: String, required: true },
        txRef: { type: String, required: true, unique: true },
        status: { type: String, enum: ['pending', 'paid', 'failed'], default: 'pending', index: true },
        /** Flutterwave's transaction id: each one can pay for one thing only. */
        flwId: { type: String, unique: true, sparse: true },
        paidAt: { type: Date },
        /** Flutterwave's fee on this payment, in naira, from its verify response. Missing on older payments. */
        fee: { type: Number },
        /** What Flutterwave settles to us (amount minus the fee we bear). */
        settled: { type: Number },
        /** Approximate area the checkout came from (state + country), for admin analytics. Never the IP. */
        area: { state: { type: String }, country: { type: String } },
    },
    { timestamps: true },
);
PaymentSchema.index({ status: 1, paidAt: -1 });
PaymentSchema.index({ status: 1, product: 1, paidAt: -1 });

/** Someone created their own link from a friend's send page. */
const InviteSchema = new mongoose.Schema(
    {
        referrer: { type: mongoose.Types.ObjectId, ref: 'SayItProfile', required: true, index: true },
        invitee: { type: mongoose.Types.ObjectId, ref: 'SayItProfile', required: true, unique: true },
    },
    { timestamps: true },
);

/**
 * Growth tracking: link visits and link shares. No IP, device or sender data:
 * only which link, when, and for shares how. Kept about 13 months.
 */
const EventSchema = new mongoose.Schema({
    type: { type: String, enum: ['view', 'share'], required: true },
    profile: { type: mongoose.Types.ObjectId, ref: 'SayItProfile' },
    via: { type: String, enum: ['whatsapp', 'copy', 'card'] },
    at: { type: Date, default: () => new Date() },
});
EventSchema.index({ at: 1 }, { expireAfterSeconds: 400 * 86_400 });
EventSchema.index({ type: 1, at: -1 });
EventSchema.index({ profile: 1, type: 1, at: -1 });

export const SayItProfile = mongoose.model('SayItProfile', ProfileSchema);
export const SayItThread = mongoose.model('SayItThread', ThreadSchema);
export const SayItMessage = mongoose.model('SayItMessage', MessageSchema);

/**
 * A device that asked for Say It notifications: the link owner's (profile) or
 * an anonymous sender's for one conversation (thread). Kept apart from
 * CareConnect's own push subscriptions so each site only wakes its own devices.
 */
const PushSchema = new mongoose.Schema(
    {
        endpoint: { type: String, required: true },
        keys: { p256dh: { type: String, required: true }, auth: { type: String, required: true } },
        profile: { type: mongoose.Types.ObjectId, ref: 'SayItProfile', index: true },
        thread: { type: mongoose.Types.ObjectId, ref: 'SayItThread', index: true },
        userAgent: { type: String },
    },
    { timestamps: true },
);
// One row per device and owner, or per device and conversation.
PushSchema.index({ endpoint: 1, profile: 1, thread: 1 }, { unique: true });
export const SayItPush = mongoose.model('SayItPush', PushSchema);
export const SayItBan = mongoose.model('SayItBan', BanSchema);
export const SayItPayment = mongoose.model('SayItPayment', PaymentSchema);
export const SayItInvite = mongoose.model('SayItInvite', InviteSchema);
export const SayItEvent = mongoose.model('SayItEvent', EventSchema);
