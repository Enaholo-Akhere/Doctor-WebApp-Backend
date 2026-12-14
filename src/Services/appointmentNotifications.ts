import Booking from 'models/BookingSchema';
import { winston_logger } from '@utils/logger';
import { sendAppointmentEmail, sendDoctorBookingEmail, sendPatientBookingEmail } from '@utils/message/nodemailer';
import { appointmentTemplate } from '@utils/message/appointmentTemplate';
import { buildIcs, CalendarEvent, formatAppointment, googleCalendarUrl } from '@utils/calendar';
import { sendToUser } from 'Services/pushService';
import { clientUrl } from 'config/scheduling';

/**
 * Every message about an appointment: confirmation, reminders, reschedule and
 * cancellation, to patient and doctor, by email and web push. All best-effort:
 * a failed email or push is logged and never breaks the booking itself.
 */

type Party = { _id: unknown; name: string; email: string; timezone?: string };
export interface PopulatedBooking {
    _id: unknown;
    doctor: Party;
    user: Party;
    appointmentStart?: Date;
    appointmentEnd?: Date;
    doctorTimezone?: string;
    patientTimezone?: string;
    ticketPrice?: string;
    rescheduleCount?: number;
    needsReschedule?: boolean;
    createdAt: Date;
    paymentDetail?: any;
}

export const populateBooking = (bookingId: unknown) =>
    Booking.findById(bookingId).populate([
        { path: 'doctor', select: 'name email timezone ticketPrice' },
        { path: 'user', select: 'name email' },
    ]) as unknown as Promise<(PopulatedBooking & { toObject(): any }) | null>;

const patientUrl = () => `${clientUrl()}/users/profile/me?tab=appointments`;
const doctorUrl = () => `${clientUrl()}/dashboard/profile/me?tab=appointments`;
const bookingRef = (b: PopulatedBooking) => String(b._id).slice(-8).toUpperCase();

const zones = (b: PopulatedBooking) => ({
    patient: b.patientTimezone || b.doctorTimezone || 'UTC',
    doctor: b.doctor?.timezone || b.doctorTimezone || 'UTC',
});

export const calendarEvent = (b: PopulatedBooking, forDoctor = false, cancelled = false): CalendarEvent | null =>
    b.appointmentStart && b.appointmentEnd
        ? {
              uid: `booking-${String(b._id)}@careconnect`,
              start: b.appointmentStart,
              end: b.appointmentEnd,
              title: forDoctor ? `CareConnect consultation with ${b.user.name}` : `CareConnect consultation with Dr. ${b.doctor.name}`,
              description: forDoctor
                  ? `Online consultation with ${b.user.name}. Join from your CareConnect dashboard.`
                  : `Online consultation with Dr. ${b.doctor.name}. Join from your CareConnect dashboard a few minutes early.`,
              url: forDoctor ? doctorUrl() : patientUrl(),
              sequence: b.rescheduleCount ?? 0,
              cancelled,
          }
        : null;

const push = (userId: unknown, title: string, body: string, tag: string, url: string) =>
    sendToUser(String(userId), { type: 'booking', title, body, tag, url }, { ttl: 60 * 60 * 6, urgency: 'high' }).catch(
        (e) => winston_logger.error(`appointment push failed: ${e?.message ?? e}`)
    );

const settle = async (label: string, tasks: Promise<unknown>[]) => {
    const results = await Promise.allSettled(tasks);
    results.forEach((r) => r.status === 'rejected' && winston_logger.error(`${label}: ${(r.reason as Error)?.message}`));
};

/** Payment confirmed: existing confirmation emails, now with the time and an .ics. */
export const notifyConfirmed = async (bookingId: unknown) => {
    const b = await populateBooking(bookingId);
    if (!b) return;
    const z = zones(b);
    const base = {
        patientName: b.user.name,
        doctorName: b.doctor.name,
        ticketPrice: b.ticketPrice ?? '',
        patientEmail: b.user.email,
        doctorEmail: b.doctor.email,
        bookingRef: bookingRef(b),
        bookedOn: formatAppointment(b.createdAt, z.patient),
        paymentDetail: b.paymentDetail
            ? {
                  customerCurrency: b.paymentDetail.customerCurrency,
                  baseCurrency: b.paymentDetail.baseCurrency,
                  amountPaid: b.paymentDetail.amountPaid,
                  baseAmount: b.paymentDetail.baseAmount,
              }
            : undefined,
    };
    const patientEvent = calendarEvent(b);
    const doctorEvent = calendarEvent(b, true);
    const when = (zone: string) => (b.appointmentStart ? formatAppointment(b.appointmentStart, zone) : undefined);

    await settle('booking confirmation', [
        sendPatientBookingEmail({ ...base, appointmentTime: when(z.patient) }, patientEvent ? buildIcs(patientEvent) : undefined),
        sendDoctorBookingEmail(
            {
                ...base,
                // Doctors see their own price, not what the patient paid.
                paymentDetail: base.paymentDetail ? { ...base.paymentDetail, baseAmount: Number(b.ticketPrice) || base.paymentDetail.baseAmount } : undefined,
                bookedOn: formatAppointment(b.createdAt, z.doctor),
                appointmentTime: when(z.doctor),
            },
            doctorEvent ? buildIcs(doctorEvent) : undefined
        ),
        push(
            b.doctor._id,
            'New appointment',
            b.appointmentStart ? `${b.user.name} booked ${when(z.doctor)}.` : `${b.user.name} booked a consultation.`,
            `booking-${String(b._id)}`,
            '/dashboard/profile/me?tab=appointments'
        ),
        ...(b.needsReschedule
            ? [
                  sendAppointmentEmail({
                      to: b.user.email,
                      subject: 'Please choose a new time for your appointment',
                      html: appointmentTemplate({
                          heading: 'Pick a new time',
                          subheading: 'Your payment went through',
                          greetingName: b.user.name,
                          intro: `Your payment for a consultation with Dr. ${b.doctor.name} was received, but the time you chose was taken while the payment was processing. Please pick a new time. There is no extra charge.`,
                          rows: [{ label: 'Reference', value: bookingRef(b) }],
                          cta: { label: 'Choose a time', url: patientUrl() },
                      }),
                  }),
              ]
            : []),
    ]);
};

export type ReminderKind = 'dayBefore' | 'hourBefore';

/** 24 h / 1 h reminder to both sides. */
export const notifyReminder = async (bookingId: unknown, kind: ReminderKind) => {
    const b = await populateBooking(bookingId);
    if (!b?.appointmentStart) return;
    const z = zones(b);
    const soon = kind === 'hourBefore';
    const lead = soon ? 'in about 1 hour' : 'tomorrow';
    const patientEvent = calendarEvent(b)!;
    const doctorEvent = calendarEvent(b, true)!;

    await settle(`${kind} reminder`, [
        sendAppointmentEmail({
            to: b.user.email,
            subject: soon ? `Starting soon: your appointment with Dr. ${b.doctor.name}` : `Reminder: your appointment with Dr. ${b.doctor.name} is ${lead}`,
            html: appointmentTemplate({
                icon: soon ? '⏰' : '🗓️',
                heading: soon ? 'Your appointment starts soon' : 'Appointment reminder',
                subheading: `Your consultation is ${lead}`,
                greetingName: b.user.name,
                intro: soon
                    ? 'Find a quiet spot with a good connection, and have any test results or medicines you want to discuss to hand. Open your dashboard a few minutes early to join.'
                    : `This is a reminder of your consultation with Dr. ${b.doctor.name}. You can still reschedule from your dashboard if you need to, up to 24 hours before.`,
                rows: [
                    { label: 'When', value: formatAppointment(b.appointmentStart, z.patient) },
                    { label: 'Doctor', value: `Dr. ${b.doctor.name}` },
                    { label: 'Reference', value: bookingRef(b) },
                ],
                cta: { label: soon ? 'Open my dashboard' : 'View appointment', url: patientUrl() },
                secondaryCta: soon ? undefined : { label: 'Add to Google Calendar', url: googleCalendarUrl(patientEvent) },
            }),
            ics: soon ? undefined : buildIcs(patientEvent),
        }),
        sendAppointmentEmail({
            to: b.doctor.email,
            subject: soon ? `Starting soon: consultation with ${b.user.name}` : `Reminder: consultation with ${b.user.name} ${lead}`,
            html: appointmentTemplate({
                icon: soon ? '⏰' : '🗓️',
                heading: soon ? 'Consultation starts soon' : 'Consultation reminder',
                subheading: `With ${b.user.name}, ${lead}`,
                greetingName: `Dr. ${b.doctor.name}`,
                intro: `You have a consultation with ${b.user.name}. Their health profile is available in your dashboard.`,
                rows: [
                    { label: 'When', value: formatAppointment(b.appointmentStart, z.doctor) },
                    { label: 'Patient', value: b.user.name },
                    { label: 'Reference', value: bookingRef(b) },
                ],
                cta: { label: 'Open dashboard', url: doctorUrl() },
            }),
            ics: soon ? undefined : buildIcs(doctorEvent),
        }),
        push(
            b.user._id,
            soon ? 'Your appointment starts soon' : 'Appointment tomorrow',
            `With Dr. ${b.doctor.name}, ${formatAppointment(b.appointmentStart, z.patient)}`,
            `reminder-${String(b._id)}`,
            '/users/profile/me?tab=appointments'
        ),
        push(
            b.doctor._id,
            soon ? 'Consultation starts soon' : 'Consultation tomorrow',
            `With ${b.user.name}, ${formatAppointment(b.appointmentStart, z.doctor)}`,
            `reminder-${String(b._id)}`,
            '/dashboard/profile/me?tab=appointments'
        ),
    ]);
};

/** Patient moved (or first scheduled) the appointment. */
export const notifyRescheduled = async (bookingId: unknown, previousStart: Date | null) => {
    const b = await populateBooking(bookingId);
    if (!b?.appointmentStart) return;
    const z = zones(b);
    const patientEvent = calendarEvent(b)!;
    const doctorEvent = calendarEvent(b, true)!;
    const moved = Boolean(previousStart);

    await settle('reschedule notice', [
        sendAppointmentEmail({
            to: b.user.email,
            subject: `${moved ? 'Appointment moved' : 'Appointment scheduled'}: ${formatAppointment(b.appointmentStart, z.patient)}`,
            html: appointmentTemplate({
                heading: moved ? 'Appointment moved' : 'Appointment scheduled',
                subheading: 'Your calendar invite is attached',
                greetingName: b.user.name,
                intro: `Your consultation with Dr. ${b.doctor.name} is now booked for the time below. We'll remind you 24 hours and 1 hour before.`,
                rows: [
                    { label: 'New time', value: formatAppointment(b.appointmentStart, z.patient) },
                    ...(previousStart ? [{ label: 'Previous time', value: formatAppointment(previousStart, z.patient) }] : []),
                    { label: 'Doctor', value: `Dr. ${b.doctor.name}` },
                ],
                cta: { label: 'View appointment', url: patientUrl() },
                secondaryCta: { label: 'Add to Google Calendar', url: googleCalendarUrl(patientEvent) },
            }),
            ics: buildIcs(patientEvent),
        }),
        sendAppointmentEmail({
            to: b.doctor.email,
            subject: `${moved ? 'Consultation moved' : 'Consultation scheduled'}: ${b.user.name}`,
            html: appointmentTemplate({
                heading: moved ? 'Consultation moved' : 'Consultation scheduled',
                subheading: `${b.user.name} ${moved ? 'picked a new time' : 'chose a time'}`,
                greetingName: `Dr. ${b.doctor.name}`,
                intro: `${b.user.name} ${moved ? 'moved their consultation' : 'scheduled their consultation'}. Your calendar invite is attached.`,
                rows: [
                    { label: 'New time', value: formatAppointment(b.appointmentStart, z.doctor) },
                    ...(previousStart ? [{ label: 'Previous time', value: formatAppointment(previousStart, z.doctor) }] : []),
                    { label: 'Patient', value: b.user.name },
                ],
                cta: { label: 'Open dashboard', url: doctorUrl() },
            }),
            ics: buildIcs(doctorEvent),
        }),
        push(
            b.doctor._id,
            moved ? 'Consultation moved' : 'Consultation scheduled',
            `${b.user.name}: ${formatAppointment(b.appointmentStart, z.doctor)}`,
            `booking-${String(b._id)}`,
            '/dashboard/profile/me?tab=appointments'
        ),
    ]);
};

/** Either side cancelled: tell the other one (and confirm to the canceller). */
export const notifyCancelled = async (bookingId: unknown, by: 'patient' | 'doctor') => {
    const b = await populateBooking(bookingId);
    if (!b) return;
    const z = zones(b);
    const when = (zone: string) => (b.appointmentStart ? formatAppointment(b.appointmentStart, zone) : 'Not scheduled');
    const patientEvent = calendarEvent(b, false, true);
    const doctorEvent = calendarEvent(b, true, true);

    await settle('cancellation notice', [
        sendAppointmentEmail({
            to: b.user.email,
            subject: by === 'patient' ? 'Your appointment has been cancelled' : `Dr. ${b.doctor.name} cancelled your appointment`,
            html: appointmentTemplate({
                icon: '✖️',
                heading: 'Appointment cancelled',
                subheading: by === 'patient' ? 'As you requested' : 'By your doctor',
                greetingName: b.user.name,
                intro:
                    by === 'patient'
                        ? `Your consultation with Dr. ${b.doctor.name} has been cancelled and the time released.`
                        : `Dr. ${b.doctor.name} is unable to keep this appointment. You can book another time or another doctor.`,
                rows: [
                    { label: 'Was scheduled for', value: when(z.patient) },
                    { label: 'Reference', value: bookingRef(b) },
                ],
                cta: { label: 'Find a doctor', url: `${clientUrl()}/doctors` },
                note: 'If you paid for this appointment, our support team will handle your refund. Reply to this email if you have any questions.',
            }),
            ics: patientEvent ? buildIcs(patientEvent) : undefined,
        }),
        sendAppointmentEmail({
            to: b.doctor.email,
            subject: by === 'patient' ? `${b.user.name} cancelled their consultation` : `You cancelled a consultation with ${b.user.name}`,
            html: appointmentTemplate({
                icon: '✖️',
                heading: 'Consultation cancelled',
                subheading: by === 'patient' ? 'By the patient' : 'By you',
                greetingName: `Dr. ${b.doctor.name}`,
                intro: 'This time is free again and can be booked by other patients.',
                rows: [
                    { label: 'Was scheduled for', value: when(z.doctor) },
                    { label: 'Patient', value: b.user.name },
                ],
                cta: { label: 'Open dashboard', url: doctorUrl() },
            }),
            ics: doctorEvent ? buildIcs(doctorEvent) : undefined,
        }),
        by === 'patient'
            ? push(b.doctor._id, 'Consultation cancelled', `${b.user.name} cancelled (${when(z.doctor)}).`, `booking-${String(b._id)}`, '/dashboard/profile/me?tab=appointments')
            : Promise.resolve(),
    ]);
};
