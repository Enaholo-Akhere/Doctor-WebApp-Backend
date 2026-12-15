import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import Booking from 'models/BookingSchema';
import { handleError } from '@utils/handledError';
import {
    cancelBookingByPatient,
    changePolicy,
    getAvailability,
    rescheduleBooking,
    SchedulingError,
} from 'Services/schedulingService';
import { calendarEvent, notifyCancelled, notifyRescheduled, populateBooking } from 'Services/appointmentNotifications';
import { buildIcs, googleCalendarUrl } from '@utils/calendar';
import { refundQuote } from 'Services/refundService';
import { toPatientBooking } from 'Services/pricingService';
import { publicPolicy, REFUNDS } from 'config/refunds';
import { SCHEDULING } from 'config/scheduling';
import { PAYOUTS } from 'config/payouts';

/**
 * GET /bookings/cancellation-policy (public): the policy's numbers, so the
 * policy page, checkout and dashboards always say the same as the code does.
 * Patient-facing only: neither the cancellation fee nor how a consultation is
 * shared with doctors is part of it.
 */
export const cancellationPolicyController = (_req: Request, res: Response) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.status(200).json({
        status: true,
        data: {
            ...publicPolicy(),
            rescheduleCutoffHours: SCHEDULING.changeCutoffHours,
            maxReschedules: SCHEDULING.maxReschedules,
            refundDays: '5–10 business days',
            updatedAt: REFUNDS.policyVersion,
        },
    });
};

/** GET /bookings/cancellation-policy/doctors (doctors and admins): how doctors are paid. */
export const doctorPolicyController = (_req: Request, res: Response) => {
    res.set('Cache-Control', 'private, max-age=300');
    res.status(200).json({
        status: true,
        data: {
            payoutDay: PAYOUTS.payoutDay,
            holdHours: PAYOUTS.holdHours,
            doctorSharePercent: Math.round((1 - PAYOUTS.commissionRate) * 100),
            commissionPercent: Math.round(PAYOUTS.commissionRate * 100),
        },
    });
};

const fail = (err: unknown, res: Response, next: NextFunction) => {
    if (err instanceof SchedulingError) {
        res.status(err.status).json({ status: false, message: err.message });
        return;
    }
    next(handleError(err as Error));
};

const parseDate = (v: unknown) => (typeof v === 'string' && v ? new Date(v) : undefined);

/** GET /bookings/availability/:doctorId?from=ISO&to=ISO (public). */
export const availabilityController = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = await getAvailability(req.params.doctorId, {
            from: parseDate(req.query.from),
            to: parseDate(req.query.to),
        });
        res.set('Cache-Control', 'no-store');
        res.status(200).json({ status: true, data });
    } catch (err) {
        fail(err, res, next);
    }
};

/** PATCH /bookings/:id/reschedule { start, timezone } (patient). */
export const rescheduleController = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id: userId, role } = res.locals.auth;
        if (role !== 'patient') throw new SchedulingError('Only patients can reschedule their appointments', 403);
        const { start, timezone } = (req.body ?? {}) as { start?: string; timezone?: string };
        const { booking, previousStart, firstSchedule } = await rescheduleBooking({
            bookingId: req.params.id,
            userId,
            start,
            patientTimezone: timezone,
        });
        res.status(200).json({
            status: true,
            message: firstSchedule ? 'Appointment scheduled' : 'Appointment moved',
            data: toPatientBooking(booking),
        });
        void notifyRescheduled(booking._id, firstSchedule ? null : previousStart);
    } catch (err) {
        fail(err, res, next);
    }
};

/** PATCH /bookings/:id/cancel { reason } (patient). */
export const cancelController = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id: userId, role } = res.locals.auth;
        if (role !== 'patient') throw new SchedulingError('Only patients can cancel here', 403);
        const { reason } = (req.body ?? {}) as { reason?: string };
        const { booking, refund, quote } = await cancelBookingByPatient({ bookingId: req.params.id, userId, reason });
        res.status(200).json({
            status: true,
            message: refund ? `Appointment cancelled. ${quote.percent}% of your payment is being refunded.` : 'Appointment cancelled',
            data: toPatientBooking(booking),
            refund: refund ? { status: refund.status, percent: refund.percent, amount: refund.amount, currency: refund.currency } : null,
        });
        if (booking.isPaid) void notifyCancelled(booking._id, 'patient');
    } catch (err) {
        fail(err, res, next);
    }
};

/** GET /bookings/:id/policy (patient): what can still be changed and why not. */
export const policyController = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id: userId } = res.locals.auth;
        if (!mongoose.isValidObjectId(req.params.id)) throw new SchedulingError('Booking not found', 404);
        const booking = await Booking.findOne({ _id: req.params.id, user: userId });
        if (!booking) throw new SchedulingError('Booking not found', 404);
        // What can still change, and exactly what cancelling now would refund.
        res.set('Cache-Control', 'no-store');
        res.status(200).json({ status: true, data: { ...changePolicy(booking), refund: refundQuote(booking) } });
    } catch (err) {
        fail(err, res, next);
    }
};

/** GET /bookings/:id/calendar[.ics] (patient or doctor of the booking). `?format=json` gives the Google link. */
export const calendarController = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id: who, role } = res.locals.auth;
        if (!mongoose.isValidObjectId(req.params.id)) throw new SchedulingError('Booking not found', 404);
        const b = await populateBooking(req.params.id);
        const isDoctor = role === 'doctor' && String(b?.doctor?._id) === String(who);
        const isPatient = String(b?.user?._id) === String(who);
        if (!b || (!isDoctor && !isPatient)) throw new SchedulingError('Booking not found', 404);
        const event = calendarEvent(b, isDoctor, (b as any).status === 'cancelled');
        if (!event) throw new SchedulingError('This appointment has no time yet', 400);

        if (req.query.format === 'json') {
            res.status(200).json({ status: true, data: { googleUrl: googleCalendarUrl(event) } });
            return;
        }
        res.set('Content-Type', 'text/calendar; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="careconnect-appointment-${String(b._id).slice(-6)}.ics"`);
        res.status(200).send(buildIcs(event));
    } catch (err) {
        fail(err, res, next);
    }
};
