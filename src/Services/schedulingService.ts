import mongoose from 'mongoose';
import { syncEarningSafely } from 'Services/earningsService';
import { DateTime, IANAZone } from 'luxon';
import Booking from 'models/BookingSchema';
import Doctor from 'models/DoctorSchema';
import User from 'models/UserSchema';
import { SCHEDULING } from 'config/scheduling';
import { issueRefund, refundQuote } from 'Services/refundService';
import type { RefundReason } from 'models/RefundSchema';
import { winston_logger } from '@utils/logger';
import { estimateProcessorFeeCents, patientPaidUsdCents, priceFor, getCancellationFeeRate } from 'Services/pricingService';
import type { PaymentFacts } from 'Services/paymentFacts';
import { REFUNDS } from 'config/refunds';

/**
 * Appointment scheduling: turns a doctor's weekly hours into bookable slots,
 * holds a slot while the patient pays, confirms it on payment, and handles
 * reschedules and cancellations.
 *
 * All instants are UTC `Date`s. Weekly hours are wall-clock times in the
 * doctor's IANA zone, so "Monday 09:00" stays 09:00 local across DST changes.
 */

export class SchedulingError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
        this.name = 'SchedulingError';
        // The backend compiles to ES5, where subclassing Error loses the prototype
        // (so `instanceof SchedulingError` would be false). Restore it.
        Object.setPrototypeOf(this, SchedulingError.prototype);
    }
}

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

const dayKey = (day: unknown) => String(day ?? '').trim().slice(0, 3).toLowerCase();

export const resolveZone = (tz?: string | null) => (tz && IANAZone.isValidZone(tz) ? tz : 'UTC');
export const isValidZone = (tz?: string | null) => Boolean(tz && IANAZone.isValidZone(tz));

export const slotMinutesOf = (doctor: { slotDuration?: number | null }) =>
    (SCHEDULING.allowedSlotMinutes as readonly number[]).includes(Number(doctor.slotDuration))
        ? Number(doctor.slotDuration)
        : SCHEDULING.defaultSlotMinutes;

/** "09:00", "9:00", "09:00:00" → { hour, minute }. Returns null for anything else. */
export const parseClock = (value: unknown): { hour: number; minute: number } | null => {
    const m = /^\s*(\d{1,2}):(\d{2})/.exec(String(value ?? ''));
    if (!m) return null;
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) return null;
    return { hour, minute };
};

export interface WeeklyWindow { day: string; startingTime: unknown; endingTime: unknown }
export interface Interval { start: Date; end: Date }
export interface Slot { start: string; end: string }

export interface GenerateSlotsInput {
    timeSlots: WeeklyWindow[];
    timezone?: string | null;
    slotMinutes: number;
    /** UTC range to return slots for (start inclusive, end exclusive). */
    from: Date;
    to: Date;
    now: Date;
    busy?: Interval[];
    minNoticeMinutes?: number;
    horizonDays?: number;
}

const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;

/**
 * Pure slot generator. Splits each weekly window into back-to-back slots of
 * `slotMinutes`, in the doctor's zone, and drops slots that are too soon, too
 * far ahead, outside [from, to) or overlapping a busy interval.
 */
export const generateSlots = ({
    timeSlots,
    timezone,
    slotMinutes,
    from,
    to,
    now,
    busy = [],
    minNoticeMinutes = SCHEDULING.minNoticeMinutes,
    horizonDays = SCHEDULING.horizonDays,
}: GenerateSlotsInput): Slot[] => {
    const zone = resolveZone(timezone);
    const earliest = Math.max(from.getTime(), now.getTime() + minNoticeMinutes * 60_000);
    const latest = Math.min(to.getTime(), now.getTime() + horizonDays * 86_400_000);
    if (earliest >= latest || !timeSlots?.length || slotMinutes <= 0) return [];

    // Walk every doctor-local calendar day that touches the range.
    let day = DateTime.fromMillis(earliest, { zone }).startOf('day');
    const lastDay = DateTime.fromMillis(latest, { zone }).startOf('day');
    const seen = new Set<number>();
    const out: Slot[] = [];

    while (day <= lastDay) {
        const weekday = WEEKDAYS[day.weekday - 1];
        for (const w of timeSlots) {
            if (dayKey(w.day) !== dayKey(weekday)) continue;
            const s = parseClock(w.startingTime);
            const e = parseClock(w.endingTime);
            if (!s || !e) continue;
            const windowStart = day.set({ hour: s.hour % 24, minute: s.minute });
            // "24:00" and "00:00" as an end mean midnight at the end of the day.
            const windowEnd =
                e.hour === 24 || (e.hour === 0 && e.minute === 0)
                    ? day.plus({ days: 1 })
                    : day.set({ hour: e.hour, minute: e.minute });
            if (windowEnd <= windowStart) continue;

            for (let t = windowStart; t.plus({ minutes: slotMinutes }) <= windowEnd; t = t.plus({ minutes: slotMinutes })) {
                const startMs = t.toMillis();
                if (startMs < earliest || startMs >= latest || seen.has(startMs)) continue;
                const slot = { start: new Date(startMs), end: new Date(startMs + slotMinutes * 60_000) };
                if (busy.some((b) => overlaps(slot, b))) continue;
                seen.add(startMs);
                out.push({ start: slot.start.toISOString(), end: slot.end.toISOString() });
            }
        }
        day = day.plus({ days: 1 });
    }
    return out.sort((a, b) => a.start.localeCompare(b.start));
};

/** Bookings that currently occupy time on a doctor's (or patient's) calendar. */
const activeFilter = (now: Date) => ({
    slotKey: { $type: 'string' },
    $or: [
        { status: 'approved' },
        { status: 'pending', isPaid: true },
        { status: 'pending', holdExpiresAt: { $gt: now } },
    ],
});

const busyFor = async (
    who: { doctor?: unknown; user?: unknown },
    range: Interval,
    now: Date,
    excludeBookingId?: string
): Promise<Interval[]> => {
    const rows = await Booking.find(
        {
            ...who,
            ...activeFilter(now),
            appointmentStart: { $lt: range.end },
            appointmentEnd: { $gt: range.start },
            ...(excludeBookingId ? { _id: { $ne: excludeBookingId } } : {}),
        },
        { appointmentStart: 1, appointmentEnd: 1 }
    ).lean();
    return rows
        .filter((r) => r.appointmentStart && r.appointmentEnd)
        .map((r) => ({ start: r.appointmentStart as Date, end: r.appointmentEnd as Date }));
};

const loadBookableDoctor = async (doctorId: string) => {
    if (!mongoose.isValidObjectId(doctorId)) throw new SchedulingError('Doctor not found', 404);
    const doctor = await Doctor.findById(doctorId);
    if (!doctor || doctor.isApproved !== 'approved' || (doctor as any).deletedAt) {
        throw new SchedulingError('Doctor not found', 404);
    }
    return doctor;
};

/** Public availability for the booking picker. */
export const getAvailability = async (
    doctorId: string,
    { from, to, now = new Date() }: { from?: Date; to?: Date; now?: Date } = {}
) => {
    const doctor = await loadBookableDoctor(doctorId);
    const start = from && !isNaN(from.getTime()) ? from : now;
    const maxEnd = new Date(start.getTime() + SCHEDULING.maxDaysPerRequest * 86_400_000);
    const end = to && !isNaN(to.getTime()) && to < maxEnd ? to : maxEnd;
    const slotMinutes = slotMinutesOf(doctor);
    const busy = await busyFor({ doctor: doctor._id }, { start, end }, now);
    const slots = generateSlots({
        timeSlots: doctor.timeSlots as WeeklyWindow[],
        timezone: doctor.timezone,
        slotMinutes,
        from: start,
        to: end,
        now,
        busy,
    });
    return {
        timezone: resolveZone(doctor.timezone),
        timezoneConfirmed: isValidZone(doctor.timezone),
        slotMinutes,
        minNoticeMinutes: SCHEDULING.minNoticeMinutes,
        horizonDays: SCHEDULING.horizonDays,
        changeCutoffHours: SCHEDULING.changeCutoffHours,
        slots,
    };
};

/** Throws unless `start` is exactly one of the doctor's free slots. */
const assertBookable = async (
    doctor: Awaited<ReturnType<typeof loadBookableDoctor>>,
    start: Date,
    now: Date,
    excludeBookingId?: string
): Promise<Interval> => {
    if (isNaN(start.getTime())) throw new SchedulingError('Please choose an appointment time');
    const slotMinutes = slotMinutesOf(doctor);
    const end = new Date(start.getTime() + slotMinutes * 60_000);
    if (start.getTime() < now.getTime() + SCHEDULING.minNoticeMinutes * 60_000) {
        throw new SchedulingError(`Appointments need at least ${Math.round(SCHEDULING.minNoticeMinutes / 60)} hours' notice. Please pick a later time.`);
    }
    const busy = await busyFor({ doctor: doctor._id }, { start, end }, now, excludeBookingId);
    const match = generateSlots({
        timeSlots: doctor.timeSlots as WeeklyWindow[],
        timezone: doctor.timezone,
        slotMinutes,
        from: start,
        to: end,
        now,
        busy,
    }).some((s) => s.start === start.toISOString());
    if (!match) {
        throw new SchedulingError(
            busy.length ? 'Sorry, that time was just booked. Please pick another time.' : 'That time is not available. Please pick another time.',
            409
        );
    }
    return { start, end };
};

const assertPatientFree = async (userId: unknown, slot: Interval, now: Date, excludeBookingId?: string) => {
    const clash = await busyFor({ user: userId }, slot, now, excludeBookingId);
    if (clash.length) throw new SchedulingError('You already have an appointment at this time.', 409);
};

export const slotKeyOf = (doctorId: unknown, start: Date) => `${String(doctorId)}|${start.toISOString()}`;

const isDuplicateKey = (err: any) => err?.code === 11000;

/** Free slots whose unpaid checkout ran out of time (keeps the booking as an abandoned `pending`). */
export const releaseExpiredHolds = async (now = new Date(), extra: Record<string, unknown> = {}) => {
    const res = await Booking.updateMany(
        { ...extra, status: 'pending', isPaid: false, holdExpiresAt: { $lte: now }, slotKey: { $type: 'string' } },
        { $unset: { slotKey: 1 } }
    );
    return res.modifiedCount ?? 0;
};

/**
 * Reserves a slot for a patient who is about to pay. Returns the pending
 * booking; attach the payment session to it, or release it if checkout fails.
 */
export const holdSlot = async ({
    doctorId,
    userId,
    start,
    patientTimezone,
    policyVersion,
    now = new Date(),
}: {
    doctorId: string;
    userId: string;
    start: string | Date | undefined;
    patientTimezone?: string;
    /** The cancellation policy version the patient agreed to at checkout. */
    policyVersion?: string;
    now?: Date;
}) => {
    if (!start) throw new SchedulingError('Please choose an appointment time');
    if (!policyVersion) throw new SchedulingError('Please agree to the cancellation policy to continue');
    if (policyVersion !== REFUNDS.policyVersion) {
        throw new SchedulingError('Our cancellation policy has been updated. Please review it and try again.', 409);
    }
    const doctor = await loadBookableDoctor(doctorId);
    const user = await User.findById(userId);
    if (!user) throw new SchedulingError('User not found', 404);

    // A patient is only ever in one checkout: going back from the payment page
    // and choosing again must not be blocked by their own unpaid hold.
    await Booking.updateMany(
        { user: user._id, status: 'pending', isPaid: false, slotKey: { $type: 'string' } },
        { $unset: { slotKey: 1, holdExpiresAt: 1 } }
    );

    const startDate = new Date(start);
    const slot = await assertBookable(doctor, startDate, now);
    await assertPatientFree(user._id, slot, now);

    const slotKey = slotKeyOf(doctor._id, slot.start);
    // A lapsed checkout may still be sitting on this exact key.
    await releaseExpiredHolds(now, { slotKey });

    try {
        const _id = new mongoose.Types.ObjectId();
        const booking = await Booking.create({
            _id,
            doctor: doctor._id,
            user: user._id,
            ticketPrice: doctor.ticketPrice,
            // The price is fixed when checkout starts; a later change to the fee doesn't affect it.
            pricing: { ...priceFor(doctor.ticketPrice, await getCancellationFeeRate()), policyVersion, policyAcceptedAt: now },
            // Replaced by the payment provider's session / tx_ref once checkout is created.
            sessionId: `hold-${_id}`,
            status: 'pending',
            isPaid: false,
            appointmentStart: slot.start,
            appointmentEnd: slot.end,
            doctorTimezone: resolveZone(doctor.timezone),
            patientTimezone: isValidZone(patientTimezone) ? patientTimezone : undefined,
            slotKey,
            holdExpiresAt: new Date(now.getTime() + SCHEDULING.holdMinutes * 60_000),
        });
        return { booking, doctor, user };
    } catch (err) {
        if (isDuplicateKey(err)) throw new SchedulingError('Sorry, that time was just booked. Please pick another time.', 409);
        throw err;
    }
};

/** Checkout could not be created: give the slot back. */
export const releaseHold = (bookingId: unknown) => Booking.deleteOne({ _id: bookingId, isPaid: false });

/** The processor facts to store: the real fee when known, else an estimate (marked as such). */
const paymentSet = (booking: { paymentPlatform?: string; payment?: { paymentIntentId?: string; transactionId?: string } } & Parameters<typeof patientPaidUsdCents>[0], facts: PaymentFacts) => {
    const set: Record<string, unknown> = {};
    // Bookings sold before pricing existed keep the old split (no processor fee taken out).
    if ((booking as { pricing?: { patientPriceCents?: number } }).pricing?.patientPriceCents) {
        const fee = facts.processorFeeCents ?? estimateProcessorFeeCents(booking.paymentPlatform, patientPaidUsdCents(booking));
        set['payment.processorFeeCents'] = fee;
        set['payment.processorFeeSource'] = facts.processorFeeCents !== undefined ? facts.processorFeeSource ?? 'actual' : 'estimate';
    }
    if (facts.paymentIntentId) set['payment.paymentIntentId'] = facts.paymentIntentId;
    if (facts.transactionId) set['payment.transactionId'] = facts.transactionId;
    return set;
};

/**
 * The one place a payment turns a pending booking into a confirmed
 * appointment (Stripe webhook, Flutterwave webhook and Flutterwave verify all
 * call it). Idempotent: only the first call returns `firstTime: true`.
 */
export const confirmPaidBooking = async (filter: Record<string, unknown>, now = new Date(), facts: PaymentFacts = {}) => {
    const booking = await Booking.findOne(filter);
    if (!booking) return { booking: null, firstTime: false };
    if (booking.isPaid && booking.confirmedAt) {
        // A later delivery may bring the real processor fee: record it once.
        if (facts.processorFeeSource === 'actual' && booking.pricing?.patientPriceCents && booking.payment?.processorFeeSource !== 'actual') {
            await Booking.updateOne({ _id: booking._id }, { $set: paymentSet(booking, facts) });
            await syncEarningSafely(booking._id);
        }
        return { booking, firstTime: false };
    }

    const set: Record<string, unknown> = { isPaid: true, status: 'approved', confirmedAt: now, ...paymentSet(booking, facts) };
    const unset: Record<string, 1> = { holdExpiresAt: 1 };

    if (booking.appointmentStart) {
        // Booked less than a day ahead: the confirmation doubles as the 24 h reminder.
        if (booking.appointmentStart.getTime() - now.getTime() <= 24 * 3_600_000) set['reminders.dayBeforeAt'] = now;
        if (!booking.slotKey) {
            // Paid after the hold lapsed: try to take the slot back.
            const key = slotKeyOf(booking.doctor, booking.appointmentStart);
            const clash = await Booking.exists({ slotKey: key, _id: { $ne: booking._id } });
            if (clash) {
                set.needsReschedule = true;
                unset.appointmentStart = 1;
                unset.appointmentEnd = 1;
            } else {
                set.slotKey = key;
            }
        }
    } else {
        set.needsReschedule = true;
    }

    let confirmed;
    try {
        confirmed = await Booking.findOneAndUpdate(
            { _id: booking._id, confirmedAt: { $exists: false } },
            { $set: set, $unset: unset },
            { new: true }
        );
    } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        // Lost a race for the slot between the check and the write.
        confirmed = await Booking.findOneAndUpdate(
            { _id: booking._id, confirmedAt: { $exists: false } },
            {
                $set: { isPaid: true, status: 'approved', confirmedAt: now, needsReschedule: true, ...paymentSet(booking, facts) },
                $unset: { holdExpiresAt: 1, slotKey: 1, appointmentStart: 1, appointmentEnd: 1 },
            },
            { new: true }
        );
    }
    if (!confirmed) return { booking: await Booking.findById(booking._id), firstTime: false };

    await Promise.all([
        Doctor.updateOne({ _id: confirmed.doctor }, { $addToSet: { appointments: confirmed._id } }),
        User.updateOne({ _id: confirmed.user }, { $addToSet: { appointments: confirmed._id } }),
    ]);
    // The doctor's earning for this booking (fee minus commission).
    await syncEarningSafely(confirmed._id);
    return { booking: confirmed, firstTime: true };
};

const hoursUntil = (date: Date, now: Date) => (date.getTime() - now.getTime()) / 3_600_000;

/**
 * What the patient may still do with a booking (shared with the UI via the API).
 * Moving it is free up to the cutoff; cancelling is possible until it starts,
 * with the refund the cancellation policy gives (see refundService.refundQuote).
 */
export const changePolicy = (
    b: { appointmentStart?: Date | null; needsReschedule?: boolean | null; rescheduleCount?: number | null; status: string; isPaid: boolean },
    now = new Date()
) => {
    const active = b.status !== 'cancelled' && b.isPaid;
    if (!active) return { canReschedule: false, canCancel: false, reason: 'This appointment is no longer active.' };
    if (!b.appointmentStart || b.needsReschedule) return { canReschedule: true, canCancel: true, reason: '' };
    const hours = hoursUntil(b.appointmentStart, now);
    if (hours <= 0) return { canReschedule: false, canCancel: false, reason: 'This appointment has already started.' };
    if (hours < SCHEDULING.changeCutoffHours) {
        return {
            canReschedule: false,
            canCancel: true,
            reason: `Appointments can only be moved up to ${SCHEDULING.changeCutoffHours} hours before they start. You can still cancel.`,
        };
    }
    if ((b.rescheduleCount ?? 0) >= SCHEDULING.maxReschedules) {
        return { canReschedule: false, canCancel: true, reason: `You've already moved this appointment ${SCHEDULING.maxReschedules} times.` };
    }
    return { canReschedule: true, canCancel: true, reason: '' };
};

const loadOwnBooking = async (bookingId: string, userId: string) => {
    if (!mongoose.isValidObjectId(bookingId)) throw new SchedulingError('Booking not found', 404);
    const booking = await Booking.findOne({ _id: bookingId, user: userId });
    if (!booking) throw new SchedulingError('Booking not found', 404);
    return booking;
};

/** Patient moves (or, for older bookings, first schedules) a paid appointment. */
export const rescheduleBooking = async ({
    bookingId,
    userId,
    start,
    patientTimezone,
    now = new Date(),
}: {
    bookingId: string;
    userId: string;
    start: string | Date | undefined;
    patientTimezone?: string;
    now?: Date;
}) => {
    const booking = await loadOwnBooking(bookingId, userId);
    const policy = changePolicy(booking, now);
    if (!policy.canReschedule) throw new SchedulingError(policy.reason || 'This appointment cannot be moved.');
    if (!start) throw new SchedulingError('Please choose an appointment time');

    const doctor = await loadBookableDoctor(String(booking.doctor));
    const slot = await assertBookable(doctor, new Date(start), now, String(booking._id));
    await assertPatientFree(booking.user, slot, now, String(booking._id));

    const hadTime = Boolean(booking.appointmentStart) && !booking.needsReschedule;
    const previousStart = booking.appointmentStart ?? null;
    const slotKey = slotKeyOf(doctor._id, slot.start);
    await releaseExpiredHolds(now, { slotKey });

    try {
        const updated = await Booking.findOneAndUpdate(
            {
                _id: booking._id,
                status: booking.status,
                // Optimistic lock; older documents have no counter at all.
                rescheduleCount: booking.rescheduleCount ? booking.rescheduleCount : { $in: [0, null] },
            },
            {
                $set: {
                    appointmentStart: slot.start,
                    appointmentEnd: slot.end,
                    slotKey,
                    doctorTimezone: resolveZone(doctor.timezone),
                    ...(isValidZone(patientTimezone) ? { patientTimezone } : {}),
                    needsReschedule: false,
                    ...(hoursUntil(slot.start, now) <= 24 ? { 'reminders.dayBeforeAt': now } : {}),
                },
                $unset: {
                    'reminders.hourBeforeAt': 1,
                    ...(hoursUntil(slot.start, now) > 24 ? { 'reminders.dayBeforeAt': 1 } : {}),
                },
                $inc: { rescheduleCount: hadTime ? 1 : 0 },
            },
            { new: true }
        );
        if (!updated) throw new SchedulingError('This appointment changed while you were editing it. Please refresh and try again.', 409);
        await syncEarningSafely(updated._id);
        return { booking: updated, previousStart, firstSchedule: !hadTime };
    } catch (err) {
        if (isDuplicateKey(err)) throw new SchedulingError('Sorry, that time was just booked. Please pick another time.', 409);
        throw err;
    }
};

/**
 * Patient cancels. Frees the slot and refunds what the cancellation policy
 * gives (refundQuote): the refund is recorded with the cancellation and sent
 * to Stripe / Flutterwave straight away; a failure is retried.
 */
export const cancelBookingByPatient = async ({
    bookingId,
    userId,
    reason,
    now = new Date(),
}: {
    bookingId: string;
    userId: string;
    reason?: string;
    now?: Date;
}) => {
    const booking = await loadOwnBooking(bookingId, userId);
    if (booking.status === 'cancelled') throw new SchedulingError('This appointment is already cancelled.');
    const quote = refundQuote(booking, now);
    if (booking.isPaid && !quote.canCancel) throw new SchedulingError(quote.message || 'This appointment cannot be cancelled.');
    const updated = await Booking.findOneAndUpdate(
        { _id: booking._id, status: { $ne: 'cancelled' } },
        {
            $set: { status: 'cancelled', cancelledAt: now, cancelledBy: 'patient', cancelReason: reason?.trim().slice(0, 300) || undefined },
            $unset: { slotKey: 1, holdExpiresAt: 1 },
        },
        { new: true }
    );
    if (!updated) throw new SchedulingError('This appointment is already cancelled.');
    const refund = updated.isPaid ? await refundForCancellation(updated._id, quote.percent, quote.reason ?? 'patient_early', { role: 'patient', id: userId }, now) : null;
    return { booking: (await Booking.findById(updated._id)) ?? updated, refund, quote };
};

/** The one refund a cancellation gets. Never blocks the cancellation: a failure is logged and retried. */
const refundForCancellation = async (
    bookingId: unknown,
    percent: number,
    reason: RefundReason,
    initiatedBy: { role: 'patient' | 'doctor' | 'system'; id?: string | null },
    now: Date
) => {
    try {
        return await issueRefund({ bookingId, percent, reason, initiatedBy, key: `${String(bookingId)}:cancel`, now });
    } catch (err) {
        winston_logger.error(`refund for cancelled booking ${String(bookingId)} failed: ${(err as Error).message}`);
        return null;
    } finally {
        await syncEarningSafely(bookingId);
    }
};

/** Doctor declines or cancels: free the slot and refund the patient in full. */
export const releaseSlotForCancellation = async (bookingId: unknown, by: 'doctor' | 'system', now = new Date(), actorId?: string) => {
    const res = await Booking.updateOne(
        { _id: bookingId },
        { $set: { cancelledAt: now, cancelledBy: by }, $unset: { slotKey: 1, holdExpiresAt: 1 } }
    );
    const booking = await Booking.findById(bookingId, { isPaid: 1 }).lean();
    if (booking?.isPaid) await refundForCancellation(bookingId, 100, 'doctor_cancelled', { role: by, id: actorId ?? null }, now);
    else await syncEarningSafely(bookingId);
    return res;
};
