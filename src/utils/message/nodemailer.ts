import nodemailer from 'nodemailer';
import { mailOptions, decodedData, forgotPassword, BookingCompleteInterface, } from 'types';
import { verifyEmailTemplate } from './emailTemplate';
import dotenv from 'dotenv';
import { winston_logger } from '@utils/logger';
import { doctorBookingTemplate } from './doctorBookingTemplate';
import { patientBookingTemplate } from './patientBookingTemplate';
import { passwordResetTemplate } from './passwordResetEmail';
import { passwordChangeSuccessTemplate } from './passwordSuccessfulTemplate';
import Brevo from 'nodemailer-brevo-transport'
dotenv.config();

// const transporter = nodemailer.createTransport({
//     service: process.env.E_SERVICE,
//     auth: {
//         user: process.env.AUTH_EMAIL,
//         pass: process.env.AUTH_PASSWORD,
//     },
// });

const transporter = nodemailer.createTransport(
    new Brevo({
        apiKey: process.env.BREVO_API_KEY || ''
    })
)

const sendVerificationEmail = async (data: decodedData, token: string, clientUrl?: string) => {

    const mailOptions = <mailOptions>{
        from: `CareConnect <${process.env.AUTH_EMAIL}>`,
        to: data.email,
        subject: 'Verify Your Email',
        html: verifyEmailTemplate(data, token, clientUrl),
    };
    try {
        const sent = await transporter.sendMail(mailOptions);

        if (!sent.messageId.length) throw new Error('message not sent');

        return { sent }

    }
    catch (error: any) {
        winston_logger.error(error.message, error.stack)
        return { error }
    }
};


const sendResetPasswordEmail = async (respData: { email: string; token: string; id: string }) => {
    const mailOptions = <mailOptions>{
        from: `CareConnect <${process.env.AUTH_EMAIL}>`,
        to: respData.email,
        subject: 'Reset Your Password',
        html: passwordResetTemplate(respData.token, respData.id),
    };
    try {
        const sent = await transporter.sendMail(mailOptions);
        if (!sent.messageId.length) throw new Error('message not sent');

        return { sent }
    }
    catch (error: any) {
        winston_logger.error(error.message, error.stack);
        return { error }
    };
};

const sendResetPasswordSuccessfulEmail = async (respData: { name: string, email: string }) => {
    const mailOptions = <mailOptions>{
        from: `CareConnect <${process.env.AUTH_EMAIL}>`,
        to: respData.email,
        subject: 'Your CareConnect Password Has Been Changed',
        html: passwordChangeSuccessTemplate(respData.name),
    };
    try {
        const sent = await transporter.sendMail(mailOptions);
        if (!sent.messageId.length) throw new Error('message not sent');

        return { sent }
    }
    catch (error: any) {
        winston_logger.error(error.message, error.stack)
        return { error }
    };
};

const icsAttachment = (ics?: string) =>
    ics ? [{ filename: 'appointment.ics', content: ics, contentType: 'text/calendar; charset=utf-8; method=PUBLISH' }] : undefined;

/**
 * Sends with the .ics attached; if the transport rejects the attachment, sends
 * again without it so the message itself is never lost.
 */
const sendWithCalendar = async (options: mailOptions & { attachments?: unknown[] }) => {
    try {
        return await transporter.sendMail(options as any);
    } catch (error) {
        if (!options.attachments) throw error;
        winston_logger.error(`email with calendar attachment failed, retrying without: ${(error as Error).message}`);
        const { attachments, ...rest } = options;
        return transporter.sendMail(rest as any);
    }
};

/** Reminder / reschedule / cancellation emails (see appointmentNotifications). */
const sendAppointmentEmail = async ({ to, subject, html, ics, replyTo }: { to: string; subject: string; html: string; ics?: string; replyTo?: string }) => {
    try {
        const sent = await sendWithCalendar({
            from: `CareConnect <${process.env.AUTH_EMAIL}>`,
            to,
            subject,
            html,
            ...(replyTo ? { replyTo } : {}),
            attachments: icsAttachment(ics),
        } as any);
        if (!sent?.messageId?.length) throw new Error('message not sent');
        return { sent };
    } catch (error: any) {
        winston_logger.error(error.message, error.stack);
        return { error };
    }
};

const sendPatientBookingEmail = async (respData: BookingCompleteInterface, ics?: string) => {
    const mailOptions = <mailOptions & { attachments?: unknown[] }>{
        from: `CareConnect <${process.env.AUTH_EMAIL}>`,
        to: respData.patientEmail,
        subject: respData.appointmentTime ? `Appointment confirmed: ${respData.appointmentTime}` : 'Your Booking Confirmation',
        html: patientBookingTemplate(respData),
        attachments: icsAttachment(ics),
    };
    try {
        const sent = await sendWithCalendar(mailOptions);
        if (!sent.messageId.length) throw new Error('message not sent');

        return { sent }
    }
    catch (error: any) {
        winston_logger.error(error.message, error.stack);
        return { error }
    };
}

const sendDoctorBookingEmail = async (respData: BookingCompleteInterface, ics?: string) => {
    const mailOptions = <mailOptions & { attachments?: unknown[] }>{
        from: `CareConnect <${process.env.AUTH_EMAIL}>`,
        to: respData.doctorEmail,
        subject: respData.appointmentTime ? `New appointment: ${respData.appointmentTime}` : 'New Booking Alert',
        html: doctorBookingTemplate(respData),
        attachments: icsAttachment(ics),
    };
    try {
        const sent = await sendWithCalendar(mailOptions);
        if (!sent.messageId.length) throw new Error('message not sent');

        return { sent };
    }
    catch (error: any) {
        winston_logger.error(error.message, error.stack);
        return { error }
    };
}


export { transporter, sendAppointmentEmail, sendVerificationEmail, sendResetPasswordEmail, sendPatientBookingEmail, sendDoctorBookingEmail, sendResetPasswordSuccessfulEmail }