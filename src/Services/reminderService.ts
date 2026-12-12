import cron from 'node-cron';
import Booking from 'models/BookingSchema';
import { winston_logger } from '@utils/logger';
import { REMINDERS } from 'config/scheduling';
import { releaseExpiredHolds } from 'Services/schedulingService';
import { notifyReminder, ReminderKind } from 'Services/appointmentNotifications';

/**
 * Appointment reminders, 24 h and 1 h before the start.
 *
 * The job runs every minute. Each reminder is *claimed* with an atomic
 * update before it is sent, so it goes out once even if several server
 * instances run the job, and a sweep after downtime catches up on any
 * reminder whose window is still open (a 1 h reminder is never sent after
 * the appointment has started).
 */

const MIN = 60_000;
const BATCH = 200;

const due = (kind: ReminderKind, now: Date) => {
    const field = kind === 'dayBefore' ? 'reminders.dayBeforeAt' : 'reminders.hourBeforeAt';
    const window =
        kind === 'dayBefore'
            ? // Still more than an hour away, at most a day away.
              { $gt: new Date(now.getTime() + REMINDERS.hourBeforeMinutes * MIN), $lte: new Date(now.getTime() + REMINDERS.dayBeforeMinutes * MIN) }
            : { $gt: now, $lte: new Date(now.getTime() + REMINDERS.hourBeforeMinutes * MIN) };
    return {
        field,
        filter: {
            status: 'approved',
            isPaid: true,
            needsReschedule: { $ne: true },
            slotKey: { $type: 'string' },
            appointmentStart: window,
            [field]: { $exists: false },
        },
    };
};

const sweep = async (kind: ReminderKind, now: Date, send: typeof notifyReminder) => {
    const { field, filter } = due(kind, now);
    const candidates = await Booking.find(filter, { _id: 1, appointmentStart: 1 }).sort({ appointmentStart: 1 }).limit(BATCH).lean();
    let sent = 0;
    for (const c of candidates) {
        // Claim: only one sweeper wins, and only if the time hasn't changed meanwhile.
        const claimed = await Booking.findOneAndUpdate(
            { _id: c._id, appointmentStart: c.appointmentStart, [field]: { $exists: false } },
            { $set: { [field]: now } },
            { new: true }
        );
        if (!claimed) continue;
        if (kind === 'hourBefore' && !claimed.reminders?.dayBeforeAt) {
            // Never send "tomorrow" after "in 1 hour".
            await Booking.updateOne({ _id: c._id, 'reminders.dayBeforeAt': { $exists: false } }, { $set: { 'reminders.dayBeforeAt': now } });
        }
        try {
            await send(c._id, kind);
            sent++;
        } catch (e: any) {
            winston_logger.error(`reminder ${kind} for ${String(c._id)} failed: ${e?.message ?? e}`);
        }
    }
    return sent;
};

/** One pass: release lapsed checkout holds, then send due reminders. */
export const runReminderSweep = async (now = new Date(), send: typeof notifyReminder = notifyReminder) => {
    const holdsReleased = await releaseExpiredHolds(now);
    // 1 h first: an appointment that is already within the hour skips "tomorrow".
    const hourBefore = await sweep('hourBefore', now, send);
    const dayBefore = await sweep('dayBefore', now, send);
    if (holdsReleased || hourBefore || dayBefore) {
        winston_logger.info(`reminders: ${dayBefore} day-before, ${hourBefore} hour-before sent; ${holdsReleased} holds released`);
    }
    return { holdsReleased, dayBefore, hourBefore };
};

let task: cron.ScheduledTask | null = null;
let running = false;

export const startReminderJob = () => {
    if (task) return task;
    if (!cron.validate(REMINDERS.cron)) {
        winston_logger.error('reminders: invalid REMINDER_CRON, job not scheduled');
        return null;
    }
    task = cron.schedule(
        REMINDERS.cron,
        () => {
            if (running) return; // a slow sweep must not overlap the next tick
            running = true;
            runReminderSweep()
                .catch((e) => winston_logger.error(`reminder sweep failed: ${e?.message ?? e}`))
                .finally(() => {
                    running = false;
                });
        },
        { timezone: 'UTC' }
    );
    return task;
};
