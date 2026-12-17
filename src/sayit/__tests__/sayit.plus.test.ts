import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
    process.env.AUTH_EMAIL = 'hello@careconnect.test';
    process.env.FLUTTER_SECRET_KEY = 'FLWSECK_TEST-x';
    process.env.FLUTTER_SECRET_WEBHOOK_KEY = 'whsec-test';
});

const sendMail = vi.hoisted(() => vi.fn(async () => ({ messageId: '<id>' })));
vi.mock('@utils/message/nodemailer', () => ({ transporter: { sendMail } }));

// Google: a credential here is "email|Full Name".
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
            if (!ids.has(g.email)) ids.set(g.email, String(new mongoose.Types.ObjectId()));
            return { data: { _id: ids.get(g.email), name: g.name, email: g.email }, token: 'access', refreshedToken: 'refresh' };
        }),
    };
});

// Flutterwave: checkout returns a link; verify returns whatever `flwTx` holds.
const flw = vi.hoisted(() => ({ tx: null as null | Record<string, unknown>, posted: [] as any[] }));
vi.mock('axios', () => ({
    default: {
        post: vi.fn(async (_url: string, body: any) => {
            flw.posted.push(body);
            return { data: { status: 'success', data: { link: `https://checkout.flutterwave.test/${body.tx_ref}` } } };
        }),
        get: vi.fn(async () => ({ data: { status: 'success', data: flw.tx } })),
    },
}));

import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Subscriber from 'marketing/subscriber.model';
import { SayItInvite, SayItMessage, SayItPayment, SayItProfile, SayItThread } from 'sayit/sayit.models';
import { getMe, inbox, ownerReply, ownerThread, pinThread, sayItSignIn, senderReply, senderThread, sendMessage } from 'sayit/sayit.service';
import { handleWebhook, listPayments, paymentAnalytics, plusCheckout, unlockCheckout, verifyPayment } from 'sayit/sayit.pay';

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
    flw.tx = null;
    flw.posted = [];
    await Promise.all(
        [Subscriber, SayItProfile, SayItThread, SayItMessage, SayItPayment, SayItInvite].map((m: any) => m.deleteMany({})),
    );
});

const year = new Date().getUTCFullYear();
const LAGOS_IP = '102.89.32.1';

const recipient = async (email = 'ada@x.com', age = 25, ref?: string) => {
    const r = await sayItSignIn({ credential: `${email}|Ada Obi`, birthYear: year - age, ip: LAGOS_IP, ref });
    return { ...r, userId: String((r.data as { _id: string })._id) };
};

const conversation = async (handle: string) => {
    const { key } = await sendMessage({ handle, text: 'You light up every room', ip: LAGOS_IP });
    const t = await SayItThread.findOne().sort({ createdAt: -1 });
    return { key, id: String(t!._id) };
};

/** Pays for the latest checkout as Flutterwave would report it. */
const payLatest = async (over: Record<string, unknown> = {}) => {
    // The order from the most recent checkout sent to Flutterwave.
    const pay = await SayItPayment.findOne({ txRef: flw.posted.at(-1)?.tx_ref });
    flw.tx = { id: 555001, tx_ref: pay!.txRef, status: 'successful', amount: pay!.amount, currency: 'NGN', ...over };
    return verifyPayment({ transactionId: String(flw.tx.id), txRef: pay!.txRef });
};

describe('free chats: 2 messages each side', () => {
    it('lets each side write twice, then asks for Plus or an unlock', async () => {
        const ada = await recipient();
        const { key, id } = await conversation(ada.profile.handle); // sender 1
        await ownerReply(ada.userId, id, 'Thank you so much!'); // owner 1
        await senderReply({ key, text: 'You are welcome, friend', ip: LAGOS_IP }); // sender 2
        await ownerReply(ada.userId, id, 'Who is this? 😄'); // owner 2

        await expect(senderReply({ key, text: 'A secret!', ip: LAGOS_IP })).rejects.toMatchObject({ statusCode: 402 });
        await expect(ownerReply(ada.userId, id, 'Tell me!')).rejects.toMatchObject({ statusCode: 402 });

        expect((await ownerThread(ada.userId, id)).limit).toMatchObject({ unlimited: false, max: 2, sender: 2, owner: 2 });
        expect((await senderThread(key)).limit).toMatchObject({ unlimited: false, sender: 2 });
    });

    it('leaves chats from before the limit unlimited', async () => {
        const ada = await recipient();
        const { key, id } = await conversation(ada.profile.handle);
        await SayItThread.updateOne({ _id: id }, { $unset: { limited: '' } });
        for (let i = 0; i < 3; i++) {
            await ownerReply(ada.userId, id, `Reply number ${i}`);
            await senderReply({ key, text: `Message number ${i}`, ip: LAGOS_IP });
        }
        expect((await ownerThread(ada.userId, id)).limit.unlimited).toBe(true);
    });
});

describe('Say It Plus', () => {
    it('is 18+ only', async () => {
        const teen = await recipient('teen@x.com', 16);
        await expect(plusCheckout(teen.userId, 'plus7')).rejects.toMatchObject({ statusCode: 403 });
        expect((await getMe(teen.userId)).plus.canBuy).toBe(false);
        expect(flw.posted).toHaveLength(0);
    });

    it('charges the configured price in naira and, once paid, makes every chat unlimited', async () => {
        const ada = await recipient();
        const { key, id } = await conversation(ada.profile.handle);
        await ownerReply(ada.userId, id, 'Thanks!');
        await ownerReply(ada.userId, id, 'Really, thanks!');
        await expect(ownerReply(ada.userId, id, 'One more')).rejects.toMatchObject({ statusCode: 402 });

        const { link } = await plusCheckout(ada.userId, 'plus7');
        expect(link).toMatch(/^https:\/\/checkout\.flutterwave\.test\/sayit-plus7-/);
        expect(flw.posted[0]).toMatchObject({ amount: 500, currency: 'NGN', customer: { email: 'ada@x.com' } });

        expect(await payLatest()).toMatchObject({ product: 'plus7', status: 'paid' });
        await ownerReply(ada.userId, id, 'One more');
        await senderReply({ key, text: 'And another from me', ip: LAGOS_IP });
        await senderReply({ key, text: 'And one more from me', ip: LAGOS_IP });

        const me = await getMe(ada.userId);
        expect(me.plus.active).toBe(true);
        expect((await Subscriber.findOne({ email: 'ada@x.com' }))?.tags).toContain('say-it-plus');
    });

    it('stacks a second pass on top of the time left', async () => {
        const ada = await recipient();
        await plusCheckout(ada.userId, 'plus7');
        await payLatest({ id: 1 });
        await plusCheckout(ada.userId, 'plus30');
        await payLatest({ id: 2 });
        const until = (await SayItProfile.findOne())!.plusUntil!.getTime();
        expect(Math.round((until - Date.now()) / 86_400_000)).toBe(37);
    });

    it('refuses a wrong amount, a wrong currency, a failed payment and a reused transaction', async () => {
        const ada = await recipient();
        await plusCheckout(ada.userId, 'plus30');
        await expect(payLatest({ amount: 100 })).rejects.toMatchObject({ statusCode: 402 });
        await expect(payLatest({ currency: 'USD' })).rejects.toMatchObject({ statusCode: 402 });
        await expect(payLatest({ tx_ref: 'sayit-plus30-someoneelse' })).rejects.toMatchObject({ statusCode: 402 });
        await expect(payLatest({ status: 'failed' })).rejects.toMatchObject({ statusCode: 402 });
        expect((await getMe(ada.userId)).plus.active).toBe(false);

        // A good payment counts once, however often it's confirmed.
        await plusCheckout(ada.userId, 'plus7');
        await payLatest({ id: 777 });
        await payLatest({ id: 777 });
        expect(Math.round(((await SayItProfile.findOne())!.plusUntil!.getTime() - Date.now()) / 86_400_000)).toBe(7);

        // The same Flutterwave transaction can't pay for a second order.
        await plusCheckout(ada.userId, 'plus7');
        await expect(payLatest({ id: 777 })).rejects.toMatchObject({ statusCode: 409 });
    });

    it('shows the approximate state to Plus owners only, never the city', async () => {
        const ada = await recipient();
        const { id } = await conversation(ada.profile.handle);
        expect((await ownerThread(ada.userId, id)).area).toBeNull();
        expect((await inbox(ada.userId)).threads[0].area).toBeNull();

        await SayItProfile.updateOne({}, { plusUntil: new Date(Date.now() + 86_400_000) });
        expect((await ownerThread(ada.userId, id)).area).toBe('Lagos, Nigeria');
        expect((await inbox(ada.userId)).threads[0].area).toBe('Lagos, Nigeria');
        expect(JSON.stringify(await ownerThread(ada.userId, id))).not.toContain(LAGOS_IP);

        // Messages from before the sender notice carry no area.
        await SayItThread.updateOne({ _id: id }, { $unset: { senderArea: '' } });
        expect((await ownerThread(ada.userId, id)).area).toBeNull();
    });

    it('pins favourites to the top, for Plus only', async () => {
        const ada = await recipient();
        const first = await conversation(ada.profile.handle);
        await conversation(ada.profile.handle);
        await expect(pinThread(ada.userId, first.id, true)).rejects.toMatchObject({ statusCode: 402 });
        await SayItProfile.updateOne({}, { plusUntil: new Date(Date.now() + 86_400_000) });
        await pinThread(ada.userId, first.id, true);
        expect((await inbox(ada.userId)).threads[0]).toMatchObject({ id: first.id, pinned: true });
    });
});

describe('a sender unlocking one chat', () => {
    it('needs no account, and unlocks just that conversation', async () => {
        const ada = await recipient();
        const one = await conversation(ada.profile.handle);
        const two = await conversation(ada.profile.handle);
        await senderReply({ key: one.key, text: 'Second message here', ip: LAGOS_IP });
        await expect(senderReply({ key: one.key, text: 'Third message', ip: LAGOS_IP })).rejects.toMatchObject({ statusCode: 402 });

        await unlockCheckout(one.key, 'friend@mail.com');
        expect(flw.posted[0]).toMatchObject({ amount: 200, customer: { email: 'friend@mail.com' } });
        // The redirect never carries the secret conversation key.
        expect(JSON.stringify(flw.posted[0])).not.toContain(one.key);
        expect(await payLatest()).toMatchObject({ product: 'unlock', status: 'paid' });

        await senderReply({ key: one.key, text: 'Third message', ip: LAGOS_IP });
        await ownerReply(ada.userId, one.id, 'Reply one');
        await ownerReply(ada.userId, one.id, 'Reply two');
        await ownerReply(ada.userId, one.id, 'Reply three');
        await senderReply({ key: two.key, text: 'Second in chat two', ip: LAGOS_IP });
        await expect(senderReply({ key: two.key, text: 'Third in chat two', ip: LAGOS_IP })).rejects.toMatchObject({ statusCode: 402 });
        // A receipt email is not a marketing lead.
        expect(await Subscriber.exists({ email: 'friend@mail.com' })).toBeNull();
        await expect(unlockCheckout(one.key, 'friend@mail.com')).rejects.toMatchObject({ statusCode: 409 });
    });
});

describe('the Flutterwave webhook', () => {
    it('ignores a bad signature, and re-checks the payment with Flutterwave before applying it', async () => {
        const ada = await recipient();
        await plusCheckout(ada.userId, 'plus7');
        const pay = (await SayItPayment.findOne())!;
        const body = { event: 'charge.completed', data: { id: 999, tx_ref: pay.txRef, status: 'successful', amount: 500, currency: 'NGN' } };

        await expect(handleWebhook('wrong', body)).rejects.toMatchObject({ statusCode: 401 });
        // Flutterwave's own record says it failed: the body's "successful" isn't trusted.
        flw.tx = { ...body.data, status: 'failed' };
        await expect(handleWebhook('whsec-test', body)).rejects.toMatchObject({ statusCode: 402 });
        expect((await getMe(ada.userId)).plus.active).toBe(false);

        flw.tx = body.data;
        expect(await handleWebhook('whsec-test', body)).toEqual({ ok: true });
        expect((await getMe(ada.userId)).plus.active).toBe(true);
        expect(await handleWebhook('whsec-test', { data: { id: 1, tx_ref: 'tx-booking-1', status: 'successful' } })).toEqual({ ignored: true });

        const report = await listPayments({});
        expect(report.totals).toMatchObject({ revenue: 500, activePlus: 1 });
        expect(report.payments[0]).toMatchObject({ buyer: `@${ada.profile.handle}`, amount: 500 });
    });
});

describe('invite reward', () => {
    it('gives 7 days of Plus once, when 3 friends make their own link', async () => {
        const ada = await recipient();
        await recipient('b@x.com', 22, ada.profile.handle);
        await recipient('c@x.com', 22, ada.profile.handle);
        expect((await getMe(ada.userId)).invites).toMatchObject({ joined: 2, needed: 3, rewarded: false });
        await recipient('d@x.com', 22, ada.profile.handle);
        // Signing in again, or more friends, adds nothing more.
        await recipient('d@x.com', 22, ada.profile.handle);
        await recipient('e@x.com', 22, ada.profile.handle);

        const me = await getMe(ada.userId);
        expect(me.invites).toMatchObject({ joined: 4, rewarded: true });
        expect(Math.round((new Date(me.plus.until!).getTime() - Date.now()) / 86_400_000)).toBe(7);
    });

    it('counts invites for under-18s but gives them no Plus', async () => {
        const teen = await recipient('teen@x.com', 16);
        for (const e of ['b@x.com', 'c@x.com', 'd@x.com']) await recipient(e, 22, teen.profile.handle);
        expect((await getMe(teen.userId)).plus.active).toBe(false);
    });
});

describe('the shared Flutterwave webhook URL', () => {
    // Flutterwave allows one webhook URL per account; it points at the booking webhook.
    it('passes Say It payments from the booking webhook to Say It', async () => {
        const { flutterwaveWebhook } = await import('Controllers/Bookings/flutterwaveBookingController');
        const ada = await recipient();
        await plusCheckout(ada.userId, 'plus7');
        const pay = (await SayItPayment.findOne({ txRef: flw.posted.at(-1)?.tx_ref }))!;
        const body = { event: 'charge.completed', data: { id: 4242, tx_ref: pay.txRef, status: 'successful', amount: 500, currency: 'NGN' } };
        flw.tx = body.data;
        const call = async (hash: string) => {
            const res: any = { code: 0, status(c: number) { this.code = c; return this; }, end() { return this; } };
            await flutterwaveWebhook({ headers: { 'verif-hash': hash }, body } as any, res);
            return res.code;
        };

        expect(await call('wrong')).toBe(401);
        expect((await getMe(ada.userId)).plus.active).toBe(false);
        expect(await call('whsec-test')).toBe(200);
        expect((await getMe(ada.userId)).plus.active).toBe(true);
        // Flutterwave retries are harmless.
        expect(await call('whsec-test')).toBe(200);
    });
});

describe('revenue analytics', () => {
    it('stores only the approximate area of a checkout, and shows it in the payments list', async () => {
        const ada = await recipient();
        await plusCheckout(ada.userId, 'plus7', '197.210.54.12');
        const pay = (await SayItPayment.findOne({ txRef: flw.posted.at(-1)?.tx_ref }).lean())!;
        expect(pay.area).toMatchObject({ state: 'Rivers', country: 'NG' });
        expect(JSON.stringify(pay)).not.toContain('197.210');
        await payLatest();
        expect((await listPayments({})).payments[0].area).toBe('Rivers, Nigeria');
    });

    it('adds up lifetime, this month (vs the same days last month), six months, and the 500 vs 1,500 split', async () => {
        for (const e of ['a@x.com', 'b@x.com', 'c@x.com']) await recipient(e);
        // 20 March 2027, 12:00 in Lagos.
        const now = new Date('2027-03-20T11:00:00.000Z');
        const at = (iso: string) => new Date(iso);
        let n = 0;
        const sale = (product: string, profile: unknown, paidAt: Date, area?: object, status = 'paid') =>
            SayItPayment.create({ product, profile, amount: ({ plus7: 500, plus30: 1500, unlock: 200 } as any)[product], currency: 'NGN', txRef: `sayit-t-${++n}xxxx`, status, paidAt, area });
        const pa = (await SayItProfile.findOne({ email: 'a@x.com' }))!._id;
        const pb = (await SayItProfile.findOne({ email: 'b@x.com' }))!._id;
        const pc = (await SayItProfile.findOne({ email: 'c@x.com' }))!._id;
        const lagos = { state: 'Lagos', country: 'NG' };
        await Promise.all([
            sale('plus7', pa, at('2027-03-05T10:00:00Z'), lagos), // this month
            sale('plus30', pb, at('2027-03-10T10:00:00Z'), lagos), // this month
            sale('unlock', null, at('2027-03-31T22:59:00Z')), // still March in Lagos, but after "now": counts in the month, not the comparison
            sale('plus7', pa, at('2027-02-10T10:00:00Z'), { state: 'Rivers', country: 'NG' }), // last month, before day 20
            sale('plus7', pc, at('2027-02-25T10:00:00Z')), // last month, after day 20
            sale('plus30', pc, at('2026-09-15T10:00:00Z')), // more than six months ago
            // 1 March 00:30 in Lagos is still 28 Feb in UTC: it belongs to March.
            sale('plus7', pb, at('2027-02-28T23:30:00Z')),
            sale('plus7', pb, at('2027-03-01T00:00:00Z'), undefined, 'pending'), // never paid
        ]);

        const r = await paymentAnalytics(now);
        expect(r.gross).toMatchObject({ lifetime: 500 + 1500 + 200 + 500 + 500 + 1500 + 500, thisMonth: 500 + 1500 + 200 + 500, sixMonths: 500 + 1500 + 200 + 500 + 500 + 500, lastMonthSoFar: 500 });
        expect(r.gross.changeVsLastMonth).toBe(440);
        expect(r.monthly.map((m) => m.month)).toEqual(['2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03']);
        expect(r.monthly.map((m) => m.gross)).toEqual([0, 0, 0, 0, 1000, 2700]);
        expect(r.monthly[5].byProduct).toMatchObject({ plus7: { count: 2, amount: 1000 }, plus30: { count: 1, amount: 1500 }, unlock: { count: 1, amount: 200 } });
        expect(r.periods.lifetime).toMatchObject({ plus7: { count: 4 }, plus30: { count: 2 } });
        expect(r.insights.thirtyDayShare).toBe(33.3);
        // a, b and c bought Plus; a and b more than once (c twice too).
        expect(r.insights).toMatchObject({ plusBuyers: 3, repeatPlusBuyers: 3, repeatRate: 100 });
        // 7 paid of 8 checkouts for Plus.
        expect(r.insights.checkoutCompletion.plus).toBe(85.7);
        expect(r.topAreas[0]).toMatchObject({ area: 'Lagos, Nigeria', count: 2, amount: 2000 });
    });

    it('counts chats that used up their free messages and how many were unlocked', async () => {
        const ada = await recipient();
        const one = await conversation(ada.profile.handle);
        await senderReply({ key: one.key, text: 'Second one', ip: LAGOS_IP });
        await conversation(ada.profile.handle);
        await SayItThread.updateOne({ _id: one.id }, { unlocked: true });
        const r = await paymentAnalytics();
        expect(r.insights).toMatchObject({ chatsAtFreeLimit: 1, chatsUnlocked: 1, unlockRate: 100, receivers: 1 });
        expect(r.gross.lifetime).toBe(0);
        expect(r.monthly).toHaveLength(6);
        expect(r.net.lifetime).toBe(0);
        expect(r.fees.rate).toBeNull();
    });

    it('records Flutterwave’s real fee on each payment, and works out net revenue', async () => {
        const ada = await recipient();
        // Settled amount given: the fee is what didn't reach us.
        await plusCheckout(ada.userId, 'plus30');
        await payLatest({ id: 9001, app_fee: 32.25, amount_settled: 1467.75 });
        // Only the fee given.
        await plusCheckout(ada.userId, 'plus7');
        await payLatest({ id: 9002, app_fee: 10.75 });
        // The customer was charged the fee on top: it cost us nothing.
        await plusCheckout(ada.userId, 'plus7');
        await payLatest({ id: 9003, app_fee: 10.75, charged_amount: 510.75 });
        // An older payment, from before fees were recorded: estimated at 2.15%.
        await SayItPayment.create({ product: 'unlock', amount: 200, currency: 'NGN', txRef: 'sayit-old-xxxx', status: 'paid', paidAt: new Date() });

        const stored = await SayItPayment.find({ flwId: { $in: ['9001', '9002', '9003'] } }).sort({ flwId: 1 }).lean();
        expect(stored.map((p) => [p.fee, p.settled])).toEqual([[32.25, 1467.75], [10.75, 489.25], [0, 500]]);

        const r = await paymentAnalytics();
        const fees = 32.25 + 10.75 + 0 + 4.3;
        expect(r.gross.lifetime).toBe(2700);
        expect(r.fees).toMatchObject({ lifetime: fees, thisMonth: fees, estimatedPayments: 1, estimateRate: 2.15 });
        expect(r.net).toMatchObject({ lifetime: 2700 - fees, thisMonth: 2700 - fees, sixMonths: 2700 - fees });
        expect(r.fees.rate).toBe(1.8); // 47.30 of 2,700
        expect(r.monthly[5]).toMatchObject({ gross: 2700, fees, net: 2700 - fees });

        const list = (await listPayments({})).payments;
        expect(list.find((p) => p.product === 'unlock')).toMatchObject({ fee: 4.3, feeEstimated: true, net: 195.7 });
        expect(list.find((p) => p.product === 'plus30')).toMatchObject({ fee: 32.25, feeEstimated: false, net: 1467.75 });
    });
});
