import Refund from 'models/RefundSchema';
import { sendAppointmentEmail } from '@utils/message/nodemailer';
import { appointmentTemplate } from '@utils/message/appointmentTemplate';
import { sendToUser } from 'Services/pushService';
import { clientUrl } from 'config/scheduling';
import { winston_logger } from '@utils/logger';

/** Patient emails and pushes about refunds. Best-effort: never breaks the refund. */

export const formatMoney = (amount: number, currency: string) => {
    try {
        return new Intl.NumberFormat('en', { style: 'currency', currency }).format(amount);
    } catch {
        return `${amount.toFixed(2)} ${currency}`;
    }
};

/** The refund is on its way back to the card or account the patient paid with. */
export const notifyRefundUpdate = async (refundId: unknown) => {
    try {
        const r = await Refund.findById(refundId)
            .populate({ path: 'user', select: 'name email' })
            .populate({ path: 'doctor', select: 'name' })
            .lean<any>();
        if (!r?.user) return;
        const money = formatMoney(r.amount, r.currency);
        const url = `${clientUrl()}/users/profile/me?tab=appointments`;
        const ref = String(r.booking).slice(-8).toUpperCase();
        const why =
            r.reason === 'doctor_cancelled'
                ? `Dr. ${r.doctor?.name ?? 'your doctor'} had to cancel your appointment, so you are getting a full refund.`
                : r.reason === 'admin'
                  ? 'Our support team has issued you a refund.'
                  : r.percent >= 100
                    ? 'You cancelled your appointment in time for a full refund.'
                    : `You cancelled less than a day before your appointment, so ${r.percent}% of what you paid is being refunded.`;

        await Promise.allSettled([
            sendAppointmentEmail({
                to: r.user.email,
                subject: `Your refund of ${money} is on its way`,
                html: appointmentTemplate({
                    icon: '💳',
                    heading: 'Your refund is on its way',
                    subheading: `${money} back to your original payment method`,
                    greetingName: r.user.name,
                    intro: `${why} It usually reaches your account in 5–10 business days, depending on your bank.`,
                    rows: [
                        { label: 'Refund', value: money },
                        { label: 'Share of what you paid', value: `${r.percent}%` },
                        { label: 'Reference', value: ref },
                    ],
                    cta: { label: 'View your appointments', url },
                    secondaryCta: { label: 'Cancellation policy', url: `${clientUrl()}/cancellation-policy` },
                }),
            }),
            sendToUser(String(r.user._id), { type: 'booking', title: 'Refund on its way', body: `${money} is being returned to your original payment method.`, tag: `refund-${String(r._id)}`, url }, { ttl: 60 * 60 * 24, urgency: 'normal' }),
        ]);
    } catch (err) {
        winston_logger.error(`refund notification failed: ${(err as Error)?.message}`);
    }
};
