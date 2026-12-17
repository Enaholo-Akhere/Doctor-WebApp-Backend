import crypto from 'crypto';
import axios from 'axios';
import mongoose from 'mongoose';
import { appError } from '@utils/appError';
import { winston_logger } from '@utils/logger';
import { SAYIT, type SayItProduct } from 'config/sayit';
import Subscriber from 'marketing/subscriber.model';
import { SayItMessage, SayItPayment, SayItProfile, SayItThread } from './sayit.models';
import { areaOf, areaText, isAdult, plusActive } from './sayit.service';

/**
 * Say It Plus passes and chat unlocks, through Flutterwave's hosted checkout
 * (the same flow as bookings). A payment counts only after Flutterwave's own
 * verify endpoint confirms it, whether the buyer comes back or the webhook arrives.
 */
const FLW = 'https://api.flutterwave.com/v3';
const secret = () => {
    const k = process.env.FLUTTER_SECRET_KEY;
    if (!k) throw appError({ message: "Payments aren't set up yet. Please try again later.", statusCode: 503 });
    return k;
};

const hashKey = (key: string) => crypto.createHash('sha256').update(key).digest('hex');

/** Back on Say It after paying; the page there verifies with tx_ref and transaction_id. */
const returnUrl = () => `${SAYIT.clientUrl()}/pay/done`;

const startCheckout = async (input: {
    product: SayItProduct;
    email: string;
    name?: string;
    profile?: mongoose.Types.ObjectId;
    thread?: mongoose.Types.ObjectId;
    ip?: string;
}) => {
    const item = SAYIT.products[input.product];
    const txRef = `sayit-${input.product}-${crypto.randomBytes(9).toString('base64url')}`;
    await SayItPayment.create({
        product: input.product,
        profile: input.profile,
        thread: input.thread,
        email: input.email,
        amount: item.amount,
        currency: SAYIT.currency,
        txRef,
        // Only the approximate area is kept, never the IP.
        area: areaOf(input.ip),
    });
    const res = await axios.post(
        `${FLW}/payments`,
        {
            tx_ref: txRef,
            amount: item.amount,
            currency: SAYIT.currency,
            redirect_url: returnUrl(),
            customer: { email: input.email, name: input.name || 'Say It user' },
            customizations: { title: 'CareConnect Say It', description: item.label },
            meta: { product: input.product },
        },
        { headers: { Authorization: `Bearer ${secret()}` }, timeout: 15_000 },
    );
    const link = res.data?.data?.link;
    if (!link) throw appError({ message: "Couldn't start the payment. Please try again.", statusCode: 502 });
    return { link, txRef };
};

/** Plus for the signed-in owner. 18+ only. */
export const plusCheckout = async (userId: string, plan: 'plus7' | 'plus30', ip?: string) => {
    const p = await SayItProfile.findOne({ user: userId });
    if (!p) throw appError({ message: 'Sign in with Google to get your Say It link', statusCode: 404 });
    if (!isAdult(p)) {
        throw appError({ message: `Say It Plus is for people aged ${SAYIT.adultAge} and over.`, statusCode: 403, extras: { reason: 'too-young' } });
    }
    return startCheckout({ product: plan, email: p.email, name: p.displayName, profile: p._id, ip });
};

/** A sender unlocks one conversation. They have no account: the email is for the receipt only. */
export const unlockCheckout = async (key: string, email: string, ip?: string) => {
    const t = await SayItThread.findOne({ keyHash: hashKey(key) });
    if (!t || t.status !== 'open' || t.blocked) throw appError({ message: 'Conversation not found', statusCode: 404 });
    if (t.unlocked || !t.limited) throw appError({ message: 'This chat is already unlimited.', statusCode: 409 });
    return startCheckout({ product: 'unlock', email, thread: t._id, ip });
};

/** What a successful payment buys. Runs once per payment (see verifyPayment). */
const fulfil = async (pay: InstanceType<typeof SayItPayment>) => {
    if (pay.product === 'unlock') {
        await SayItThread.updateOne({ _id: pay.thread }, { unlocked: true });
        return;
    }
    const p = await SayItProfile.findById(pay.profile);
    if (!p) return;
    const now = new Date();
    // Stacks on top of time they already have.
    const from = plusActive(p, now) ? p.plusUntil! : now;
    p.plusUntil = new Date(from.getTime() + SAYIT.products[pay.product as SayItProduct].days * 86_400_000);
    await p.save();
    await Subscriber.updateOne({ email: p.email }, { $addToSet: { tags: 'say-it-plus' } }).catch(() => undefined);
};

type FlwTx = {
    id: number | string;
    tx_ref: string;
    status: string;
    amount: number;
    currency: string;
    app_fee?: number | string;
    charged_amount?: number | string;
    amount_settled?: number | string;
};

/**
 * The fee we bear and what reaches us. `amount_settled` is the truth when
 * present (it is 0 fee when the customer was charged the fee on top);
 * otherwise `app_fee`. Nothing usable: leave it to the estimate.
 */
export const feeFrom = (tx: FlwTx, price: number): { fee?: number; settled?: number } => {
    const round = (n: number) => Math.round(n * 100) / 100;
    const settled = Number(tx.amount_settled);
    if (tx.amount_settled != null && Number.isFinite(settled) && settled > 0) {
        return { fee: round(Math.max(0, price - settled)), settled: round(Math.min(settled, price)) };
    }
    const fee = Number(tx.app_fee);
    const charged = Number(tx.charged_amount);
    if (tx.app_fee == null || !Number.isFinite(fee) || fee < 0) return {};
    // Fee added on top of the price: the customer paid it, not us.
    if (Number.isFinite(charged) && charged >= price + fee) return { fee: 0, settled: price };
    return { fee: round(fee), settled: round(Math.max(0, price - fee)) };
};

/**
 * Confirms a payment with Flutterwave and applies it, exactly once. Checks the
 * transaction is ours (tx_ref), successful, in naira and for the full price.
 */
export const verifyPayment = async ({ transactionId, txRef }: { transactionId: string; txRef: string }) => {
    const pay = await SayItPayment.findOne({ txRef });
    if (!pay) throw appError({ message: 'Payment not found', statusCode: 404 });
    const result = () => ({ product: pay.product, status: pay.status, thread: pay.thread ? String(pay.thread) : null });
    if (pay.status === 'paid') return result();

    let tx: FlwTx | undefined;
    try {
        const res = await axios.get(`${FLW}/transactions/${encodeURIComponent(transactionId)}/verify`, {
            headers: { Authorization: `Bearer ${secret()}` },
            timeout: 15_000,
        });
        tx = res.data?.data;
    } catch (e: any) {
        winston_logger.error(`sayit: verify failed for ${txRef}: ${e?.message}`);
        throw appError({ message: "We couldn't confirm the payment yet. Please try again in a moment.", statusCode: 502 });
    }

    const ok =
        tx &&
        tx.tx_ref === pay.txRef &&
        tx.status === 'successful' &&
        tx.currency === pay.currency &&
        Number(tx.amount) >= pay.amount;
    if (!ok) {
        if (tx?.tx_ref === pay.txRef && tx.status === 'failed') await SayItPayment.updateOne({ _id: pay._id, status: 'pending' }, { status: 'failed' });
        throw appError({ message: "This payment wasn't completed.", statusCode: 402, extras: { reason: 'not-paid' } });
    }

    // Atomic: the page and the webhook can both arrive; only one applies it.
    let claimed;
    try {
        claimed = await SayItPayment.findOneAndUpdate(
            { _id: pay._id, status: { $ne: 'paid' } },
            { status: 'paid', flwId: String(tx!.id), paidAt: new Date(), ...feeFrom(tx!, pay.amount) },
            { new: true },
        );
    } catch (e: any) {
        // That Flutterwave transaction already paid for something else.
        if (e?.code === 11000) throw appError({ message: 'This payment was already used.', statusCode: 409 });
        throw e;
    }
    if (claimed) {
        await fulfil(claimed);
        pay.status = 'paid';
    }
    return result();
};

/**
 * Flutterwave's webhook. The `verif-hash` header must match our secret hash; the
 * body itself is never trusted: the transaction is re-checked with verifyPayment.
 */
export const handleWebhook = async (hash: string | undefined, body: any) => {
    const expected = process.env.FLUTTER_SECRET_WEBHOOK_KEY;
    const given = Buffer.from(String(hash ?? ''));
    const want = Buffer.from(String(expected ?? ''));
    if (!expected || given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
        throw appError({ message: 'Invalid signature', statusCode: 401 });
    }
    const data = body?.data;
    const txRef = String(data?.tx_ref ?? '');
    if (!txRef.startsWith('sayit-') || !data?.id) return { ignored: true };
    if (data.status !== 'successful') return { ignored: true };
    await verifyPayment({ transactionId: String(data.id), txRef });
    return { ok: true };
};

/** Admin: payments and totals. */
export const listPayments = async ({ page = 1 }: { page?: number }) => {
    const limit = 30;
    const q = { status: 'paid' };
    const now = new Date();
    const [rows, total, byProduct, activePlus] = await Promise.all([
        SayItPayment.find(q).sort({ paidAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        SayItPayment.countDocuments(q),
        SayItPayment.aggregate([{ $match: q }, { $group: { _id: '$product', count: { $sum: 1 }, amount: { $sum: '$amount' } } }]),
        SayItProfile.countDocuments({ plusUntil: { $gt: now } }),
    ]);
    const owners = await SayItProfile.find({ _id: { $in: rows.map((r) => r.profile).filter(Boolean) } }).select('handle').lean();
    const handleOf = new Map(owners.map((o) => [String(o._id), o.handle]));
    return {
        payments: rows.map((r) => ({
            id: String(r._id),
            product: r.product,
            label: SAYIT.products[r.product as SayItProduct]?.label ?? r.product,
            amount: r.amount,
            currency: r.currency,
            // Plus buyers are named by their link; unlocks stay anonymous.
            buyer: r.profile ? `@${handleOf.get(String(r.profile)) ?? 'deleted'}` : 'Anonymous sender',
            area: areaText(r.area),
            fee: r.fee ?? estimatedFee(r.amount),
            feeEstimated: r.fee == null,
            net: money(r.amount - (r.fee ?? estimatedFee(r.amount))),
            paidAt: r.paidAt,
        })),
        totals: {
            revenue: byProduct.reduce((n, b) => n + b.amount, 0),
            currency: SAYIT.currency,
            byProduct: byProduct.map((b) => ({ product: b._id, label: SAYIT.products[b._id as SayItProduct]?.label ?? b._id, count: b.count, amount: b.amount })),
            activePlus,
        },
        total,
        page,
        pages: Math.max(1, Math.ceil(total / limit)),
    };
};

// ── Admin analytics ─────────────────────────────────────────────────────

/** Months are counted in Nigerian time (WAT, UTC+1 all year). */
const TZ = 'Africa/Lagos';
const WAT_MS = 3_600_000;
const monthStart = (d: Date, back = 0) => {
    const w = new Date(d.getTime() + WAT_MS);
    return new Date(Date.UTC(w.getUTCFullYear(), w.getUTCMonth() - back, 1) - WAT_MS);
};
const monthKey = (d: Date) => {
    const w = new Date(d.getTime() + WAT_MS);
    return `${w.getUTCFullYear()}-${String(w.getUTCMonth() + 1).padStart(2, '0')}`;
};
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
const PRODUCTS = Object.keys(SAYIT.products) as SayItProduct[];

type Sums = Record<SayItProduct, { count: number; amount: number }>;
const emptySums = (): Sums => Object.fromEntries(PRODUCTS.map((k) => [k, { count: 0, amount: 0 }])) as Sums;

/** Paid totals per product between two times (to is exclusive). */
/** Flutterwave's fee on a payment: the recorded one, or an estimate for older payments. */
const estimatedFee = (amount: number) =>
    Math.min(Math.round(amount * SAYIT.gatewayFee.percent()) / 100, SAYIT.gatewayFee.cap);
const feeExpr = () => ({
    $ifNull: [
        '$fee',
        { $min: [{ $divide: [{ $round: [{ $multiply: ['$amount', SAYIT.gatewayFee.percent()] }, 0] }, 100] }, SAYIT.gatewayFee.cap] },
    ],
});
const money = (n: number) => Math.round(n * 100) / 100;

const sumsBetween = async (from?: Date, to?: Date) => {
    const paidAt: Record<string, Date> = {};
    if (from) paidAt.$gte = from;
    if (to) paidAt.$lt = to;
    const rows = await SayItPayment.aggregate([
        { $match: { status: 'paid', ...(from || to ? { paidAt } : {}) } },
        {
            $group: {
                _id: '$product',
                count: { $sum: 1 },
                amount: { $sum: '$amount' },
                fees: { $sum: feeExpr() },
                estimated: { $sum: { $cond: [{ $eq: [{ $type: '$fee' }, 'missing'] }, 1, 0] } },
            },
        },
    ]);
    const sums = emptySums();
    for (const r of rows) if (sums[r._id as SayItProduct]) sums[r._id as SayItProduct] = { count: r.count, amount: r.amount };
    const gross = rows.reduce((n, r) => n + r.amount, 0);
    const fees = money(rows.reduce((n, r) => n + r.fees, 0));
    return {
        gross,
        fees,
        net: money(gross - fees),
        estimated: rows.reduce((n, r) => n + r.estimated, 0),
        count: rows.reduce((n, r) => n + r.count, 0),
        byProduct: sums,
    };
};

/**
 * Admin: Say It's money in one call. Gross amounts (before Flutterwave's fees),
 * in naira; months in Nigerian time.
 */
export const paymentAnalytics = async (now = new Date()) => {
    const thisMonth = monthStart(now);
    const lastMonth = monthStart(now, 1);
    const sixMonths = monthStart(now, 5);
    // Last month up to the same point, so a half-finished month compares fairly.
    const lastMonthSoFar = new Date(Math.min(lastMonth.getTime() + (now.getTime() - thisMonth.getTime()), thisMonth.getTime()));

    const [lifetime, month, prevSoFar, six, series, areas, checkouts, plusBuyers, activePlus, receivers, limitHits, unlockedChats] = await Promise.all([
        sumsBetween(),
        sumsBetween(thisMonth),
        sumsBetween(lastMonth, lastMonthSoFar),
        sumsBetween(sixMonths),
        SayItPayment.aggregate([
            { $match: { status: 'paid', paidAt: { $gte: sixMonths } } },
            {
                $group: {
                    _id: { month: { $dateToString: { format: '%Y-%m', date: '$paidAt', timezone: TZ } }, product: '$product' },
                    count: { $sum: 1 },
                    amount: { $sum: '$amount' },
                    fees: { $sum: feeExpr() },
                },
            },
        ]),
        SayItPayment.aggregate([
            { $match: { status: 'paid', 'area.country': { $exists: true } } },
            { $group: { _id: { state: '$area.state', country: '$area.country' }, count: { $sum: 1 }, amount: { $sum: '$amount' } } },
            { $sort: { amount: -1, count: -1 } },
            { $limit: 8 },
        ]),
        SayItPayment.aggregate([{ $group: { _id: { product: '$product', paid: { $eq: ['$status', 'paid'] } }, n: { $sum: 1 } } }]),
        SayItPayment.aggregate([
            { $match: { status: 'paid', product: { $in: ['plus7', 'plus30'] } } },
            { $group: { _id: '$profile', n: { $sum: 1 }, amount: { $sum: '$amount' } } },
        ]),
        SayItProfile.countDocuments({ plusUntil: { $gt: now } }),
        SayItThread.distinct('owner').then((o) => o.length),
        // Chats where one side used up its free messages.
        SayItMessage.aggregate([
            { $lookup: { from: SayItThread.collection.name, localField: 'thread', foreignField: '_id', as: 't' } },
            { $match: { 't.limited': true } },
            { $group: { _id: { thread: '$thread', from: '$from' }, n: { $sum: 1 } } },
            { $match: { n: { $gte: SAYIT.freeMessagesPerSide } } },
            { $group: { _id: '$_id.thread' } },
            { $count: 'n' },
        ]).then((r) => r[0]?.n ?? 0),
        SayItThread.countDocuments({ unlocked: true }),
    ]);

    // Six months, oldest first, every month present even with no sales.
    const months = Array.from({ length: 6 }, (_, i) => monthKey(monthStart(now, 5 - i)));
    const monthly = months.map((m) => {
        const byProduct = emptySums();
        let fees = 0;
        for (const r of series) {
            if (r._id.month !== m || !byProduct[r._id.product as SayItProduct]) continue;
            byProduct[r._id.product as SayItProduct] = { count: r.count, amount: r.amount };
            fees += r.fees;
        }
        const gross = PRODUCTS.reduce((n, k) => n + byProduct[k].amount, 0);
        return { month: m, gross, fees: money(fees), net: money(gross - fees), byProduct };
    });

    const started = (product: string) => checkouts.filter((c) => c._id.product === product).reduce((n, c) => n + c.n, 0);
    const paid = (product: string) => checkouts.find((c) => c._id.product === product && c._id.paid)?.n ?? 0;
    const completion = (list: string[]) => pct(list.reduce((n, p) => n + paid(p), 0), list.reduce((n, p) => n + started(p), 0));
    const payingPlus = plusBuyers.length;

    return {
        currency: SAYIT.currency,
        products: PRODUCTS.map((id) => ({ id, label: SAYIT.products[id].label, price: SAYIT.products[id].amount })),
        gross: {
            lifetime: lifetime.gross,
            thisMonth: month.gross,
            lastMonthSoFar: prevSoFar.gross,
            changeVsLastMonth: prevSoFar.gross > 0 ? pct(month.gross - prevSoFar.gross, prevSoFar.gross) : null,
            sixMonths: six.gross,
        },
        /** After Flutterwave's fees. */
        net: { lifetime: lifetime.net, thisMonth: month.net, sixMonths: six.net },
        fees: {
            lifetime: lifetime.fees,
            thisMonth: month.fees,
            sixMonths: six.fees,
            /** Share of gross that went to fees, lifetime. */
            rate: lifetime.gross > 0 ? Math.round((lifetime.fees / lifetime.gross) * 1000) / 10 : null,
            /** Payments from before fees were recorded, whose fee is estimated. */
            estimatedPayments: lifetime.estimated,
            estimateRate: SAYIT.gatewayFee.percent(),
        },
        periods: { thisMonth: month.byProduct, sixMonths: six.byProduct, lifetime: lifetime.byProduct },
        monthly,
        topAreas: areas.map((a) => ({ area: areaText(a._id) ?? 'Unknown', count: a.count, amount: a.amount })),
        insights: {
            activePlus,
            checkoutCompletion: { plus: completion(['plus7', 'plus30']), unlock: completion(['unlock']) },
            plusBuyers: payingPlus,
            repeatPlusBuyers: plusBuyers.filter((b) => b.n > 1).length,
            repeatRate: pct(plusBuyers.filter((b) => b.n > 1).length, payingPlus),
            plusConversion: pct(activePlus, receivers),
            receivers,
            averagePerPlusBuyer: payingPlus ? Math.round(plusBuyers.reduce((n, b) => n + b.amount, 0) / payingPlus) : 0,
            thirtyDayShare: pct(lifetime.byProduct.plus30.count, lifetime.byProduct.plus7.count + lifetime.byProduct.plus30.count),
            chatsAtFreeLimit: limitHits,
            chatsUnlocked: unlockedChats,
            unlockRate: pct(unlockedChats, limitHits),
        },
        generatedAt: now,
    };
};

/** Prices for the Plus page. */
export const prices = () => ({
    currency: SAYIT.currency,
    products: Object.entries(SAYIT.products).map(([id, p]) => ({ id, ...p })),
    freeMessagesPerSide: SAYIT.freeMessagesPerSide,
    adultAge: SAYIT.adultAge,
});
