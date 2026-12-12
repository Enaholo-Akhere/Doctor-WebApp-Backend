/**
 * Scheduling rules. Every value can be overridden with an env var so the
 * clinic can tune policy without a code change.
 */
const num = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export const SCHEDULING = {
    /** Earliest a slot can be booked, counted from now. */
    minNoticeMinutes: num(process.env.BOOKING_MIN_NOTICE_MINUTES, 120),
    /** How far ahead patients can book. */
    horizonDays: num(process.env.BOOKING_HORIZON_DAYS, 30),
    /** How long an unpaid checkout keeps a slot. Stripe sessions expire 5 min sooner. */
    holdMinutes: num(process.env.BOOKING_HOLD_MINUTES, 35),
    /** Free reschedule / cancel up to this many hours before the start. */
    changeCutoffHours: num(process.env.BOOKING_CHANGE_CUTOFF_HOURS, 24),
    /** Reschedules allowed per booking. */
    maxReschedules: num(process.env.BOOKING_MAX_RESCHEDULES, 2),
    /** Appointment length when a doctor hasn't chosen one. */
    defaultSlotMinutes: 30,
    allowedSlotMinutes: [15, 20, 30, 45, 60] as const,
    /** Days the availability endpoint returns per request. */
    maxDaysPerRequest: 31,
};

/** Reminder offsets before the appointment start. */
export const REMINDERS = {
    dayBeforeMinutes: 24 * 60,
    hourBeforeMinutes: 60,
    /** The job's cron expression (every minute by default). */
    cron: process.env.REMINDER_CRON || '* * * * *',
};

export const clientUrl = () =>
    (process.env.NODE_ENV === 'production' ? process.env.PROD_CLIENT_URL : process.env.DEV_CLIENT_URL) || '';
