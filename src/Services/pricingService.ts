import mongoose from 'mongoose';
import PricingSettings from 'models/PricingSettingsSchema';
import { REFUNDS } from 'config/refunds';

/**
 * The one place prices are worked out. Patients only ever receive the final
 * price (doctor's price + cancellation fee) from the API; the fee and the
 * doctor's own price are never sent to them.
 *
 * All money here is integer US cents unless a name says otherwise.
 */

export class PricingError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
        this.name = 'PricingError';
        Object.setPrototypeOf(this, PricingError.prototype);
    }
}

const SETTINGS_ID = 'pricing';
const CACHE_MS = 15_000;
let cache: { rate: number; at: number } | null = null;

export const toCents = (usd: number) => Math.round(usd * 100);

/** The cancellation fee rate for new checkouts (admin setting, 10% until changed). */
export const getCancellationFeeRate = async (): Promise<number> => {
    if (cache && Date.now() - cache.at < CACHE_MS) return cache.rate;
    const doc = await PricingSettings.findById(SETTINGS_ID).lean();
    const rate = doc ? doc.cancellationFeeRate : REFUNDS.defaultCancellationFeeRate;
    cache = { rate, at: Date.now() };
    return rate;
};

export const clearPricingCache = () => {
    cache = null;
};

export const getPricingSettings = async () => {
    const doc = await PricingSettings.findById(SETTINGS_ID).populate({ path: 'history.by', select: 'name email' }).lean();
    return {
        cancellationFeeRate: doc ? doc.cancellationFeeRate : REFUNDS.defaultCancellationFeeRate,
        defaultRate: REFUNDS.defaultCancellationFeeRate,
        maxRate: REFUNDS.maxCancellationFeeRate,
        updatedAt: doc?.updatedAt ?? null,
        history: (doc?.history ?? []).slice(-20).reverse(),
    };
};

/** Admin changes the fee. Applies to checkouts started from now on. */
export const setCancellationFeeRate = async ({ rate, adminId, now = new Date() }: { rate: number; adminId?: string | null; now?: Date }) => {
    if (!Number.isFinite(rate) || rate < 0 || rate > REFUNDS.maxCancellationFeeRate) {
        throw new PricingError(`The cancellation fee must be between 0% and ${Math.round(REFUNDS.maxCancellationFeeRate * 100)}%`);
    }
    // Store whole hundredths of a percent, so 12.5% stays 0.125 exactly.
    const clean = Math.round(rate * 10_000) / 10_000;
    const current = await getCancellationFeeRateFresh();
    const by = adminId && mongoose.isValidObjectId(adminId) ? new mongoose.Types.ObjectId(adminId) : null;
    if (clean !== current) {
        await PricingSettings.updateOne(
            { _id: SETTINGS_ID },
            {
                $set: { cancellationFeeRate: clean, updatedBy: by, updatedAt: now },
                $push: { history: { from: current, to: clean, by, at: now } },
            },
            { upsert: true }
        );
    }
    clearPricingCache();
    return getPricingSettings();
};

const getCancellationFeeRateFresh = async () => {
    clearPricingCache();
    return getCancellationFeeRate();
};

/** How a doctor's price becomes the patient's price. */
export const priceFor = (doctorPriceUsd: number | string | null | undefined, rate: number) => {
    const doctorPriceCents = Math.max(toCents(Number(doctorPriceUsd) || 0), 0);
    const feeCents = Math.round(doctorPriceCents * rate);
    return { doctorPriceCents, feeRate: rate, feeCents, patientPriceCents: doctorPriceCents + feeCents };
};

/** The price a patient sees for a doctor, in USD (e.g. 55 for a $50 doctor at 10%). */
export const patientPriceUsd = (doctorPriceUsd: number | string | null | undefined, rate: number) =>
    priceFor(doctorPriceUsd, rate).patientPriceCents / 100;

/** A processor fee estimate, used only when the real one can't be read. */
export const estimateProcessorFeeCents = (provider: string | undefined, chargedUsdCents: number) => {
    const f = provider === 'flw' ? REFUNDS.estimatedFees.flw : REFUNDS.estimatedFees.stp;
    return Math.max(Math.round((chargedUsdCents * f.percent) / 100 + f.fixedUsd * 100), 0);
};

type Plain = Record<string, any>;
const plain = (doc: any): Plain => (doc && typeof doc.toObject === 'function' ? doc.toObject() : { ...doc });

/** A doctor as patients see it: `ticketPrice` is the final price they pay. */
export const toPublicDoctor = (doc: any, rate: number) => {
    if (!doc) return doc;
    const d = plain(doc);
    if (d.ticketPrice !== undefined && d.ticketPrice !== null && d.ticketPrice !== '') d.ticketPrice = patientPriceUsd(d.ticketPrice, rate);
    return d;
};

export const toPublicDoctors = async (docs: any[]) => {
    const rate = await getCancellationFeeRate();
    return docs.map((d) => toPublicDoctor(d, rate));
};

/** USD the patient paid for a booking (final price), whatever its age. */
export const patientPaidUsdCents = (b: { pricing?: { patientPriceCents?: number } | null; paymentDetail?: any; ticketPrice?: string | number }) => {
    if (b.pricing?.patientPriceCents) return b.pricing.patientPriceCents;
    const base = Number(b.paymentDetail?.baseAmount);
    if (Number.isFinite(base) && base > 0) return toCents(base);
    const price = Number(b.ticketPrice);
    return Number.isFinite(price) && price > 0 ? toCents(price) : 0;
};

/** A booking as the patient sees it: the final price, none of the split. */
export const toPatientBooking = (doc: any) => {
    if (!doc) return doc;
    const b = plain(doc);
    const paid = patientPaidUsdCents(b);
    if (paid) b.ticketPrice = String(paid / 100);
    if (b.doctor && typeof b.doctor === 'object' && 'ticketPrice' in b.doctor) delete b.doctor.ticketPrice;
    delete b.pricing;
    delete b.payment;
    if (b.refund) b.refund = { status: b.refund.status, percent: b.refund.percent, amount: b.refund.amount, currency: b.refund.currency, updatedAt: b.refund.updatedAt };
    return b;
};

/** A booking as the doctor sees it: their own price, no fee or processor details. */
export const toDoctorBooking = (doc: any) => {
    if (!doc) return doc;
    const b = plain(doc);
    if (b.pricing?.doctorPriceCents) b.ticketPrice = String(b.pricing.doctorPriceCents / 100);
    delete b.pricing;
    delete b.payment;
    if (b.paymentDetail) b.paymentDetail = { ...b.paymentDetail, baseAmount: Number(b.ticketPrice) || b.paymentDetail.baseAmount };
    if (b.refund) b.refund = { status: b.refund.status, percent: b.refund.percent, updatedAt: b.refund.updatedAt };
    return b;
};
