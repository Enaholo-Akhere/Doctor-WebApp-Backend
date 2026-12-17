import mongoose from 'mongoose';
import crypto from 'crypto';
import { appError } from '@utils/appError';
import { winston_logger } from '@utils/logger';
import { isPushConfigured, sendToSubscription, type PushPayload } from 'Services/pushService';
import { SayItProfile, SayItPush, SayItThread } from './sayit.models';

/**
 * Say It push notifications. They never include the message or who wrote it:
 * phones are often shared and the words stay inside the app.
 */
type Sub = { endpoint: string; keys: { p256dh: string; auth: string } };

const hashKey = (key: string) => crypto.createHash('sha256').update(key).digest('hex');
const DAY_S = 24 * 3600;

const save = async (sub: Sub, who: { profile?: mongoose.Types.ObjectId; thread?: mongoose.Types.ObjectId }, userAgent?: string) => {
    if (!isPushConfigured) throw appError({ message: 'Notifications are not available right now.', statusCode: 503 });
    await SayItPush.updateOne(
        { endpoint: sub.endpoint, profile: who.profile ?? null, thread: who.thread ?? null },
        { $set: { keys: sub.keys, userAgent: userAgent?.slice(0, 300) } },
        { upsert: true },
    );
};

const ownProfile = async (userId: string) => {
    const p = await SayItProfile.findOne({ user: userId });
    if (!p) throw appError({ message: 'Sign in with Google to get your Say It link', statusCode: 404 });
    return p;
};

const openThread = async (key: string) => {
    const t = await SayItThread.findOne({ keyHash: hashKey(key) });
    if (!t || t.status !== 'open' || t.blocked) throw appError({ message: 'Conversation not found', statusCode: 404 });
    return t;
};

/** The link owner: notify this device when messages arrive. */
export const subscribeOwner = async (userId: string, sub: Sub, userAgent?: string) => {
    const p = await ownProfile(userId);
    await save(sub, { profile: p._id }, userAgent);
    return { on: true };
};
export const unsubscribeOwner = async (userId: string, endpoint: string) => {
    const p = await ownProfile(userId);
    await SayItPush.deleteMany({ endpoint, profile: p._id });
    return { on: false };
};

/** An anonymous sender: notify this device when the owner replies in this conversation. */
export const subscribeSender = async (key: string, sub: Sub, userAgent?: string) => {
    const t = await openThread(key);
    await save(sub, { thread: t._id }, userAgent);
    return { on: true };
};
export const unsubscribeSender = async (key: string, endpoint: string) => {
    const t = await SayItThread.findOne({ keyHash: hashKey(key) });
    if (t) await SayItPush.deleteMany({ endpoint, thread: t._id });
    return { on: false };
};

const deliver = async (q: Record<string, unknown>, payload: PushPayload) => {
    if (!isPushConfigured) return 0;
    const subs = await SayItPush.find(q).lean();
    const results = await Promise.all(
        subs.map(async (s) => {
            if (!s.keys) return false;
            // Messages can wait: kept for a day if the phone is off.
            const r = await sendToSubscription({ endpoint: s.endpoint, keys: s.keys }, payload, { ttl: DAY_S, urgency: 'normal' });
            if (r === 'gone') await SayItPush.deleteOne({ _id: s._id }).catch(() => undefined);
            return r === 'sent';
        }),
    );
    return results.filter(Boolean).length;
};

const unreadFor = async (ownerId: mongoose.Types.ObjectId) => {
    const r = await SayItThread.aggregate([
        { $match: { owner: ownerId, status: 'open' } },
        { $group: { _id: null, n: { $sum: '$ownerUnread' } } },
    ]);
    return (r[0]?.n as number) ?? 0;
};

/** A new message for the link owner. */
export const pushOwner = async (ownerId: mongoose.Types.ObjectId, threadId: mongoose.Types.ObjectId) =>
    deliver(
        { profile: ownerId },
        {
            type: 'sayit',
            title: 'Say It 💌',
            body: 'You have a new anonymous message.',
            tag: `sayit-${threadId}`,
            url: `/inbox?t=${threadId}`,
            badge: await unreadFor(ownerId).catch(() => undefined),
        },
    ).catch((e) => {
        winston_logger.error(`sayit: push to owner failed: ${e?.message}`);
        return 0;
    });

/** The owner replied: tell the sender's devices. The device knows which chat to open. */
export const pushSender = (threadId: mongoose.Types.ObjectId) =>
    deliver(
        { thread: threadId },
        {
            type: 'sayit',
            title: 'Say It 💌',
            body: 'You have a new reply.',
            tag: `sayit-${threadId}`,
            // The device swaps the id for its secret key (kept only on that device).
            url: `/?chat=${threadId}`,
            chat: String(threadId),
        },
    ).catch((e) => {
        winston_logger.error(`sayit: push to sender failed: ${e?.message}`);
        return 0;
    });

/** A reminder for the link owner (share your link, Plus ending). Returns the devices reached. */
export const pushOwnerNote = (ownerId: mongoose.Types.ObjectId, note: { body: string; url: string; tag: string }) =>
    deliver({ profile: ownerId }, { type: 'sayit', title: 'Say It 💌', ...note }).catch((e) => {
        winston_logger.error(`sayit: reminder push failed: ${e?.message}`);
        return 0;
    });
