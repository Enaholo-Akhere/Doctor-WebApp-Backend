import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
    process.env.AUTH_EMAIL = 'hello@careconnect.test';
    process.env.GAME_DEV_CLIENT_URL = 'http://localhost:5174';
});

const sendMail = vi.hoisted(() => vi.fn(async () => ({ messageId: '<id>' })));
vi.mock('@utils/message/nodemailer', () => ({ transporter: { sendMail } }));

// Google itself is outside the test: a credential here is "email|Full Name".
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

import http from 'http';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Subscriber from 'marketing/subscriber.model';
import { unsubscribeByToken } from 'marketing/subscriber.service';
import { audienceCount } from 'marketing/campaign.service';
import { checkMessage } from 'sayit/filter';
import { SayItBan, SayItMessage, SayItProfile, SayItThread } from 'sayit/sayit.models';
import {
    actOnReport, blockThread, clearOldSenderData, deleteThread, getMe, inbox, listReports, ownerReply, ownerThread, publicProfile,
    reportThread, sayItSignIn, senderReply, senderThread, sendMessage, updateMe,
} from 'sayit/sayit.service';
import { notifyNewMessage, sendDigests } from 'sayit/sayit.notify';
import { sayItRoutes } from 'sayit/sayit.routes';
import { errorHandler } from 'Middleware/errorHandler';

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
    sendMail.mockClear();
    await Promise.all([
        Subscriber.deleteMany({}), SayItProfile.deleteMany({}), SayItThread.deleteMany({}), SayItMessage.deleteMany({}), SayItBan.deleteMany({}),
    ]);
});

const year = new Date().getUTCFullYear();
const LAGOS_IP = '102.89.32.1';
const OTHER_IP = '8.8.8.8';

/** A signed-up recipient, aged 25 unless told otherwise. */
const recipient = async (email = 'ada@x.com', age = 25) => {
    const r = await sayItSignIn({ credential: `${email}|Ada Obi`, birthYear: year - age, ip: LAGOS_IP });
    return { ...r, userId: String((r.data as { _id: string })._id) };
};

describe('the kind-words filter', () => {
    it('lets kind messages through, including everyday words', () => {
        expect(checkMessage('You were amazing at the wedding, I admire your kindness!').ok).toBe(true);
        expect(checkMessage('Thank you for always checking on me 🙏').ok).toBe(true);
    });

    it('stops insults, threats and profanity, even disguised', () => {
        for (const t of ['you are so stupid', 'STUP1D person', 'fuuuck you', 'mumu', 'go and die', 'kill yourself', 'I hate you']) {
            const r = checkMessage(t);
            expect(r.ok, t).toBe(false);
            if (!r.ok) expect(r.reason).toBe('unkind');
        }
    });

    it('stops contact details so nobody can be traced or contacted', () => {
        for (const t of ['call me 0803 123 4567', 'mail me at ada@x.com', 'see www.site.com', 'follow @ada_obi', 'go to example.ng']) {
            const r = checkMessage(t);
            expect(r.ok, t).toBe(false);
            if (!r.ok) expect(r.reason).toBe('contact');
        }
    });
});

describe('sign in with Google', () => {
    it('asks a first-timer for their birth year, and refuses under-15s without making anything', async () => {
        await expect(sayItSignIn({ credential: 'kid@x.com|Kid' })).rejects.toMatchObject({ statusCode: 428 });
        await expect(sayItSignIn({ credential: 'kid@x.com|Kid', birthYear: year - 14 })).rejects.toMatchObject({ statusCode: 403 });
        expect(await SayItProfile.countDocuments()).toBe(0);
        expect(await Subscriber.countDocuments()).toBe(0);
    });

    it('creates a link, and adds them to the marketing list with IP address and location', async () => {
        const r = await recipient();
        expect(r.created).toBe(true);
        expect(r.profile.handle).toBe('adaobi');
        expect(r.profile.link).toBe('http://localhost:5175/adaobi');

        const s = await Subscriber.findOne({ email: 'ada@x.com' });
        expect(s?.status).toBe('subscribed');
        expect(s?.source).toBe('say-it');
        expect(s?.tags).toContain('say-it');
        expect(s?.consent?.ip).toBe(LAGOS_IP);
        expect(s?.consent?.text).toMatch(/health tips/);
        expect(s?.location?.country).toBe('NG');
        expect(s?.location?.city).toBe('Lagos');
        expect(await audienceCount({})).toBe(1);

        // Signing in again needs no birth year and keeps the same link.
        const again = await sayItSignIn({ credential: 'ada@x.com|Ada Obi', ip: OTHER_IP });
        expect(again.created).toBe(false);
        expect(again.profile.handle).toBe('adaobi');
    });

    it('keeps 15–17 year olds on the list but out of every campaign', async () => {
        await recipient('teen@x.com', 16);
        const s = await Subscriber.findOne({ email: 'teen@x.com' });
        expect(s?.tags).toContain('under-18');
        expect(s?.minorUntil?.getUTCFullYear()).toBe(year - 16 + 19);
        expect(await audienceCount({})).toBe(0);
        expect(await audienceCount({ sources: ['say-it'] })).toBe(0);
    });

    it('never re-subscribes someone who had unsubscribed', async () => {
        await recipient();
        const s = await Subscriber.findOne({ email: 'ada@x.com' });
        await unsubscribeByToken(s!.token);
        await sayItSignIn({ credential: 'ada@x.com|Ada Obi', ip: LAGOS_IP });
        expect((await Subscriber.findOne({ email: 'ada@x.com' }))?.status).toBe('unsubscribed');
    });

    it('gives a second Ada a different handle, and lets people change theirs', async () => {
        const a = await recipient('ada@x.com');
        const b = await recipient('ada2@x.com');
        expect(b.profile.handle).not.toBe(a.profile.handle);
        await expect(updateMe(b.userId, { handle: a.profile.handle })).rejects.toMatchObject({ statusCode: 409 });
        await expect(updateMe(b.userId, { handle: 'inbox' })).rejects.toMatchObject({ statusCode: 409 });
        await expect(updateMe(b.userId, { handle: 'no spaces' })).rejects.toMatchObject({ statusCode: 400 });
        expect((await updateMe(b.userId, { handle: 'Ada_Shines' })).handle).toBe('ada_shines');
    });
});

describe('anonymous messages and replies', () => {
    it('delivers a kind message and keeps the sender anonymous to the recipient', async () => {
        const r = await recipient();
        const { key, to } = await sendMessage({ handle: 'AdaObi', text: 'You light up every room ✨', prompt: 'Something you admire about me', ip: OTHER_IP });
        expect(to).toBe('Ada');
        expect(key.length).toBeGreaterThan(20);

        const t = await SayItThread.findOne();
        expect(t?.senderIp).toBe(OTHER_IP);
        expect(t?.senderLocation?.country).toBe('US');

        const box = await inbox(r.userId);
        expect(box.threads).toHaveLength(1);
        expect(box.threads[0]).toMatchObject({ unread: 1, lastText: 'You light up every room ✨', lastFrom: 'sender' });
        // Nothing about the sender reaches the recipient.
        expect(JSON.stringify(box)).not.toContain(OTHER_IP);
        const conv = await ownerThread(r.userId, box.threads[0].id);
        expect(JSON.stringify(conv)).not.toContain(OTHER_IP);
        expect(conv.messages[0].text).toBe('You light up every room ✨');
        expect((await getMe(r.userId)).unread).toBe(0);
    });

    it('lets both sides reply, and only the secret key opens the sender side', async () => {
        const r = await recipient();
        const { key } = await sendMessage({ handle: 'adaobi', text: 'Your laugh is the best', ip: OTHER_IP });
        const id = (await inbox(r.userId)).threads[0].id;

        await ownerReply(r.userId, id, 'Aww thank you! Who is this? 😄');
        let side = await senderThread(key);
        expect(side.to).toBe('Ada');
        expect(side.messages.map((m) => m.from)).toEqual(['sender', 'owner']);

        await senderReply({ key, text: 'A friend from school 😉', ip: OTHER_IP });
        const conv = await ownerThread(r.userId, id);
        expect(conv.messages.map((m) => m.text)).toEqual(['Your laugh is the best', 'Aww thank you! Who is this? 😄', 'A friend from school 😉']);

        await expect(senderThread('x'.repeat(32))).rejects.toMatchObject({ statusCode: 404 });
        side = await senderThread(key);
        expect(side.open).toBe(true);
    });

    it('turns away unkind words, paused links and unknown links', async () => {
        const r = await recipient();
        await expect(sendMessage({ handle: 'adaobi', text: 'you are ugly', ip: OTHER_IP })).rejects.toMatchObject({ statusCode: 422 });
        await expect(sendMessage({ handle: 'nobody', text: 'Hello friend', ip: OTHER_IP })).rejects.toMatchObject({ statusCode: 404 });
        await updateMe(r.userId, { paused: true });
        expect((await publicProfile('adaobi')).paused).toBe(true);
        await expect(sendMessage({ handle: 'adaobi', text: 'Hello friend', ip: OTHER_IP })).rejects.toMatchObject({ statusCode: 409 });
        // The recipient's replies must be kind too.
        await updateMe(r.userId, { paused: false });
        await sendMessage({ handle: 'adaobi', text: 'Hello friend', ip: OTHER_IP });
        const id = (await inbox(r.userId)).threads[0].id;
        await expect(ownerReply(r.userId, id, 'shut up')).rejects.toMatchObject({ statusCode: 422 });
    });

    it("never lets one person open another's conversations", async () => {
        const ada = await recipient('ada@x.com');
        const bola = await recipient('bola@x.com');
        await sendMessage({ handle: ada.profile.handle, text: 'Hello Ada', ip: OTHER_IP });
        const id = (await inbox(ada.userId)).threads[0].id;
        await expect(ownerThread(bola.userId, id)).rejects.toMatchObject({ statusCode: 404 });
        await expect(ownerReply(bola.userId, id, 'hi')).rejects.toMatchObject({ statusCode: 404 });
        await expect(deleteThread(bola.userId, id)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('blocking stops that sender in every conversation, but not other people', async () => {
        const r = await recipient();
        const { key } = await sendMessage({ handle: 'adaobi', text: 'Hi there', ip: OTHER_IP });
        await blockThread(r.userId, (await inbox(r.userId)).threads[0].id);

        expect((await inbox(r.userId)).threads).toHaveLength(0);
        expect((await senderThread(key)).open).toBe(false);
        await expect(senderReply({ key, text: 'hello?', ip: OTHER_IP })).rejects.toMatchObject({ statusCode: 410 });
        await expect(sendMessage({ handle: 'adaobi', text: 'Hi again', ip: OTHER_IP })).rejects.toMatchObject({ statusCode: 403 });
        await sendMessage({ handle: 'adaobi', text: 'Hi from someone else', ip: '41.58.0.1' });
        expect((await inbox(r.userId)).threads).toHaveLength(1);
    });

    it('sends reports to admins with the sender IP address and location, and a ban works everywhere', async () => {
        const ada = await recipient('ada@x.com');
        const bola = await recipient('bola@x.com');
        await sendMessage({ handle: ada.profile.handle, text: 'Hello Ada', ip: OTHER_IP });
        await reportThread(ada.userId, (await inbox(ada.userId)).threads[0].id, 'Made me uncomfortable');

        const { reports } = await listReports({});
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({ reason: 'Made me uncomfortable', owner: { email: 'ada@x.com' } });
        expect(reports[0].sender).toMatchObject({ ip: OTHER_IP, location: { country: 'US' } });
        expect(reports[0].messages[0].text).toBe('Hello Ada');

        await actOnReport(reports[0].id, 'ban');
        expect((await listReports({})).reports).toHaveLength(0);
        expect(await SayItMessage.countDocuments({ thread: reports[0].id })).toBe(0);
        await expect(sendMessage({ handle: bola.profile.handle, text: 'Hello Bola', ip: OTHER_IP })).rejects.toMatchObject({ statusCode: 403 });
    });

    it('forgets sender IP addresses and locations after 90 days', async () => {
        await recipient();
        await sendMessage({ handle: 'adaobi', text: 'Old but gold', ip: OTHER_IP });
        await sendMessage({ handle: 'adaobi', text: 'Brand new', ip: LAGOS_IP });
        await SayItThread.collection.updateOne({ lastText: 'Old but gold' }, { $set: { createdAt: new Date(Date.now() - 91 * 86_400_000) } });

        expect(await clearOldSenderData()).toBe(1);
        const old = await SayItThread.findOne({ lastText: 'Old but gold' }).lean();
        const fresh = await SayItThread.findOne({ lastText: 'Brand new' }).lean();
        expect(old?.senderIp).toBeUndefined();
        expect(old?.senderLocation).toBeUndefined();
        expect(fresh?.senderIp).toBe(LAGOS_IP);
    });
});

describe('email alerts', () => {
    it('emails the first message at once, then saves the rest for one daily summary', async () => {
        await recipient();
        await sendMessage({ handle: 'adaobi', text: 'First kind note', ip: OTHER_IP });
        expect(sendMail).toHaveBeenCalledTimes(1);
        const first = (sendMail.mock.calls[0] as unknown as [{ to: string; subject: string; html: string }])[0];
        expect(first.to).toBe('ada@x.com');
        expect(first.subject).toMatch(/kind message/);
        expect(first.html).toContain('http://localhost:5175/inbox');
        // The message itself is never in the email.
        expect(first.html).not.toContain('First kind note');

        await sendMessage({ handle: 'adaobi', text: 'Second kind note', ip: OTHER_IP });
        await sendMessage({ handle: 'adaobi', text: 'Third kind note', ip: OTHER_IP });
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect((await SayItProfile.findOne())?.pendingAlerts).toBe(2);

        // Too soon for the digest...
        expect(await sendDigests()).toBe(0);
        // ...but a day later it goes out once, as a summary.
        expect(await sendDigests(new Date(Date.now() + 86_400_000))).toBe(1);
        expect(sendMail).toHaveBeenCalledTimes(2);
        expect((sendMail.mock.calls[1] as unknown as [{ subject: string }])[0].subject).toMatch(/2 new kind messages/);
        expect((await SayItProfile.findOne())?.pendingAlerts).toBe(0);
    });

    it('sends nothing to someone who turned alerts off', async () => {
        const r = await recipient();
        await updateMe(r.userId, { emailAlerts: false });
        await sendMessage({ handle: 'adaobi', text: 'Quiet hello', ip: OTHER_IP });
        expect(sendMail).not.toHaveBeenCalled();
        expect(await notifyNewMessage((await SayItProfile.findOne())!)).toBe('off');
    });
});

describe('the HTTP routes', () => {
    it('limits each sender to 5 messages a minute', async () => {
        await recipient();
        const app = express();
        app.set('trust proxy', 1);
        app.use(express.json());
        app.use('/sayit', sayItRoutes);
        app.use(errorHandler);
        const server = http.createServer(app).listen(0);
        const port = (server.address() as { port: number }).port;
        const post = (text: string) =>
            fetch(`http://127.0.0.1:${port}/sayit/u/adaobi/messages`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '41.58.9.9' },
                body: JSON.stringify({ text }),
            });
        try {
            const codes = [];
            for (let i = 0; i < 6; i++) codes.push((await post(`Kind note number ${i}`)).status);
            expect(codes).toEqual([201, 201, 201, 201, 201, 429]);

            const bad = await fetch(`http://127.0.0.1:${port}/sayit/u/adaobi/messages`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '41.58.9.10' },
                body: JSON.stringify({ text: 'you are stupid' }),
            });
            expect(bad.status).toBe(422);
            expect((await bad.json()).message).toMatch(/kind words only/);

            const pub = await (await fetch(`http://127.0.0.1:${port}/sayit/u/adaobi`)).json();
            expect(pub.data).toMatchObject({ handle: 'adaobi', displayName: 'Ada', paused: false });
            expect(JSON.stringify(pub)).not.toContain('ada@x.com');
        } finally {
            server.close();
        }
    });
});
