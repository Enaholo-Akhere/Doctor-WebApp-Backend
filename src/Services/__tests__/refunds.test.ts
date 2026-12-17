import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

import Booking from 'models/BookingSchema';
import Doctor from 'models/DoctorSchema';
import User from 'models/UserSchema';
import Earning from 'models/EarningSchema';
import Payout, { PayoutCycle } from 'models/PayoutSchema';
import Refund from 'models/RefundSchema';
import FundEntry from 'models/CancellationFundSchema';
import PricingSettings from 'models/PricingSettingsSchema';
import 'models/ReviewSchema';
import { REFUNDS } from 'config/refunds';
import { cancelBookingByPatient, confirmPaidBooking, holdSlot, SchedulingError } from 'Services/schedulingService';
import { doctorEarningsCsv, doctorEarningsForRange, markPayoutPaid, runPayoutCycle, shareOfBooking } from 'Services/earningsService';
import {
    clearPricingCache,
    getCancellationFeeRate,
    priceFor,
    PricingError,
    setCancellationFeeRate,
    toDoctorBooking,
    toPatientBooking,
    toPublicDoctor,
} from 'Services/pricingService';
import { adminCancelRefund, adminRefundBooking, adminRetryRefund, refundQuote, RefundError, runRefundJob } from 'Services/refundService';
import { fundSummary } from 'Services/cancellationFundService';
import { adminPayoutSummary } from 'Services/adminPayoutService';
import { RefundGateway, RefundRequest, setRefundGateway } from 'Services/refundGateway';
import { getDoctorByIdService, updateBookingStatusService } from 'Services/doctorService';

let mongo: MongoMemoryServer;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
    await mongoose.connect(mongo.getUri());
    await Promise.all([Booking.init(), Doctor.init(), User.init(), Earning.init(), Payout.init(), PayoutCycle.init(), Refund.init(), FundEntry.init(), PricingSettings.init()]);
}, 120_000);
afterAll(async () => {
    setRefundGateway(null);
    await mongoose.disconnect();
    await mongo?.stop();
});
afterEach(async () => {
    setRefundGateway(null);
    clearPricingCache();
    await Promise.all(
        [Booking, Doctor, User, Earning, Payout, PayoutCycle, Refund, FundEntry, PricingSettings].map((m) => (m as unknown as mongoose.Model<unknown>).deleteMany({}))
    );
});

const H = 3_600_000;
// Monday 4 Jan 2027, 06:00 UTC. Payout day 22nd, hold 48 h, commission 30%, fee 10%.
const NOW = new Date('2027-01-04T06:00:00.000Z');
const FAR = '2027-01-10T09:00:00.000Z';
const ALL_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

let n = 0;
const createDoctor = (fields: Record<string, unknown> = {}) =>
    Doctor.create({
        email: `rdoc${++n}@example.test`,
        password: 'hashed',
        name: `Doctor ${n}`,
        photo: { imageUrl: 'https://example.test/a.jpg', publicId: 'a' },
        isApproved: 'approved',
        ticketPrice: 50,
        timeSlots: ALL_DAYS.map((day) => ({ day, startingTime: '08:00', endingTime: '18:00' })),
        timezone: 'UTC',
        slotDuration: 30,
        ...fields,
    });
const createPatient = () =>
    User.create({ email: `rpatient${++n}@example.test`, password: 'hashed', name: `Patient ${n}`, photo: { imageUrl: 'https://example.test/p.jpg', publicId: 'p' } });

/** Checkout + payment through the real path: $50 doctor → $55 charged, Stripe's fee $1.90. */
const paid = async (
    doctor: { _id: unknown },
    patient: { _id: unknown },
    start = FAR,
    opts: { fee?: number; currency?: string; amountPaid?: number; platform?: 'stp' | 'flw'; now?: Date } = {}
) => {
    const now = opts.now ?? NOW;
    const { booking } = await holdSlot({ doctorId: String(doctor._id), userId: String(patient._id), start, now, policyVersion: REFUNDS.policyVersion });
    const usd = booking.pricing!.patientPriceCents! / 100;
    await Booking.updateOne(
        { _id: booking._id },
        {
            sessionId: `cs_${booking._id}`,
            paymentPlatform: opts.platform ?? 'stp',
            paymentDetail: { baseAmount: usd, baseCurrency: 'USD', customerCurrency: opts.currency ?? 'USD', amountPaid: opts.amountPaid ?? usd },
        }
    );
    const { booking: confirmed } = await confirmPaidBooking({ _id: booking._id }, now, {
        paymentIntentId: `pi_${booking._id}`,
        processorFeeCents: opts.fee ?? 190,
        processorFeeSource: 'actual',
    });
    return confirmed!;
};

/** A gateway that records calls and answers as told. */
const recordingGateway = (answer: (req: RefundRequest) => 'succeeded' | 'processing' | 'failed' = () => 'succeeded') => {
    const calls: RefundRequest[] = [];
    const g: RefundGateway = {
        async refund(req) {
            calls.push(req);
            const status = answer(req);
            return status === 'failed' ? { status, error: 'card closed' } : { status, providerRefundId: `re_${req.refundId}_${req.attempt}` };
        },
        async check(_p, id) {
            return { status: 'succeeded', providerRefundId: id };
        },
    };
    setRefundGateway(g);
    return calls;
};

const earningOf = (bookingId: unknown) => Earning.findOne({ booking: bookingId, type: 'booking' }).lean();
const fundFor = async (bookingId: unknown) =>
    (await FundEntry.find({ booking: bookingId }).lean()).reduce((s, e) => s + e.amountCents, 0);

// ─────────────────────────────────────────────────────────────────────────────

describe('pricing', () => {
    it('adds the cancellation fee: a $50 doctor costs patients $55', () => {
        expect(priceFor(50, 0.1)).toEqual({ doctorPriceCents: 5000, feeRate: 0.1, feeCents: 500, patientPriceCents: 5500 });
        expect(priceFor('33.33', 0.1).patientPriceCents).toBe(3666);
        expect(priceFor(40, 0).patientPriceCents).toBe(4000);
    });

    it('public profiles show only the final price', async () => {
        const doctor = await createDoctor();
        const { data } = await getDoctorByIdService(String(doctor._id));
        expect((data as any).ticketPrice).toBe(55);
        expect(toPublicDoctor({ name: 'X', ticketPrice: 80 }, 0.1).ticketPrice).toBe(88);
    });

    it('fixes the price when checkout starts and stores the policy the patient agreed to', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const { booking } = await holdSlot({ doctorId: String(doctor._id), userId: String(patient._id), start: FAR, now: NOW, policyVersion: REFUNDS.policyVersion });
        expect(booking.ticketPrice).toBe('50');
        expect(booking.pricing).toMatchObject({ doctorPriceCents: 5000, feeCents: 500, patientPriceCents: 5500, policyVersion: REFUNDS.policyVersion });
        expect(booking.pricing!.policyAcceptedAt).toEqual(NOW);
    });

    it('refuses checkout without agreeing to the current policy', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const base = { doctorId: String(doctor._id), userId: String(patient._id), start: FAR, now: NOW };
        await expect(holdSlot(base)).rejects.toThrow(/agree/i);
        await expect(holdSlot({ ...base, policyVersion: '2020-01-01' })).rejects.toThrow(/updated/i);
        expect(await Booking.countDocuments()).toBe(0);
    });

    it('patients never receive the fee or the doctor price; doctors never see the fee', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient);
        const forPatient = toPatientBooking(b);
        expect(forPatient.ticketPrice).toBe('55');
        expect(forPatient.pricing).toBeUndefined();
        expect(forPatient.payment).toBeUndefined();
        const forDoctor = toDoctorBooking(b);
        expect(forDoctor.ticketPrice).toBe('50');
        expect(forDoctor.pricing).toBeUndefined();
        expect(forDoctor.paymentDetail.baseAmount).toBe(50);
    });

    it('admins change the fee for new checkouts only, within 0–30%, with a history', async () => {
        const [doctor, patient, admin] = await Promise.all([createDoctor(), createPatient(), createPatient()]);
        const before = await paid(doctor, patient);
        expect(await getCancellationFeeRate()).toBe(0.1);

        const settings = await setCancellationFeeRate({ rate: 0.125, adminId: String(admin._id) });
        expect(settings.cancellationFeeRate).toBe(0.125);
        expect(settings.history[0]).toMatchObject({ from: 0.1, to: 0.125 });
        await expect(setCancellationFeeRate({ rate: 0.31 })).rejects.toBeInstanceOf(PricingError);
        await expect(setCancellationFeeRate({ rate: -0.01 })).rejects.toBeInstanceOf(PricingError);

        const after = await paid(doctor, await createPatient(), '2027-01-11T09:00:00.000Z');
        expect(after.pricing!.patientPriceCents).toBe(5625);
        expect((await Booking.findById(before._id))!.pricing!.patientPriceCents).toBe(5500);
    });
});

describe('the split', () => {
    it('takes the processor fee off first, then 70/30; the fee goes to the Cancellation fee account', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient);
        const e = await earningOf(b._id);
        // $55 paid: $5 to the account, $50 − $1.90 = $48.10 split → $33.67 / $14.43.
        expect(e).toMatchObject({ grossCents: 5000, processorFeeCents: 190, commissionCents: 1443, amountCents: 3367, status: 'pending' });
        expect(e!.grossCents - e!.processorFeeCents).toBe(e!.commissionCents + e!.amountCents);
        expect(await fundFor(b._id)).toBe(500);
        const fund = await fundSummary(NOW);
        expect(fund).toMatchObject({ raisedCents: 500, balanceCents: 500, bookings: 1 });
        // The admin Payouts page shows the processing fee next to the commission.
        expect(await adminPayoutSummary(NOW)).toMatchObject({ grossCents: 5000, processorFeeCents: 190, commissionCents: 1443 });
    });

    it('estimates the processor fee when the real one could not be read', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const { booking } = await holdSlot({ doctorId: String(doctor._id), userId: String(patient._id), start: FAR, now: NOW, policyVersion: REFUNDS.policyVersion });
        await Booking.updateOne({ _id: booking._id }, { paymentPlatform: 'stp', paymentDetail: { baseAmount: 55, customerCurrency: 'USD', amountPaid: 55 } });
        await confirmPaidBooking({ _id: booking._id }, NOW);
        const b = await Booking.findById(booking._id).lean();
        // 2.9% of $55 + $0.30 = $1.895 → 190 cents.
        expect(b!.payment).toMatchObject({ processorFeeCents: 190, processorFeeSource: 'estimate' });
    });

    it('bookings sold before pricing keep the old split', () => {
        const old = { _id: new mongoose.Types.ObjectId(), doctor: new mongoose.Types.ObjectId(), ticketPrice: '40' };
        expect(shareOfBooking(old, 0)).toMatchObject({ grossCents: 4000, processorFeeCents: 0, commissionCents: 1200, amountCents: 2800, feeCents: 0 });
    });
});

describe('patient cancellations', () => {
    it('24 h or more before: full refund of everything paid, nothing earned; the account pays the processor fee', async () => {
        const calls = recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient);
        const { refund, quote, booking } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });

        expect(quote).toMatchObject({ tier: 'full', percent: 100, amount: 55, currency: 'USD' });
        expect(refund).toMatchObject({ status: 'succeeded', percent: 100, amount: 55, usdCents: 5500, full: true, reason: 'patient_early' });
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ full: true, paymentIntentId: `pi_${b._id}`, provider: 'stp' });
        expect(booking.refund).toMatchObject({ status: 'succeeded', percent: 100, amount: 55 });
        expect((await earningOf(b._id))!.status).toBe('void');
        // +$5 raised, −$5 returned to the patient, −$1.90 Stripe keeps.
        expect(await fundFor(b._id)).toBe(-190);
        // Months report money out as a positive amount (for the admin chart).
        const month = (await fundSummary(new Date())).months.at(-1)!;
        expect(month).toMatchObject({ inCents: 500, outCents: 690 });
    });

    it('within 24 h: 50% back; the rest goes to the account, then the processor fee, then 70/30', async () => {
        recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient, '2027-01-04T17:00:00.000Z');
        const { refund, quote } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });

        expect(quote).toMatchObject({ tier: 'late', percent: 50, amount: 27.5 });
        expect(refund).toMatchObject({ percent: 50, amount: 27.5, usdCents: 2750, full: false, reason: 'patient_late' });
        // Kept $27.50: $5 to the account, $22.50 − $1.90 = $20.60 split → $14.42 / $6.18.
        expect(await earningOf(b._id)).toMatchObject({ status: 'pending', grossCents: 2250, processorFeeCents: 190, commissionCents: 618, amountCents: 1442 });
        expect(await fundFor(b._id)).toBe(500);
    });

    it('refunds in the currency the patient paid', async () => {
        const calls = recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient, '2027-01-04T17:00:00.000Z', { currency: 'NGN', amountPaid: 82_500, platform: 'flw' });
        const { refund } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
        expect(refund).toMatchObject({ currency: 'NGN', amount: 41_250, provider: 'flw', usdCents: 2750 });
        expect(calls[0]).toMatchObject({ provider: 'flw', amount: 41_250, currency: 'NGN', full: false });
    });

    it('cannot cancel once the appointment has started', async () => {
        recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient, '2027-01-04T17:00:00.000Z');
        const started = new Date('2027-01-04T17:01:00.000Z');
        expect(refundQuote(b, started)).toMatchObject({ canCancel: false, percent: 0 });
        await expect(cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: started })).rejects.toBeInstanceOf(SchedulingError);
        expect(await Refund.countDocuments()).toBe(0);
    });

    it('the quote switches from full to 50% exactly at the 24 h mark', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient);
        const start = b.appointmentStart!.getTime();
        expect(refundQuote(b, new Date(start - 24 * H)).percent).toBe(100);
        expect(refundQuote(b, new Date(start - 24 * H + 1)).percent).toBe(50);
    });

    it('a paid booking without a time is refunded in full', async () => {
        recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient, '2027-01-04T17:00:00.000Z');
        await Booking.updateOne({ _id: b._id }, { needsReschedule: true, $unset: { appointmentStart: 1, appointmentEnd: 1 } });
        const { refund } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
        expect(refund).toMatchObject({ percent: 100, reason: 'unscheduled' });
    });

    it('two cancels at once make one refund', async () => {
        const calls = recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient);
        const args = { bookingId: String(b._id), userId: String(patient._id), now: NOW };
        await Promise.allSettled([cancelBookingByPatient(args), cancelBookingByPatient(args), cancelBookingByPatient(args)]);
        expect(await Refund.countDocuments({ booking: b._id })).toBe(1);
        expect(calls).toHaveLength(1);
    });
});

describe('doctor cancellations', () => {
    it('declining refunds the patient in full, once, even if repeated', async () => {
        const calls = recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient, '2027-01-04T17:00:00.000Z');
        const first = await updateBookingStatusService(String(doctor._id), String(b._id), 'cancelled');
        expect(first.error).toBeUndefined();
        expect((first.data as any).refund).toMatchObject({ status: 'succeeded', percent: 100 });
        expect((first.data as any).pricing).toBeUndefined();
        const again = await updateBookingStatusService(String(doctor._id), String(b._id), 'cancelled');
        expect(again.message).toMatch(/already cancelled/);
        expect(calls).toHaveLength(1);
        expect(await Refund.findOne({ booking: b._id }).lean()).toMatchObject({ reason: 'doctor_cancelled', percent: 100, initiatedBy: { role: 'doctor' } });
        expect((await earningOf(b._id))!.status).toBe('void');
    });

    it('a patient who already cancelled late is not refunded again by a doctor cancel', async () => {
        const calls = recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient, '2027-01-04T17:00:00.000Z');
        await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
        await updateBookingStatusService(String(doctor._id), String(b._id), 'cancelled');
        expect(calls).toHaveLength(1);
    });
});

describe('while CareConnect payments are paused', () => {
    it('holds refunds without sending them, and sends them once payments are back on', async () => {
        const calls = recordingGateway();
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient);
        process.env.BOOKING_PAYMENTS = 'off';
        try {
            const { booking, refund } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
            expect(booking.status).toBe('cancelled');
            expect(refund).toMatchObject({ status: 'pending', attempts: 0, lastError: 'Held: payments are paused' });
            expect(await runRefundJob(new Date(NOW.getTime() + 2 * H))).toEqual({ retried: 0, checked: 0 });
            expect(calls).toHaveLength(0);
        } finally {
            process.env.BOOKING_PAYMENTS = 'on';
        }
        await runRefundJob(new Date(NOW.getTime() + 2 * H));
        expect(calls).toHaveLength(1);
        expect(await Refund.findOne({ booking: b._id }).lean()).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
});

describe('failures and retries', () => {
    it('a failed refund still cancels, is retried by the job, and succeeds without sending twice', async () => {
        let fail = true;
        const calls = recordingGateway(() => (fail ? 'failed' : 'succeeded'));
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient);
        const { booking, refund } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
        expect(booking.status).toBe('cancelled');
        expect(refund).toMatchObject({ status: 'failed', attempts: 1, lastError: 'card closed' });
        expect(refund!.nextAttemptAt!.getTime()).toBe(NOW.getTime() + H);
        // Counts at once: the doctor earns nothing while it's being retried.
        expect((await earningOf(b._id))!.status).toBe('void');

        expect(await runRefundJob(new Date(NOW.getTime() + 30 * 60_000))).toMatchObject({ retried: 0 });
        fail = false;
        await runRefundJob(new Date(NOW.getTime() + H));
        const done = await Refund.findById(refund!._id).lean();
        expect(done).toMatchObject({ status: 'succeeded', attempts: 2 });
        expect(calls.map((c) => c.attempt)).toEqual([0, 1]);
        expect((await Booking.findById(b._id).lean())!.refund!.status).toBe('succeeded');
        await expect(adminRetryRefund(String(refund!._id))).rejects.toBeInstanceOf(RefundError);
    });

    it('stops retrying after the limit; an admin can retry, or mark it not owed, which gives the doctor back their share', async () => {
        recordingGateway(() => 'failed');
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient, '2027-01-04T17:00:00.000Z');
        const { refund } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
        let t = NOW.getTime();
        for (let i = 0; i < 8; i++) {
            t += 20 * H;
            await runRefundJob(new Date(t));
        }
        const r = await Refund.findById(refund!._id).lean();
        expect(r).toMatchObject({ status: 'failed', attempts: REFUNDS.maxAutoAttempts, nextAttemptAt: null });

        expect((await adminRetryRefund(String(r!._id)))!.attempts).toBe(REFUNDS.maxAutoAttempts + 1);
        await expect(adminCancelRefund({ id: String(r!._id), note: '' })).rejects.toThrow(/note/);
        await adminCancelRefund({ id: String(r!._id), note: 'Not owed: the patient attended after all' });
        // No refund counts any more: the late-cancel split is back to "nothing refunded".
        expect(await earningOf(b._id)).toMatchObject({ grossCents: 5000, amountCents: 3367, status: 'pending' });
    });

    it('a failed refund the admin settled another way counts as refunded: shares stay reduced', async () => {
        recordingGateway(() => 'failed');
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient, '2027-01-04T17:00:00.000Z');
        const { refund } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
        expect(refund!.status).toBe('failed');
        const settled = await adminCancelRefund({ id: String(refund!._id), note: 'Bank transfer on 14 Dec', settled: true });
        expect(settled).toMatchObject({ status: 'succeeded', providerRefundId: 'settled_outside', nextAttemptAt: null });
        expect(settled.note).toMatch(/^Refunded another way/);
        expect((await Booking.findById(b._id).lean())!.refund).toMatchObject({ status: 'succeeded', percent: 50 });
        // Same as a 50% refund through the gateway: $14.42 to the doctor.
        expect(await earningOf(b._id)).toMatchObject({ grossCents: 2250, amountCents: 1442 });
    });

    it('a refund the processor is still working on is finished by the job', async () => {
        recordingGateway(() => 'processing');
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paid(doctor, patient);
        const { refund } = await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
        expect(refund!.status).toBe('processing');
        await Refund.updateOne({ _id: refund!._id }, { $set: { updatedAt: new Date(Date.now() - 2 * H) } }, { timestamps: false });
        await runRefundJob(new Date());
        expect((await Refund.findById(refund!._id).lean())!.status).toBe('succeeded');
    });
});

describe('admin refunds and payouts', () => {
    it('refunds part of a completed booking; never more than was paid', async () => {
        recordingGateway();
        const [doctor, patient, admin] = await Promise.all([createDoctor(), createPatient(), createPatient()]);
        const b = await paid(doctor, patient);
        const r = await adminRefundBooking({ bookingId: String(b._id), percent: 20, note: 'Call dropped twice', adminId: String(admin._id) });
        expect(r).toMatchObject({ percent: 20, amount: 11, usdCents: 1100, reason: 'admin', status: 'succeeded' });
        // Kept $44: $5 account, $39 − $1.90 = $37.10 → $25.97 / $11.13.
        expect(await earningOf(b._id)).toMatchObject({ grossCents: 3900, amountCents: 2597, commissionCents: 1113 });
        await expect(adminRefundBooking({ bookingId: String(b._id), percent: 90, note: 'too much', adminId: String(admin._id) })).rejects.toThrow(/80% of this payment/);
        await adminRefundBooking({ bookingId: String(b._id), percent: 80, note: 'Rest of it', adminId: String(admin._id) });
        expect((await Booking.findById(b._id).lean())!.refund).toMatchObject({ percent: 100, status: 'succeeded' });
        expect((await earningOf(b._id))!.status).toBe('void');
    });

    it('a refund after the doctor was paid comes off their next payout, once', async () => {
        recordingGateway();
        const [doctor, patient, admin] = await Promise.all([createDoctor(), createPatient(), createPatient()]);
        const b = await paid(doctor, patient);
        await runPayoutCycle(new Date('2027-01-22T00:07:00.000Z'));
        const statement = await Payout.findOne({ doctor: doctor._id }).lean();
        expect(statement).toMatchObject({ amountCents: 3367, grossCents: 5000, processorFeeCents: 190 });
        await markPayoutPaid({ payoutId: String(statement!._id), adminId: String(admin._id), reference: 'TRF-1' });

        await adminRefundBooking({ bookingId: String(b._id), percent: 100, note: 'Doctor did not join', adminId: String(admin._id) });
        const adj = await Earning.find({ booking: b._id, type: 'adjustment' }).lean();
        expect(adj).toHaveLength(1);
        expect(adj[0]).toMatchObject({ amountCents: -3367, status: 'pending' });

        await runPayoutCycle(new Date('2027-02-22T00:07:00.000Z'));
        // Only a deduction: nothing is paid, it waits for the next consultation.
        expect(await Payout.countDocuments({ doctor: doctor._id, period: '2027-02' })).toBe(0);
    });
});

describe('doctor earnings by period', () => {
    it('totals this month, last month and longer ranges by consultation date', async () => {
        const [doctor, p1, p2, p3] = await Promise.all([createDoctor(), createPatient(), createPatient(), createPatient()]);
        await paid(doctor, p1, '2027-01-10T09:00:00.000Z');
        await paid(doctor, p2, '2027-01-12T09:00:00.000Z');
        const decemberStart = new Date('2026-12-20T09:00:00.000Z');
        await paid(doctor, p3, decemberStart.toISOString(), { now: new Date('2026-12-15T06:00:00.000Z') });

        const now = new Date('2027-01-20T12:00:00.000Z');
        const thisMonth = await doctorEarningsForRange(String(doctor._id), 'this_month', now);
        expect(thisMonth).toMatchObject({ earnedCents: 6734, consultations: 2, processorFeeCents: 380 });
        expect(thisMonth.months).toEqual([{ period: '2027-01', earnedCents: 6734, consultations: 2 }]);
        const last = await doctorEarningsForRange(String(doctor._id), 'last_month', now);
        expect(last).toMatchObject({ earnedCents: 3367, consultations: 1 });
        const three = await doctorEarningsForRange(String(doctor._id), '3m', now);
        expect(three.earnedCents).toBe(10101);
        expect(three.months.map((m) => m.period)).toEqual(['2026-11', '2026-12', '2027-01']);
        expect((await doctorEarningsForRange(String(doctor._id), '12m', now)).months).toHaveLength(12);
        expect((await doctorEarningsForRange(String(doctor._id), 'all', now)).earnedCents).toBe(10101);
    });

    it('exports a period as CSV, one row per consultation, with a total that matches', async () => {
        const [doctor, p1, p2] = await Promise.all([createDoctor(), createPatient(), createPatient()]);
        await paid(doctor, p1, '2027-01-10T09:00:00.000Z');
        await paid(doctor, p2, '2026-12-20T09:00:00.000Z', { now: new Date('2026-12-15T06:00:00.000Z') });
        const csv = await doctorEarningsCsv(String(doctor._id), 'this_month', new Date('2027-01-20T12:00:00.000Z'));
        const lines = csv.trim().split('\r\n');
        expect(lines[0]).toContain('"You earn (USD)"');
        expect(lines).toHaveLength(3); // header, January's consultation, total
        expect(lines[1]).toContain(`"${p1.name}"`);
        expect(lines[1]).toContain('"50.00","1.90","14.43","33.67"');
        expect(lines[2]).toMatch(/^"Total \(excluding cancelled\)","","","50.00","1.90","14.43","33.67"/);
        const all = await doctorEarningsCsv(String(doctor._id), 'all', new Date('2027-01-20T12:00:00.000Z'));
        expect(all.trim().split('\r\n')).toHaveLength(4);
    });
});
