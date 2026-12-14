import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { REFUNDS } from 'config/refunds';
import { MongoMemoryServer } from 'mongodb-memory-server';

import Booking from 'models/BookingSchema';
import Doctor from 'models/DoctorSchema';
import User from 'models/UserSchema';
import {
    cancelBookingByPatient,
    changePolicy,
    confirmPaidBooking,
    generateSlots,
    getAvailability,
    holdSlot,
    releaseExpiredHolds,
    rescheduleBooking,
    SchedulingError,
} from 'Services/schedulingService';
import { runReminderSweep } from 'Services/reminderService';
import { buildIcs, formatAppointment, googleCalendarUrl } from '@utils/calendar';

let mongo: MongoMemoryServer;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
    await mongoose.connect(mongo.getUri());
    await Promise.all([Booking.init(), Doctor.init(), User.init()]); // unique indexes, incl. slotKey
}, 120_000);
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});
afterEach(async () => {
    await Promise.all([Booking.deleteMany({}), Doctor.deleteMany({}), User.deleteMany({})]);
});

const H = 3_600_000;
const MIN = 60_000;
const ALL_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const morning = ALL_DAYS.map((day) => ({ day, startingTime: '09:00', endingTime: '12:00' }));

// Monday 4 Jan 2027, 06:00 UTC = 07:00 in Lagos (UTC+1, no DST).
const NOW = new Date('2027-01-04T06:00:00.000Z');

let n = 0;
const createDoctor = (fields: Record<string, unknown> = {}) =>
    Doctor.create({
        email: `doc${++n}@example.test`,
        password: 'hashed',
        name: `Doctor ${n}`,
        specialization: 'general practice',
        photo: { imageUrl: 'https://example.test/a.jpg', publicId: 'a' },
        isApproved: 'approved',
        ticketPrice: 50,
        timeSlots: morning,
        timezone: 'Africa/Lagos',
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

const hold = (doctor: { _id: unknown }, user: { _id: unknown }, start: string, now = NOW) =>
    holdSlot({ doctorId: String(doctor._id), userId: String(user._id), start, now, policyVersion: REFUNDS.policyVersion });

/** Hold + pay, as the webhook would. */
const book = async (doctor: { _id: unknown }, user: { _id: unknown }, start: string, now = NOW) => {
    const { booking } = await hold(doctor, user, start, now);
    await Booking.updateOne({ _id: booking._id }, { sessionId: `cs_${booking._id}` });
    const { booking: confirmed } = await confirmPaidBooking({ sessionId: `cs_${booking._id}` }, now);
    return confirmed!;
};

const expectSchedulingError = async (p: Promise<unknown>, pattern: RegExp, status?: number) => {
    const err = await p.then(
        () => null,
        (e) => e
    );
    expect(err).toBeInstanceOf(SchedulingError);
    expect(err.message).toMatch(pattern);
    if (status) expect(err.status).toBe(status);
};

// ─────────────────────────────────────────────────────────────────────────────
describe('generateSlots (pure)', () => {
    const base = { timeSlots: morning, slotMinutes: 30, now: NOW, minNoticeMinutes: 120, horizonDays: 30 };

    it('splits windows into back-to-back slots in the doctor\'s zone', () => {
        const slots = generateSlots({ ...base, timezone: 'Africa/Lagos', from: NOW, to: new Date('2027-01-05T00:00:00Z') });
        // Lagos 09:00-12:00 = 08:00-11:00 UTC; min notice (until 08:00Z) still allows 08:00Z.
        expect(slots.map((s) => s.start)).toEqual([
            '2027-01-04T08:00:00.000Z',
            '2027-01-04T08:30:00.000Z',
            '2027-01-04T09:00:00.000Z',
            '2027-01-04T09:30:00.000Z',
            '2027-01-04T10:00:00.000Z',
            '2027-01-04T10:30:00.000Z',
        ]);
        expect(slots[0].end).toBe('2027-01-04T08:30:00.000Z');
    });

    it('respects minimum notice', () => {
        const slots = generateSlots({ ...base, timezone: 'Africa/Lagos', now: new Date('2027-01-04T07:10:00Z'), from: NOW, to: new Date('2027-01-05T00:00:00Z') });
        expect(slots[0].start).toBe('2027-01-04T09:30:00.000Z'); // 07:10 + 2h = 09:10 → next slot 09:30
    });

    it('keeps local wall-clock times across a daylight-saving change', () => {
        // London springs forward on Sunday 28 March 2027: 09:00 is 09:00Z before and 08:00Z after.
        const now = new Date('2027-03-25T00:00:00Z');
        const slots = generateSlots({ ...base, now, timezone: 'Europe/London', from: now, to: new Date('2027-03-30T00:00:00Z') });
        const firstOf = (date: string) => slots.find((s) => s.start.startsWith(date))!.start;
        expect(firstOf('2027-03-27')).toBe('2027-03-27T09:00:00.000Z');
        expect(firstOf('2027-03-29')).toBe('2027-03-29T08:00:00.000Z');
    });

    it('works for zones west of UTC where the local day crosses UTC midnight', () => {
        const slots = generateSlots({
            ...base,
            timeSlots: [{ day: 'Monday', startingTime: '18:00', endingTime: '20:00' }],
            timezone: 'America/Los_Angeles', // UTC-8 in January
            from: NOW,
            to: new Date('2027-01-06T00:00:00Z'),
        });
        expect(slots[0].start).toBe('2027-01-05T02:00:00.000Z'); // Mon 18:00 LA = Tue 02:00 UTC
        expect(slots).toHaveLength(4);
    });

    it('excludes busy intervals, de-duplicates overlapping windows and skips bad data', () => {
        const slots = generateSlots({
            ...base,
            timezone: 'UTC',
            timeSlots: [
                { day: 'Monday', startingTime: '09:00', endingTime: '10:00' },
                { day: 'monday', startingTime: '09:30', endingTime: '10:30' }, // overlaps
                { day: 'Monday', startingTime: 'garbage', endingTime: '11:00' },
                { day: 'Monday', startingTime: '12:00', endingTime: '11:00' }, // reversed
            ],
            from: NOW,
            to: new Date('2027-01-05T00:00:00Z'),
            busy: [{ start: new Date('2027-01-04T09:30:00Z'), end: new Date('2027-01-04T10:00:00Z') }],
        });
        expect(slots.map((s) => s.start)).toEqual(['2027-01-04T09:00:00.000Z', '2027-01-04T10:00:00.000Z']);
    });

    it('supports a window ending at midnight', () => {
        const slots = generateSlots({
            ...base,
            timezone: 'UTC',
            timeSlots: [{ day: 'Monday', startingTime: '23:00', endingTime: '24:00' }],
            from: NOW,
            to: new Date('2027-01-05T06:00:00Z'),
        });
        expect(slots.map((s) => s.start)).toEqual(['2027-01-04T23:00:00.000Z', '2027-01-04T23:30:00.000Z']);
    });

    it('stops at the booking horizon and falls back to UTC for an unknown zone', () => {
        const slots = generateSlots({ ...base, horizonDays: 1, timezone: 'Not/AZone', from: NOW, to: new Date('2027-02-01T00:00:00Z') });
        expect(slots.every((s) => new Date(s.start).getTime() < NOW.getTime() + 24 * H)).toBe(true);
        expect(slots[0].start).toBe('2027-01-04T09:00:00.000Z'); // 09:00 UTC
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('availability', () => {
    it('lists free slots and hides held and booked ones', async () => {
        const doctor = await createDoctor();
        const [a, b] = await Promise.all([createPatient(), createPatient()]);
        await book(doctor, a, '2027-01-04T08:00:00.000Z');
        await hold(doctor, b, '2027-01-04T09:00:00.000Z');

        const avail = await getAvailability(String(doctor._id), { from: NOW, to: new Date('2027-01-05T00:00:00Z'), now: NOW });
        expect(avail.timezone).toBe('Africa/Lagos');
        expect(avail.slotMinutes).toBe(30);
        expect(avail.slots.map((s) => s.start)).toEqual([
            '2027-01-04T08:30:00.000Z',
            '2027-01-04T09:30:00.000Z',
            '2027-01-04T10:00:00.000Z',
            '2027-01-04T10:30:00.000Z',
        ]);
    });

    it('refuses unverified doctors', async () => {
        const doctor = await createDoctor({ isApproved: 'pending' });
        await expectSchedulingError(getAvailability(String(doctor._id), { now: NOW }), /not found/i, 404);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('holding a slot', () => {
    it('only accepts real, free slots', async () => {
        const doctor = await createDoctor();
        const p = await createPatient();
        await expectSchedulingError(hold(doctor, p, '2027-01-04T08:10:00.000Z'), /not available/i, 409); // off-grid
        await expectSchedulingError(hold(doctor, p, '2027-01-04T14:00:00.000Z'), /not available/i, 409); // outside hours
        await expectSchedulingError(hold(doctor, p, '2027-01-04T07:00:00.000Z'), /notice/i); // too soon
        await expectSchedulingError(holdSlot({ doctorId: String(doctor._id), userId: String(p._id), start: undefined, now: NOW, policyVersion: REFUNDS.policyVersion }), /choose/i);
    });

    it('gives a slot to exactly one of two simultaneous patients', async () => {
        const doctor = await createDoctor();
        const patients = await Promise.all([createPatient(), createPatient(), createPatient(), createPatient()]);
        const results = await Promise.allSettled(patients.map((p) => hold(doctor, p, '2027-01-04T08:30:00.000Z')));
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(await Booking.countDocuments({ slotKey: { $exists: true } })).toBe(1);
    });

    it('frees the slot when an unpaid hold lapses', async () => {
        const doctor = await createDoctor();
        const [a, b] = await Promise.all([createPatient(), createPatient()]);
        await hold(doctor, a, '2027-01-04T10:30:00.000Z');
        await expectSchedulingError(hold(doctor, b, '2027-01-04T10:30:00.000Z'), /just booked/i, 409);

        const later = new Date(NOW.getTime() + 36 * MIN);
        const { booking } = await hold(doctor, b, '2027-01-04T10:30:00.000Z', later);
        expect(String(booking.user)).toBe(String(b._id));
        // The lapsed booking stays as an abandoned "pending" (not a cancellation).
        expect(await Booking.countDocuments({ user: a._id, status: 'pending', slotKey: { $exists: false } })).toBe(1);
    });

    it('lets a patient who backs out of checkout choose again', async () => {
        const doctor = await createDoctor();
        const p = await createPatient();
        await hold(doctor, p, '2027-01-04T08:30:00.000Z');
        await hold(doctor, p, '2027-01-04T08:30:00.000Z'); // same slot again
        await hold(doctor, p, '2027-01-04T09:00:00.000Z'); // or a different one
        expect(await Booking.countDocuments({ slotKey: { $exists: true } })).toBe(1);
    });

    it('stops a patient double-booking themselves across doctors, but allows repeat visits', async () => {
        const [d1, d2] = await Promise.all([createDoctor(), createDoctor()]);
        const p = await createPatient();
        await book(d1, p, '2027-01-04T08:30:00.000Z');
        await expectSchedulingError(hold(d2, p, '2027-01-04T08:30:00.000Z'), /already have an appointment/i);
        await book(d1, p, '2027-01-05T08:30:00.000Z'); // same doctor, another day: fine
        expect(await Booking.countDocuments({ user: p._id, isPaid: true })).toBe(2);
    });

    it('releaseExpiredHolds only touches unpaid, lapsed holds', async () => {
        const doctor = await createDoctor();
        const [a, b] = await Promise.all([createPatient(), createPatient()]);
        await hold(doctor, a, '2027-01-04T08:30:00.000Z');
        await book(doctor, b, '2027-01-04T09:00:00.000Z');
        expect(await releaseExpiredHolds(new Date(NOW.getTime() + 10 * MIN))).toBe(0);
        expect(await releaseExpiredHolds(new Date(NOW.getTime() + 40 * MIN))).toBe(1);
        expect(await Booking.countDocuments({ slotKey: { $exists: true } })).toBe(1);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('confirming payment', () => {
    it('confirms once, links the booking to both accounts, and is idempotent', async () => {
        const doctor = await createDoctor();
        const p = await createPatient();
        const { booking } = await hold(doctor, p, '2027-01-06T08:30:00.000Z');
        await Booking.updateOne({ _id: booking._id }, { sessionId: 'cs_1' });

        const first = await confirmPaidBooking({ sessionId: 'cs_1' }, NOW);
        const again = await confirmPaidBooking({ sessionId: 'cs_1' }, NOW);
        expect(first.firstTime).toBe(true);
        expect(again.firstTime).toBe(false);
        expect(first.booking).toMatchObject({ isPaid: true, status: 'approved' });
        expect(first.booking!.holdExpiresAt).toBeUndefined();
        expect((await Doctor.findById(doctor._id))!.appointments).toHaveLength(1);
        expect((await User.findById(p._id))!.appointments).toHaveLength(1);
        expect(first.booking!.reminders?.dayBeforeAt).toBeUndefined(); // > 24 h away
    });

    it('treats the confirmation as the 24 h reminder when booked less than a day ahead', async () => {
        const doctor = await createDoctor();
        const confirmed = await book(doctor, await createPatient(), '2027-01-04T10:00:00.000Z');
        expect(confirmed.reminders?.dayBeforeAt).toBeInstanceOf(Date);
    });

    it('keeps a late payment and reclaims its slot if still free', async () => {
        const doctor = await createDoctor();
        const p = await createPatient();
        const { booking } = await hold(doctor, p, '2027-01-04T10:00:00.000Z');
        await Booking.updateOne({ _id: booking._id }, { sessionId: 'flw_1' });
        await releaseExpiredHolds(new Date(NOW.getTime() + 40 * MIN));

        const { booking: confirmed } = await confirmPaidBooking({ sessionId: 'flw_1' }, new Date(NOW.getTime() + 41 * MIN));
        expect(confirmed!.slotKey).toBeTruthy();
        expect(confirmed!.needsReschedule).toBe(false);
    });

    it('keeps a late payment but asks for a new time if the slot was taken meanwhile', async () => {
        const doctor = await createDoctor();
        const [a, b] = await Promise.all([createPatient(), createPatient()]);
        const { booking } = await hold(doctor, a, '2027-01-04T10:00:00.000Z');
        await Booking.updateOne({ _id: booking._id }, { sessionId: 'flw_2' });
        const later = new Date(NOW.getTime() + 40 * MIN);
        await book(doctor, b, '2027-01-04T10:00:00.000Z', later); // b takes it after a's hold lapsed

        const { booking: confirmed, firstTime } = await confirmPaidBooking({ sessionId: 'flw_2' }, later);
        expect(firstTime).toBe(true);
        expect(confirmed).toMatchObject({ isPaid: true, status: 'approved', needsReschedule: true });
        expect(confirmed!.appointmentStart).toBeUndefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('rescheduling and cancelling', () => {
    const FAR = '2027-01-08T08:00:00.000Z'; // Friday, > 24 h away

    it('moves an appointment, frees the old time and resets reminders', async () => {
        const doctor = await createDoctor();
        const [a, b] = await Promise.all([createPatient(), createPatient()]);
        const booked = await book(doctor, a, FAR);
        await Booking.updateOne({ _id: booked._id }, { 'reminders.dayBeforeAt': NOW });

        const { booking, previousStart } = await rescheduleBooking({ bookingId: String(booked._id), userId: String(a._id), start: '2027-01-09T09:00:00.000Z', now: NOW });
        expect(booking.appointmentStart!.toISOString()).toBe('2027-01-09T09:00:00.000Z');
        expect(previousStart!.toISOString()).toBe(FAR);
        expect(booking.rescheduleCount).toBe(1);
        expect(booking.reminders?.dayBeforeAt).toBeUndefined();

        await book(doctor, b, FAR); // old time is free again
    });

    it('refuses moves inside 24 hours (cancelling is still allowed until the start), and after the reschedule limit', async () => {
        const doctor = await createDoctor();
        const p = await createPatient();
        const soon = await book(doctor, p, '2027-01-04T10:00:00.000Z');
        await expectSchedulingError(
            rescheduleBooking({ bookingId: String(soon._id), userId: String(p._id), start: FAR, now: NOW }),
            /24 hours/
        );
        // After it has started it can't be cancelled at all.
        await expectSchedulingError(
            cancelBookingByPatient({ bookingId: String(soon._id), userId: String(p._id), now: new Date('2027-01-04T10:05:00.000Z') }),
            /already started/
        );
        const late = await cancelBookingByPatient({ bookingId: String(soon._id), userId: String(p._id), now: NOW });
        expect(late.quote.percent).toBe(50);
        expect(late.booking.status).toBe('cancelled');

        const far = await book(doctor, p, '2027-01-10T08:00:00.000Z');
        const id = String(far._id);
        await rescheduleBooking({ bookingId: id, userId: String(p._id), start: '2027-01-11T08:00:00.000Z', now: NOW });
        await rescheduleBooking({ bookingId: id, userId: String(p._id), start: '2027-01-12T08:00:00.000Z', now: NOW });
        await expectSchedulingError(
            rescheduleBooking({ bookingId: id, userId: String(p._id), start: '2027-01-13T08:00:00.000Z', now: NOW }),
            /already moved/
        );
    });

    it('only lets the owner change a booking', async () => {
        const doctor = await createDoctor();
        const [a, b] = await Promise.all([createPatient(), createPatient()]);
        const booked = await book(doctor, a, FAR);
        await expectSchedulingError(cancelBookingByPatient({ bookingId: String(booked._id), userId: String(b._id), now: NOW }), /not found/i, 404);
    });

    it('lets an older booking with no time be scheduled without using a reschedule', async () => {
        const doctor = await createDoctor();
        const p = await createPatient();
        const legacy = await Booking.create({ doctor: doctor._id, user: p._id, ticketPrice: '50', sessionId: 'old', isPaid: true, status: 'approved' });
        expect(changePolicy(legacy, NOW)).toMatchObject({ canReschedule: true });
        const { booking, firstSchedule } = await rescheduleBooking({ bookingId: String(legacy._id), userId: String(p._id), start: FAR, now: NOW });
        expect(firstSchedule).toBe(true);
        expect(booking.rescheduleCount).toBe(0);
        expect(booking.slotKey).toBeTruthy();
    });

    it('cancelling frees the slot for someone else', async () => {
        const doctor = await createDoctor();
        const [a, b] = await Promise.all([createPatient(), createPatient()]);
        const booked = await book(doctor, a, FAR);
        const { booking } = await cancelBookingByPatient({ bookingId: String(booked._id), userId: String(a._id), reason: 'Feeling better', now: NOW });
        expect(booking).toMatchObject({ status: 'cancelled', cancelledBy: 'patient', cancelReason: 'Feeling better' });
        expect(booking.slotKey).toBeUndefined();
        await book(doctor, b, FAR);
        await expectSchedulingError(cancelBookingByPatient({ bookingId: String(booked._id), userId: String(a._id), now: NOW }), /already cancelled/);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('reminders', () => {
    const START = new Date('2027-01-08T08:00:00.000Z');
    const at = (msBefore: number) => new Date(START.getTime() - msBefore);

    it('sends the 24 h and 1 h reminders once each, at the right time', async () => {
        const doctor = await createDoctor();
        const booked = await book(doctor, await createPatient(), START.toISOString());
        const send = vi.fn().mockResolvedValue(undefined);

        expect((await runReminderSweep(at(25 * H), send)).dayBefore).toBe(0); // too early
        expect((await runReminderSweep(at(23 * H), send)).dayBefore).toBe(1);
        expect((await runReminderSweep(at(22 * H), send)).dayBefore).toBe(0); // not again
        expect((await runReminderSweep(at(61 * MIN), send)).hourBefore).toBe(0);
        expect((await runReminderSweep(at(55 * MIN), send)).hourBefore).toBe(1);
        expect((await runReminderSweep(at(30 * MIN), send)).hourBefore).toBe(0);

        expect(send.mock.calls.map((c) => [String(c[0]), c[1]])).toEqual([
            [String(booked._id), 'dayBefore'],
            [String(booked._id), 'hourBefore'],
        ]);
    });

    it('sends each reminder once even when two servers sweep at the same moment', async () => {
        const doctor = await createDoctor();
        await book(doctor, await createPatient(), START.toISOString());
        const send = vi.fn().mockResolvedValue(undefined);
        await Promise.all([runReminderSweep(at(23 * H), send), runReminderSweep(at(23 * H), send), runReminderSweep(at(23 * H), send)]);
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('catches up after downtime but never reminds after the start or for cancelled / unpaid bookings', async () => {
        const doctor = await createDoctor();
        const [a, b, c] = await Promise.all([createPatient(), createPatient(), createPatient()]);
        const kept = await book(doctor, a, START.toISOString());
        const cancelled = await book(doctor, b, '2027-01-08T08:30:00.000Z');
        await cancelBookingByPatient({ bookingId: String(cancelled._id), userId: String(b._id), now: NOW });
        await hold(doctor, c, '2027-01-08T09:00:00.000Z', at(23 * H)); // unpaid

        const send = vi.fn().mockResolvedValue(undefined);
        // Server was asleep through the 24 h mark; wakes 40 min before: only the 1 h reminder.
        await runReminderSweep(at(40 * MIN), send);
        expect(send.mock.calls.map((x) => [String(x[0]), x[1]])).toEqual([[String(kept._id), 'hourBefore']]);
        // Never "tomorrow" after "in 1 hour", and nothing after the start.
        await runReminderSweep(new Date(START.getTime() + MIN), send);
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('follows a rescheduled appointment', async () => {
        const doctor = await createDoctor();
        const p = await createPatient();
        const booked = await book(doctor, p, START.toISOString());
        const send = vi.fn().mockResolvedValue(undefined);
        await runReminderSweep(at(23 * H), send); // reminded for the old time

        const now = at(23 * H);
        await Booking.updateOne({ _id: booked._id }, { $set: { appointmentStart: START } }); // no-op guard
        await expectSchedulingError(
            rescheduleBooking({ bookingId: String(booked._id), userId: String(p._id), start: '2027-01-12T08:00:00.000Z', now }),
            /24 hours/
        ); // inside the window: not allowed, so reminders stand

        const far = await book(doctor, p, '2027-01-12T08:00:00.000Z');
        await rescheduleBooking({ bookingId: String(far._id), userId: String(p._id), start: '2027-01-13T08:00:00.000Z', now: NOW });
        send.mockClear();
        await runReminderSweep(new Date('2027-01-12T09:00:00.000Z'), send); // 23 h before the new time
        expect(send.mock.calls.map((x) => [String(x[0]), x[1]])).toEqual([[String(far._id), 'dayBefore']]);
    });

    it('a failed send does not stop the sweep or cause a resend storm', async () => {
        const doctor = await createDoctor();
        await Promise.all([
            book(doctor, await createPatient(), START.toISOString()),
            book(doctor, await createPatient(), '2027-01-08T08:30:00.000Z'),
        ]);
        const send = vi.fn().mockRejectedValueOnce(new Error('smtp down')).mockResolvedValue(undefined);
        const res = await runReminderSweep(at(23 * H), send);
        expect(send).toHaveBeenCalledTimes(2);
        expect(res.dayBefore).toBe(1);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('calendar helpers', () => {
    const event = {
        uid: 'booking-1@careconnect',
        start: new Date('2027-01-08T08:00:00Z'),
        end: new Date('2027-01-08T08:30:00Z'),
        title: 'Consultation with Dr. Ada, Obi; GP',
        description: 'Line one\nLine two',
        url: 'https://example.test/x',
        sequence: 2,
    };

    it('builds a valid RFC 5545 event', () => {
        const ics = buildIcs(event, new Date('2027-01-01T00:00:00Z'));
        expect(ics).toContain('BEGIN:VCALENDAR\r\n');
        expect(ics).toContain('DTSTART:20270108T080000Z');
        expect(ics).toContain('DTEND:20270108T083000Z');
        expect(ics).toContain('SUMMARY:Consultation with Dr. Ada\\, Obi\\; GP');
        expect(ics).toContain('DESCRIPTION:Line one\\nLine two');
        expect(ics).toContain('SEQUENCE:2');
        expect(ics).toContain('BEGIN:VALARM');
        expect(ics.split('\r\n').every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
        expect(buildIcs({ ...event, cancelled: true })).toContain('STATUS:CANCELLED');
    });

    it('makes a Google Calendar link and formats times in a zone', () => {
        expect(googleCalendarUrl(event)).toContain('dates=20270108T080000Z%2F20270108T083000Z');
        expect(formatAppointment(event.start, 'Africa/Lagos')).toBe('Friday, 8 January 2027 at 9:00 AM (Africa/Lagos)');
        expect(formatAppointment(event.start, 'America/New_York')).toBe('Friday, 8 January 2027 at 3:00 AM (America/New York)');
    });
});
