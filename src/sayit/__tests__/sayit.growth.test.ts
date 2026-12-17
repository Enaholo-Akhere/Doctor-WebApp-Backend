import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
    process.env.AUTH_EMAIL = 'hello@careconnect.test';
    process.env.GAME_DEV_CLIENT_URL = 'http://localhost:5174';
    // Made-up keys: web-push itself is mocked below.
    process.env.VAPID_PUBLIC_KEY = 'test-public-key';
    process.env.VAPID_PRIVATE_KEY = 'test-private-key';
});

const sendMail = vi.hoisted(() => vi.fn(async () => ({ messageId: '<id>' })));
vi.mock('@utils/message/nodemailer', () => ({ transporter: { sendMail } }));

/** Every notification "sent", by endpoint. An endpoint in `gone` answers 410. */
const push = vi.hoisted(() => ({ sent: [] as { endpoint: string; payload: any; ttl?: number }[], gone: new Set<string>() }));
vi.mock('web-push', () => ({
    default: {
        setVapidDetails: vi.fn(),
        sendNotification: vi.fn(async (sub: { endpoint: string }, body: string, opts: { TTL?: number }) => {
            if (push.gone.has(sub.endpoint)) throw Object.assign(new Error('Gone'), { statusCode: 410 });
            push.sent.push({ endpoint: sub.endpoint, payload: JSON.parse(body), ttl: opts?.TTL });
            return { statusCode: 201 };
        }),
    },
}));

vi.mock('games/playerAuth.service', async () => {
    const mongoose = (await import('mongoose')).default;
    const ids = new Map<string, string>();
    const parse = (credential: string) => {
        const [email, name] = credential.split('|');
        return { email: email.toLowerCase(), name: name || email.split('@')[0] };
    };
    return {
        verifyGoogleCredential: vi.fn(async (credential: string) => parse(credential)),
        googleLoginService: vi.fn(async (credential: string) => {
            const g = parse(credential);
            const created = !ids.has(g.email);
            if (created) ids.set(g.email, String(new mongoose.Types.ObjectId()));
            return { data: { _id: ids.get(g.email), name: g.name, email: g.email }, token: 'access', refreshedToken: 'refresh', created };
        }),
    };
});

import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { SayItEvent, SayItInvite, SayItMessage, SayItPayment, SayItProfile, SayItPush, SayItThread } from 'sayit/sayit.models';
import {
    deleteAccount, getMe, markShared, ownerReply, publicProfile, reportThread, sayItSignIn, senderReply, sendMessage, inbox,
} from 'sayit/sayit.service';
import { subscribeOwner } from 'sayit/sayit.push';
import { growthFunnel } from 'sayit/sayit.growth';
import { sendPlusReminders, sendShareNudges } from 'sayit/sayit.notify';

let mongo: MongoMemoryServer;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
    await mongoose.connect(mongo.getUri());
    await Promise.all(mongoose.modelNames().map((n) => mongoose.model(n).init()));
}, 120_000);
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});
afterEach(async () => {
    push.sent.length = 0;
    sendMail.mockClear();
    await Promise.all(
        [SayItProfile, SayItThread, SayItMessage, SayItPush, SayItEvent, SayItPayment, SayItInvite].map((m) => (m as any).deleteMany({})),
    );
});

const year = new Date().getUTCFullYear();
const IP = '8.8.8.8';
const DAY = 86_400_000;
const device = (name: string) => ({ endpoint: `https://push.example.com/${name}`, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } });

const recipient = async (email = 'ada@x.com') => {
    const r = await sayItSignIn({ credential: `${email}|Ada Obi`, birthYear: year - 25, ip: IP });
    return { userId: String((r.data as { _id: string })._id), handle: r.profile.handle };
};

describe('Say It account deletion', () => {
    it('removes the link, chats, messages, devices and visits, and keeps payments without the person', async () => {
        const { userId, handle } = await recipient();
        const p = (await SayItProfile.findOne({ handle }))!;
        const { key } = await sendMessage({ handle, text: 'You are so kind', ip: IP });
        await publicProfile(handle);
        await subscribeOwner(userId, device('owner'));
        await SayItPayment.create({ product: 'plus7', profile: p._id, email: 'ada@x.com', amount: 500, currency: 'NGN', txRef: 'sayit-del-1', status: 'paid', paidAt: new Date() });

        expect(await deleteAccount(userId)).toEqual({ deleted: true });

        expect(await SayItProfile.countDocuments()).toBe(0);
        expect(await SayItThread.countDocuments()).toBe(0);
        expect(await SayItMessage.countDocuments()).toBe(0);
        expect(await SayItPush.countDocuments()).toBe(0);
        expect(await SayItEvent.countDocuments({ profile: p._id })).toBe(0);
        const pay = (await SayItPayment.findOne({ txRef: 'sayit-del-1' }).lean())!;
        expect(pay.amount).toBe(500);
        expect(pay.profile).toBeUndefined();
        expect(pay.email).toBeUndefined();
        // The sender's link to the chat is gone too.
        await expect(senderReply({ key, text: 'Hello again', ip: IP })).rejects.toMatchObject({ statusCode: 404 });
        // The handle is free again.
        await expect(getMe(userId)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('keeps a reported chat the safety team has not reviewed yet', async () => {
        const { userId, handle } = await recipient();
        await sendMessage({ handle, text: 'You are wonderful', ip: IP });
        const t = (await SayItThread.findOne())!;
        await reportThread(userId, String(t._id), 'Not kind');
        await sendMessage({ handle, text: 'Another kind note', ip: '1.1.1.1' });

        await deleteAccount(userId);
        const left = await SayItThread.find().lean();
        expect(left).toHaveLength(1);
        expect(left[0].status).toBe('reported');
        expect(await SayItMessage.countDocuments({ thread: left[0]._id })).toBe(1);
    });
});

describe('Say It growth tracking', () => {
    it('counts link visits and shares, and shows visits to Plus owners only', async () => {
        const { userId, handle } = await recipient();
        await publicProfile(handle);
        await publicProfile(handle);
        await new Promise((r) => setTimeout(r, 50));
        expect((await getMe(userId)).visits).toBeNull();

        await SayItProfile.updateOne({ handle }, { plusUntil: new Date(Date.now() + 7 * DAY) });
        expect((await getMe(userId)).visits).toEqual({ week: 2, month: 2 });

        await markShared(userId, 'whatsapp');
        expect((await SayItProfile.findOne({ handle }))!.lastSharedAt).toBeInstanceOf(Date);
        expect(await SayItEvent.countDocuments({ type: 'share', via: 'whatsapp' })).toBe(1);
    });

    it('follows senders and owners through the funnel', async () => {
        const { userId, handle } = await recipient();
        await recipient('bola@x.com');
        await markShared(userId, 'copy');
        await publicProfile(handle);
        await publicProfile(handle);
        await new Promise((r) => setTimeout(r, 50));
        const { key } = await sendMessage({ handle, text: 'You are so kind', ip: IP });
        await sendMessage({ handle, text: 'You make me smile', ip: '1.1.1.1' });
        await senderReply({ key, text: 'And so generous', ip: IP });
        const t = (await SayItThread.findOne({ lastText: 'And so generous' }))!;
        expect(t.senderOutAt).toBeInstanceOf(Date);
        await ownerReply(userId, String(t._id), 'Thank you so much');
        await ownerReply(userId, String(t._id), 'That means a lot');
        expect((await SayItThread.findById(t._id))!.ownerOutAt).toBeInstanceOf(Date);
        const p = (await SayItProfile.findOne({ handle }))!;
        await SayItPayment.create({ product: 'unlock', thread: t._id, amount: 200, currency: 'NGN', txRef: 'sayit-g-1', status: 'paid', paidAt: new Date() });
        await SayItPayment.create({ product: 'plus30', profile: p._id, amount: 1500, currency: 'NGN', txRef: 'sayit-g-2', status: 'pending' });

        const f = await growthFunnel(30);
        const n = (rows: { key: string; n: number }[]) => Object.fromEntries(rows.map((r) => [r.key, r.n]));
        expect(n(f.senders)).toEqual({ visits: 2, chats: 2, out: 1, checkout: 1, paid: 1 });
        expect(n(f.owners)).toEqual({ joined: 2, shared: 1, received: 1, out: 1, checkout: 1, paid: 0 });
        expect(f.shares).toBe(1);
    });

    it('does not mark a chat as out of messages when the owner has Plus', async () => {
        const { handle } = await recipient();
        await SayItProfile.updateOne({ handle }, { plusUntil: new Date(Date.now() + 7 * DAY) });
        const { key } = await sendMessage({ handle, text: 'You are so kind', ip: IP });
        await senderReply({ key, text: 'And so generous', ip: IP });
        expect((await SayItThread.findOne())!.senderOutAt).toBeUndefined();
    });
});

describe('Say It reminders', () => {
    const age = (handle: string, days: number) => SayItProfile.collection.updateOne({ handle }, { $set: { createdAt: new Date(Date.now() - days * DAY) } });

    it('nudges quiet links to share, by push first, once a week', async () => {
        const a = await recipient('ada@x.com');
        const b = await recipient('bola@x.com');
        const c = await recipient('chi@x.com');
        await Promise.all([age(a.handle, 3), age(b.handle, 3), age(c.handle, 1)]);
        await subscribeOwner(a.userId, device('ada'));

        expect(await sendShareNudges()).toEqual({ pushed: 1, emailed: 1 });
        expect(push.sent[0].payload).toMatchObject({ tag: 'sayit-share', url: '/inbox' });
        expect(sendMail).toHaveBeenCalledTimes(1);
        // Not again within the week.
        expect(await sendShareNudges()).toEqual({ pushed: 0, emailed: 0 });
        expect(await sendShareNudges(new Date(Date.now() + 8 * DAY))).toEqual({ pushed: 1, emailed: 2 });
    });

    it('skips people who shared lately, got messages, paused, or turned reminders off', async () => {
        const a = await recipient('ada@x.com');
        const b = await recipient('bola@x.com');
        const c = await recipient('chi@x.com');
        const d = await recipient('dayo@x.com');
        await Promise.all([a, b, c, d].map((x) => age(x.handle, 10)));
        await markShared(a.userId, 'card');
        await sendMessage({ handle: b.handle, text: 'You are so kind', ip: IP });
        await SayItProfile.updateOne({ handle: c.handle }, { paused: true });
        await SayItProfile.updateOne({ handle: d.handle }, { reminders: false });
        expect(await sendShareNudges()).toEqual({ pushed: 0, emailed: 0 });
    });

    it('reminds once before each Plus pass ends', async () => {
        const a = await recipient('ada@x.com');
        const b = await recipient('bola@x.com');
        await subscribeOwner(a.userId, device('ada'));
        await SayItProfile.updateOne({ handle: a.handle }, { plusUntil: new Date(Date.now() + 20 * 3_600_000) });
        await SayItProfile.updateOne({ handle: b.handle }, { plusUntil: new Date(Date.now() + 5 * DAY) });

        expect(await sendPlusReminders()).toBe(1);
        expect(push.sent[0].payload).toMatchObject({ tag: 'sayit-plus', url: '/plus?renew=1' });
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(await sendPlusReminders()).toBe(0);
        // Renewed: the new end date gets its own reminder later.
        await SayItProfile.updateOne({ handle: a.handle }, { plusUntil: new Date(Date.now() + 7 * DAY) });
        expect(await sendPlusReminders(new Date(Date.now() + 6.5 * DAY))).toBe(1);
    });
});

describe('Say It app badge', () => {
    it('sends the unread count with a new-message push', async () => {
        const { userId, handle } = await recipient();
        await subscribeOwner(userId, device('owner'));
        await sendMessage({ handle, text: 'You are so kind', ip: IP });
        await sendMessage({ handle, text: 'You make me smile', ip: '1.1.1.1' });
        expect(push.sent.map((s) => s.payload.badge)).toEqual([1, 2]);
        expect((await inbox(userId)).threads).toHaveLength(2);
    });
});
