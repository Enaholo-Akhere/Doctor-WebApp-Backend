import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

import Booking from 'models/BookingSchema';
import Doctor from 'models/DoctorSchema';
import User from 'models/UserSchema';
import Earning from 'models/EarningSchema';
import Payout, { PayoutCycle } from 'models/PayoutSchema';
import { cancelBookingByPatient, confirmPaidBooking, releaseSlotForCancellation, rescheduleBooking } from 'Services/schedulingService';
import {
    cutoffOf,
    doctorEarningsSummary,
    markPayoutPaid,
    nextPayoutDate,
    PayoutError,
    reconcileEarnings,
    runPayoutCycle,
    splitFee,
    syncEarningForBooking,
} from 'Services/earningsService';
import { getMyPayoutAccount, revealPayoutAccount, saveMyPayoutAccount } from 'Services/payoutAccountService';
import { adminPayoutsCsv, adminPayoutSummary } from 'Services/adminPayoutService';
import { decryptField, encryptField } from '@utils/fieldCrypto';

let mongo: MongoMemoryServer;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
    await mongoose.connect(mongo.getUri());
    await Promise.all([Booking.init(), Doctor.init(), User.init(), Earning.init(), Payout.init(), PayoutCycle.init()]);
}, 120_000);
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});
afterEach(async () => {
    await Promise.all([
        Booking.deleteMany({}),
        Doctor.deleteMany({}),
        User.deleteMany({}),
        Earning.deleteMany({}),
        Payout.deleteMany({}),
        PayoutCycle.deleteMany({}),
    ]);
    process.env.PAYOUT_ENCRYPTION_KEY = KEY;
});

const KEY = crypto.randomBytes(32).toString('base64');
process.env.PAYOUT_ENCRYPTION_KEY = KEY;

const H = 3_600_000;
const DAY = 24 * H;
// Monday 4 Jan 2027. Payout day is the 22nd; hold is 48 h; commission 30%.
const NOW = new Date('2027-01-04T06:00:00.000Z');
const ALL_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

let n = 0;
const createDoctor = (fields: Record<string, unknown> = {}) =>
    Doctor.create({
        email: `doc${++n}@example.test`,
        password: 'hashed',
        name: `Doctor ${n}`,
        photo: { imageUrl: 'https://example.test/a.jpg', publicId: 'a' },
        isApproved: 'approved',
        ticketPrice: 40,
        timeSlots: ALL_DAYS.map((day) => ({ day, startingTime: '08:00', endingTime: '18:00' })),
        timezone: 'UTC',
        slotDuration: 30,
        ...fields,
    });
const createPatient = () =>
    User.create({
        email: `patient${++n}@example.test`,
        password: 'hashed',
        name: `Patient ${n}`,
        photo: { imageUrl: 'https://example.test/p.jpg', publicId: 'p' },
    });

/** A booking paid through the normal confirmation path (which writes the earning). */
const paidBooking = async (
    doctor: { _id: unknown },
    patient: { _id: unknown },
    start: string | null,
    opts: { baseAmount?: number; ticketPrice?: string; now?: Date } = {}
) => {
    const s = start ? new Date(start) : null;
    const b = await Booking.create({
        doctor: doctor._id,
        user: patient._id,
        ticketPrice: opts.ticketPrice ?? '40',
        sessionId: `cs_${new mongoose.Types.ObjectId()}`,
        status: 'pending',
        isPaid: false,
        paymentDetail: opts.baseAmount ? { baseAmount: opts.baseAmount, baseCurrency: 'USD' } : undefined,
        ...(s ? { appointmentStart: s, appointmentEnd: new Date(s.getTime() + 30 * 60_000) } : {}),
    });
    const { booking } = await confirmPaidBooking({ _id: b._id }, opts.now ?? NOW);
    return booking!;
};

const earningOf = (bookingId: unknown) => Earning.findOne({ booking: bookingId, type: 'booking' }).lean();

// ─────────────────────────────────────────────────────────────────────────────
describe('money maths and dates', () => {
    it('keeps 30% and gives the doctor 70%, in whole cents', () => {
        expect(splitFee(4000)).toEqual({ grossCents: 4000, processorFeeCents: 0, commissionRate: 0.3, commissionCents: 1200, amountCents: 2800 });
        // The processor's fee comes off first: ($40 − $1.46) × 70%.
        expect(splitFee(4000, 0.3, 146)).toEqual({ grossCents: 4000, processorFeeCents: 146, commissionRate: 0.3, commissionCents: 1156, amountCents: 2698 });
        // $33.33: commission rounds to the nearest cent and the two parts always add up.
        const odd = splitFee(3333);
        expect(odd.commissionCents).toBe(1000);
        expect(odd.commissionCents + odd.amountCents).toBe(3333);
    });

    it('pays on the 22nd: this month before the day, next month on or after it', () => {
        expect(cutoffOf('2027-01').toISOString()).toBe('2027-01-22T00:00:00.000Z');
        expect(nextPayoutDate(new Date('2027-01-04T00:00:00Z')).toISOString()).toBe('2027-01-22T00:00:00.000Z');
        expect(nextPayoutDate(new Date('2027-01-22T00:00:00Z')).toISOString()).toBe('2027-02-22T00:00:00.000Z');
        expect(nextPayoutDate(new Date('2027-12-25T00:00:00Z')).toISOString()).toBe('2028-01-22T00:00:00.000Z');
    });
});

describe('earnings ledger', () => {
    it('a paid booking earns the doctor 70%, ready 48 h after the consultation ends', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paidBooking(doctor, patient, '2027-01-10T09:00:00.000Z');
        const e = await earningOf(b._id);
        expect(e).toMatchObject({ grossCents: 4000, commissionCents: 1200, amountCents: 2800, status: 'pending' });
        expect(e!.availableAt!.toISOString()).toBe('2027-01-12T09:30:00.000Z');
    });

    it('uses the USD base price stored at payment, falling back to the booking price', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const withBase = await paidBooking(doctor, patient, '2027-01-10T09:00:00.000Z', { baseAmount: 55 });
        const withoutBase = await paidBooking(doctor, patient, '2027-01-10T10:00:00.000Z', { ticketPrice: '25' });
        expect((await earningOf(withBase._id))!.amountCents).toBe(3850);
        expect((await earningOf(withoutBase._id))!.amountCents).toBe(1750);
    });

    it('never creates two lines for one booking, even with repeated and simultaneous syncs', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paidBooking(doctor, patient, '2027-01-10T09:00:00.000Z');
        await Promise.all(Array.from({ length: 5 }, () => syncEarningForBooking(b._id, NOW)));
        // A second payment webhook must not add another line either.
        await confirmPaidBooking({ _id: b._id }, NOW);
        expect(await Earning.countDocuments({ booking: b._id })).toBe(1);
    });

    it('unpaid bookings earn nothing', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await Booking.create({ doctor: doctor._id, user: patient._id, ticketPrice: '40', sessionId: 'x', status: 'pending', isPaid: false });
        expect(await syncEarningForBooking(b._id, NOW)).toBeNull();
        expect(await Earning.countDocuments()).toBe(0);
    });

    it('a paid booking without a time waits, and becomes ready once it is scheduled', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paidBooking(doctor, patient, null);
        expect((await earningOf(b._id))!.availableAt).toBeNull();
        await rescheduleBooking({ bookingId: String(b._id), userId: String(patient._id), start: '2027-01-11T10:00:00.000Z', now: NOW });
        expect((await earningOf(b._id))!.availableAt!.toISOString()).toBe('2027-01-13T10:30:00.000Z');
    });

    it('rescheduling moves the ready date', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paidBooking(doctor, patient, '2027-01-10T09:00:00.000Z');
        await Booking.updateOne({ _id: b._id }, { slotKey: `${doctor._id}|${new Date('2027-01-10T09:00:00.000Z').toISOString()}` });
        await rescheduleBooking({ bookingId: String(b._id), userId: String(patient._id), start: '2027-01-25T09:00:00.000Z', now: NOW });
        expect((await earningOf(b._id))!.availableAt!.toISOString()).toBe('2027-01-27T09:30:00.000Z');
    });

    it('a patient cancellation voids the earning', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paidBooking(doctor, patient, '2027-01-10T09:00:00.000Z');
        await cancelBookingByPatient({ bookingId: String(b._id), userId: String(patient._id), now: NOW });
        expect((await earningOf(b._id))!.status).toBe('void');
    });

    it('a doctor cancellation voids the earning', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const b = await paidBooking(doctor, patient, '2027-01-10T09:00:00.000Z');
        await Booking.updateOne({ _id: b._id }, { status: 'cancelled' });
        await releaseSlotForCancellation(b._id, 'doctor', NOW);
        expect((await earningOf(b._id))!.status).toBe('void');
    });

    it('reconcile fills gaps for bookings paid since payouts launched, but not older ones', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        const recent = await paidBooking(doctor, patient, '2027-01-10T09:00:00.000Z');
        await Earning.deleteMany({}); // e.g. the sync failed
        // Paid before this feature: no confirmedAt.
        await Booking.create({ doctor: doctor._id, user: patient._id, ticketPrice: '40', sessionId: 'old', status: 'approved', isPaid: true });
        expect(await reconcileEarnings(NOW)).toBe(1);
        expect(await earningOf(recent._id)).not.toBeNull();
        expect(await Earning.countDocuments()).toBe(1);
    });
});

describe('monthly payout cycle', () => {
    const ON_THE_22ND = new Date('2027-01-22T00:07:00.000Z');

    it('does nothing before the payout day', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        await paidBooking(doctor, patient, '2027-01-10T09:00:00.000Z');
        const r = await runPayoutCycle(new Date('2027-01-21T23:59:00.000Z'));
        expect(r.ran).toBe(false);
        expect(await Payout.countDocuments()).toBe(0);
    });

    it('on the 22nd puts every ready earning on one statement per doctor; later ones wait', async () => {
        const [a, b, patient] = await Promise.all([createDoctor(), createDoctor(), createPatient()]);
        await paidBooking(a, patient, '2027-01-08T09:00:00.000Z');
        await paidBooking(a, patient, '2027-01-12T09:00:00.000Z');
        const late = await paidBooking(a, patient, '2027-01-21T09:00:00.000Z'); // ready 23 Jan: next month
        await paidBooking(b, patient, '2027-01-15T09:00:00.000Z');

        const r = await runPayoutCycle(ON_THE_22ND);
        expect(r).toMatchObject({ ran: true, period: '2027-01', statementCount: 2, totalCents: 2800 * 3 });

        const pa = await Payout.findOne({ doctor: a._id }).lean();
        expect(pa).toMatchObject({ period: '2027-01', status: 'due', amountCents: 5600, grossCents: 8000, commissionCents: 2400, earningCount: 2 });
        expect((await earningOf(late._id))!.status).toBe('pending');
        expect(await Earning.countDocuments({ status: 'in_payout' })).toBe(3);
    });

    it('runs once per month even if triggered repeatedly or at the same moment', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        await paidBooking(doctor, patient, '2027-01-08T09:00:00.000Z');
        await Promise.all([runPayoutCycle(ON_THE_22ND), runPayoutCycle(ON_THE_22ND), runPayoutCycle(ON_THE_22ND)]);
        const again = await runPayoutCycle(new Date('2027-01-22T05:07:00.000Z'));
        expect(again.ran).toBe(false);
        expect(await Payout.countDocuments()).toBe(1);
        expect((await Payout.findOne().lean())!.amountCents).toBe(2800);
        expect(await PayoutCycle.countDocuments({ period: '2027-01' })).toBe(1);
    });

    it('catches up if the server was asleep on the 22nd', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        await paidBooking(doctor, patient, '2027-01-08T09:00:00.000Z');
        // Consultations after the cutoff stay for next month, even when running late.
        const afterCutoff = await paidBooking(doctor, patient, '2027-01-23T09:00:00.000Z');
        const r = await runPayoutCycle(new Date('2027-01-26T10:00:00.000Z'));
        expect(r.ran).toBe(true);
        expect((await Payout.findOne().lean())!.amountCents).toBe(2800);
        expect((await earningOf(afterCutoff._id))!.status).toBe('pending');
    });

    it('next month picks up what was left', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        await paidBooking(doctor, patient, '2027-01-08T09:00:00.000Z');
        await paidBooking(doctor, patient, '2027-01-21T09:00:00.000Z');
        await runPayoutCycle(ON_THE_22ND);
        await runPayoutCycle(new Date('2027-02-22T00:07:00.000Z'));
        const periods = (await Payout.find().sort({ period: 1 }).lean()).map((p) => [p.period, p.amountCents]);
        expect(periods).toEqual([
            ['2027-01', 2800],
            ['2027-02', 2800],
        ]);
    });

    it('marking a statement paid closes it and its earnings, once', async () => {
        const [doctor, patient, admin] = await Promise.all([createDoctor(), createPatient(), createPatient()]);
        const b = await paidBooking(doctor, patient, '2027-01-08T09:00:00.000Z');
        await runPayoutCycle(ON_THE_22ND);
        const p = (await Payout.findOne().lean())!;
        const paid = await markPayoutPaid({ payoutId: String(p._id), adminId: String(admin._id), reference: '  TRF-123  ', now: ON_THE_22ND });
        expect(paid).toMatchObject({ status: 'paid', reference: 'TRF-123' });
        expect((await earningOf(b._id))!.status).toBe('paid');

        const again = await markPayoutPaid({ payoutId: String(p._id), adminId: String(admin._id), reference: 'x2' }).catch((e) => e);
        expect(again).toBeInstanceOf(PayoutError);
        expect(again.status).toBe(409);
        const missing = await markPayoutPaid({ payoutId: String(new mongoose.Types.ObjectId()), adminId: String(admin._id), reference: 'x' }).catch((e) => e);
        expect(missing.status).toBe(404);
    });

    it('a cancellation after payout is deducted once from the next statement', async () => {
        const [doctor, patient, admin] = await Promise.all([createDoctor(), createPatient(), createPatient()]);
        const b = await paidBooking(doctor, patient, '2027-01-08T09:00:00.000Z');
        await runPayoutCycle(ON_THE_22ND);
        const p = (await Payout.findOne().lean())!;
        await markPayoutPaid({ payoutId: String(p._id), adminId: String(admin._id), reference: 'TRF-1' });

        // Later (e.g. an admin-confirmed no-show) the booking is cancelled.
        await Booking.updateOne({ _id: b._id }, { status: 'cancelled' });
        await Promise.all([syncEarningForBooking(b._id), syncEarningForBooking(b._id), syncEarningForBooking(b._id)]);
        const adjustments = await Earning.find({ type: 'adjustment' }).lean();
        expect(adjustments).toHaveLength(1);
        expect(adjustments[0].amountCents).toBe(-2800);

        // February: one new $28 consultation minus the $28 deduction = nothing to pay, so no statement; carried over.
        await paidBooking(doctor, patient, '2027-02-05T09:00:00.000Z', { now: new Date('2027-02-01T00:00:00Z') });
        await runPayoutCycle(new Date('2027-02-22T00:07:00.000Z'));
        expect(await Payout.countDocuments({ period: '2027-02' })).toBe(0);

        // March: a $40 consultation brings the balance back above zero.
        await paidBooking(doctor, patient, '2027-03-05T09:00:00.000Z', { now: new Date('2027-03-01T00:00:00Z') });
        await runPayoutCycle(new Date('2027-03-22T00:07:00.000Z'));
        expect((await Payout.findOne({ period: '2027-03' }).lean())!.amountCents).toBe(2800);
    });
});

describe('dashboards', () => {
    it('doctor summary splits earnings into next payout, later, on a statement and paid', async () => {
        const [doctor, patient, admin] = await Promise.all([createDoctor(), createPatient(), createPatient()]);
        await paidBooking(doctor, patient, '2027-01-08T09:00:00.000Z');
        await runPayoutCycle(new Date('2027-01-22T00:07:00.000Z'));
        const p = (await Payout.findOne().lean())!;
        await markPayoutPaid({ payoutId: String(p._id), adminId: String(admin._id), reference: 'TRF-1' });

        const feb = new Date('2027-02-01T00:00:00Z');
        await paidBooking(doctor, patient, '2027-02-10T09:00:00.000Z', { now: feb }); // next payout (20 Feb)
        await paidBooking(doctor, patient, '2027-02-25T09:00:00.000Z', { now: feb }); // after it
        await paidBooking(doctor, patient, null, { now: feb }); // no time yet

        const s = await doctorEarningsSummary(doctor._id, feb);
        expect(s).toMatchObject({
            commissionRate: 0.3,
            nextPayoutCents: 2800,
            laterCents: 5600,
            onStatementCents: 0,
            paidCents: 2800,
            lifetimeGrossCents: 16000,
            lifetimeCommissionCents: 4800,
            consultations: 4,
        });
        expect(s.nextPayoutDate.toISOString()).toBe('2027-02-22T00:00:00.000Z');
        expect(s.lastPayout?.amountCents).toBe(2800);
    });

    it('admin summary shows commission revenue, what is owed and what was paid', async () => {
        const [doctor, patient] = await Promise.all([createDoctor(), createPatient()]);
        await paidBooking(doctor, patient, '2027-01-08T09:00:00.000Z');
        const cancelled = await paidBooking(doctor, patient, '2027-01-09T09:00:00.000Z');
        await cancelBookingByPatient({ bookingId: String(cancelled._id), userId: String(patient._id), now: NOW });
        await runPayoutCycle(new Date('2027-01-22T00:07:00.000Z'));
        const s = await adminPayoutSummary(new Date('2027-01-22T01:00:00Z'));
        expect(s).toMatchObject({ grossCents: 4000, commissionCents: 1200, owedOnStatementCents: 2800, dueCount: 1, dueCents: 2800, paidCents: 0 });
    });
});

describe('payout account', () => {
    const input = { country: 'ng', currency: 'ngn', bankName: 'Test Bank', accountName: 'Doctor Test', accountNumber: '0123 456 789' };

    it('stores the account number encrypted and only shows the last 4 digits', async () => {
        const doctor = await createDoctor();
        const { account, previous } = await saveMyPayoutAccount(String(doctor._id), input);
        expect(previous).toBeNull();
        expect(account).toMatchObject({ country: 'NG', currency: 'NGN', accountLast4: '6789' });
        expect(account).not.toHaveProperty('accountNumber');
        expect(account).not.toHaveProperty('accountNumberEnc');

        const raw = await mongoose.connection.collection('doctors').findOne({ _id: doctor._id });
        expect(raw!.payoutAccount.accountNumberEnc).not.toContain('0123456789');
        expect(decryptField(raw!.payoutAccount.accountNumberEnc)).toBe('0123456789');

        const mine = await getMyPayoutAccount(String(doctor._id));
        expect(mine.account?.accountLast4).toBe('6789');
        const revealed = await revealPayoutAccount(String(doctor._id), 'admin');
        expect(revealed.accountNumber).toBe('0123456789');
    });

    it('is never returned by ordinary doctor queries (public profiles)', async () => {
        const doctor = await createDoctor();
        await saveMyPayoutAccount(String(doctor._id), input);
        const plain = await Doctor.findById(doctor._id).lean();
        expect(plain).not.toHaveProperty('payoutAccount');
    });

    it('refuses to store bank details without an encryption key', async () => {
        const doctor = await createDoctor();
        delete process.env.PAYOUT_ENCRYPTION_KEY;
        const err = await saveMyPayoutAccount(String(doctor._id), input).catch((e) => e);
        expect(err).toBeInstanceOf(PayoutError);
        expect(err.status).toBe(503);
        expect((await getMyPayoutAccount(String(doctor._id))).canSave).toBe(false);
    });

    it('detects tampering with an encrypted value', () => {
        const enc = encryptField('12345678');
        const parts = enc.split(':');
        parts[3] = Buffer.from('99999999').toString('base64');
        expect(() => decryptField(parts.join(':'))).toThrow();
    });

    it('CSV export masks account numbers and neutralises spreadsheet formulas', async () => {
        const [doctor, patient] = await Promise.all([createDoctor({ name: '=HYPERLINK("http://evil")' }), createPatient()]);
        await saveMyPayoutAccount(String(doctor._id), input);
        await paidBooking(doctor, patient, '2027-01-08T09:00:00.000Z');
        await runPayoutCycle(new Date('2027-01-22T00:07:00.000Z'));
        const csv = await adminPayoutsCsv('2027-01');
        expect(csv).toContain('"••••6789"');
        expect(csv).not.toContain('0123456789');
        expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
        expect(csv).toContain('"28.00"');
    });
});

it('helper sanity: one day is 24 h', () => expect(DAY).toBe(86_400_000));
