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
import { SayItMessage, SayItProfile, SayItPush, SayItThread } from 'sayit/sayit.models';
import { inbox, ownerReply, sayItSignIn, senderReply, senderThread, sendMessage } from 'sayit/sayit.service';
import { subscribeOwner, subscribeSender, unsubscribeOwner, unsubscribeSender } from 'sayit/sayit.push';
import PushSubscription from 'models/PushSubscriptionSchema';

let mongo: MongoMemoryServer;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
    await mongoose.connect(mongo.getUri());
    // Unique indexes (paid transactions, push devices) must exist before the tests rely on them.
    await Promise.all(mongoose.modelNames().map((n) => mongoose.model(n).init()));
}, 120_000);
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});
afterEach(async () => {
    push.sent.length = 0;
    push.gone.clear();
    await Promise.all([SayItProfile.deleteMany({}), SayItThread.deleteMany({}), SayItMessage.deleteMany({}), SayItPush.deleteMany({})]);
});

const year = new Date().getUTCFullYear();
const IP = '8.8.8.8';
const device = (name: string) => ({ endpoint: `https://push.example.com/${name}`, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } });

const recipient = async (email = 'ada@x.com') => {
    const r = await sayItSignIn({ credential: `${email}|Ada Obi`, birthYear: year - 25, ip: IP });
    return String((r.data as { _id: string })._id);
};

describe('Say It push notifications', () => {
    it('wakes the owner on new messages without showing the words or the sender', async () => {
        const userId = await recipient();
        await subscribeOwner(userId, device('ada-phone'));
        const { key } = await sendMessage({ handle: 'adaobi', text: 'Your smile is a gift', ip: IP });
        await senderReply({ key, text: 'Have a lovely day', ip: IP });

        expect(push.sent).toHaveLength(2);
        const [first] = push.sent;
        expect(first.endpoint).toBe('https://push.example.com/ada-phone');
        expect(first.payload).toMatchObject({ type: 'sayit', body: 'You have a new anonymous message.' });
        const id = (await inbox(userId)).threads[0].id;
        expect(first.payload.url).toBe(`/inbox?t=${id}`);
        expect(JSON.stringify(push.sent)).not.toContain('smile');
        expect(JSON.stringify(push.sent)).not.toContain(IP);
        expect(first.ttl).toBe(24 * 3600);
    });

    it('tells only that conversation’s sender when the owner replies', async () => {
        const userId = await recipient();
        const a = await sendMessage({ handle: 'adaobi', text: 'You inspire me', ip: IP });
        const b = await sendMessage({ handle: 'adaobi', text: 'You are so kind', ip: IP });
        await subscribeSender(a.key, device('sender-a'));
        await subscribeSender(b.key, device('sender-b'));
        const threadA = await senderThread(a.key);

        await ownerReply(userId, threadA.id, 'Thank you so much!');
        expect(push.sent).toHaveLength(1);
        expect(push.sent[0]).toMatchObject({
            endpoint: 'https://push.example.com/sender-a',
            payload: { type: 'sayit', body: 'You have a new reply.', chat: threadA.id },
        });
        // The secret key never travels in a notification.
        expect(JSON.stringify(push.sent)).not.toContain(a.key);
    });

    it('keeps Say It devices apart from CareConnect’s own push devices', async () => {
        const userId = await recipient();
        await PushSubscription.create({ userId, ...device('careconnect-laptop') });
        await sendMessage({ handle: 'adaobi', text: 'You are wonderful', ip: IP });
        expect(push.sent).toHaveLength(0);
        await PushSubscription.deleteMany({});
    });

    it('turns off, and forgets devices the browser has unsubscribed', async () => {
        const userId = await recipient();
        await subscribeOwner(userId, device('old-phone'));
        await subscribeOwner(userId, device('old-phone')); // subscribing twice keeps one row
        await subscribeOwner(userId, device('new-phone'));
        expect(await SayItPush.countDocuments()).toBe(2);

        push.gone.add('https://push.example.com/old-phone');
        const { key } = await sendMessage({ handle: 'adaobi', text: 'Sending you good vibes', ip: IP });
        expect(push.sent.map((s) => s.endpoint)).toEqual(['https://push.example.com/new-phone']);
        expect(await SayItPush.countDocuments()).toBe(1);

        await unsubscribeOwner(userId, 'https://push.example.com/new-phone');
        await subscribeSender(key, device('sender'));
        await unsubscribeSender(key, 'https://push.example.com/sender');
        expect(await SayItPush.countDocuments()).toBe(0);
        push.sent.length = 0;
        await senderReply({ key, text: 'One more kind word', ip: IP });
        expect(push.sent).toHaveLength(0);
    });

    it('refuses a sender subscription for a closed or unknown conversation', async () => {
        await expect(subscribeSender('x'.repeat(32), device('nope'))).rejects.toMatchObject({ statusCode: 404 });
    });
});
