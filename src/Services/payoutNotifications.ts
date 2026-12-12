import Payout from 'models/PayoutSchema';
import Doctor from 'models/DoctorSchema';
import { sendAppointmentEmail } from '@utils/message/nodemailer';
import { appointmentTemplate } from '@utils/message/appointmentTemplate';
import { sendToUser } from 'Services/pushService';
import { clientUrl } from 'config/scheduling';
import { winston_logger } from '@utils/logger';

/** Emails and pushes for doctors about their money. Failures are logged, never thrown. */

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthName = (period: string) => {
    const [y, m] = period.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};
const earningsUrl = () => `${clientUrl()}/dashboard/profile/me?tab=earnings`;

const notify = async (doctorId: unknown, email: { to: string; subject: string; html: string }, push: { title: string; body: string; tag: string }) => {
    const results = await Promise.allSettled([
        sendAppointmentEmail(email),
        sendToUser(String(doctorId), { type: 'booking', ...push, url: '/dashboard/profile/me?tab=earnings' }, { ttl: 60 * 60 * 24, urgency: 'normal' }),
    ]);
    results.forEach((r) => r.status === 'rejected' && winston_logger.error(`payout notification failed: ${(r.reason as Error)?.message}`));
};

/** On the payout day: "your statement for January is ready". */
export const notifyStatementReady = async (payoutId: unknown) => {
    try {
        const p = await Payout.findById(payoutId).lean();
        const d = p && (await Doctor.findById(p.doctor).select('name email +payoutAccount').lean());
        if (!p || !d) return;
        const hasAccount = Boolean(d.payoutAccount?.accountNumberEnc);
        const html = appointmentTemplate({
            heading: 'Your payout statement is ready',
            subheading: monthName(p.period),
            greetingName: `Dr. ${d.name}`,
            intro: `Here is what you earned from consultations that took place before ${new Date(p.cutoff).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })}.`,
            rows: [
                { label: 'Amount to be paid', value: usd(p.amountCents) },
                { label: 'Consultations', value: String(p.earningCount) },
                { label: 'Consultation fees', value: usd(p.grossCents) },
                { label: 'CareConnect commission', value: usd(p.commissionCents) },
            ],
            cta: { label: hasAccount ? 'View earnings' : 'Add payout details', url: earningsUrl() },
            note: hasAccount
                ? 'We send payouts to the bank account in your Earnings page. You will get another email when it has been sent.'
                : 'We can’t pay you until you add your bank details. Please add them in your Earnings page.',
        });
        await notify(d._id, { to: d.email, subject: `Your CareConnect payout for ${monthName(p.period)}: ${usd(p.amountCents)}`, html }, {
            title: 'Payout statement ready',
            body: `${usd(p.amountCents)} for ${monthName(p.period)}${hasAccount ? '' : '. Add your bank details to get paid.'}`,
            tag: `payout-${p._id}`,
        });
    } catch (err) {
        winston_logger.error(`notifyStatementReady: ${(err as Error).message}`);
    }
};

/** After an admin marks a statement paid. */
export const notifyPayoutSent = async (payoutId: unknown) => {
    try {
        const p = await Payout.findById(payoutId).lean();
        const d = p && (await Doctor.findById(p.doctor).select('name email').lean());
        if (!p || !d) return;
        const acct = p.accountSnapshot;
        const html = appointmentTemplate({
            heading: 'Your payout has been sent',
            subheading: monthName(p.period),
            greetingName: `Dr. ${d.name}`,
            intro: 'We have sent your monthly payout. Depending on your bank it can take a few working days to arrive.',
            rows: [
                { label: 'Amount', value: `${usd(p.amountCents)} (USD)` },
                ...(acct?.bankName ? [{ label: 'Sent to', value: `${acct.bankName} ••••${acct.accountLast4 ?? ''}` }] : []),
                ...(p.reference ? [{ label: 'Reference', value: p.reference }] : []),
            ],
            cta: { label: 'View earnings', url: earningsUrl() },
            note: 'If it hasn’t arrived within 5 working days, reply to this email with the reference above.',
        });
        await notify(d._id, { to: d.email, subject: `Payout sent: ${usd(p.amountCents)}`, html }, {
            title: 'Payout sent',
            body: `${usd(p.amountCents)} for ${monthName(p.period)} is on its way.`,
            tag: `payout-${p._id}`,
        });
    } catch (err) {
        winston_logger.error(`notifyPayoutSent: ${(err as Error).message}`);
    }
};

/** Security notice whenever bank details change, so a hijacked account can't quietly redirect payouts. */
export const notifyPayoutAccountChanged = async (
    doctor: { _id: unknown; name: string; email: string },
    account: { bankName?: string; accountLast4?: string } | null,
    wasSet: boolean
) => {
    try {
        const html = appointmentTemplate({
            heading: wasSet ? 'Your payout details were changed' : 'Payout details added',
            subheading: 'Account security',
            greetingName: `Dr. ${doctor.name}`,
            intro: wasSet
                ? 'The bank account we send your payouts to has just been changed.'
                : 'You have added the bank account we will send your monthly payouts to.',
            rows: account?.bankName ? [{ label: 'Payouts now go to', value: `${account.bankName} ••••${account.accountLast4 ?? ''}` }] : [],
            cta: { label: 'Review payout details', url: earningsUrl() },
            note: 'If you didn’t make this change, reset your password straight away and contact CareConnect support.',
        });
        await notify(doctor._id, { to: doctor.email, subject: wasSet ? 'Your payout details were changed' : 'Payout details added', html }, {
            title: wasSet ? 'Payout details changed' : 'Payout details added',
            body: 'If this wasn’t you, contact CareConnect support.',
            tag: 'payout-account',
        });
    } catch (err) {
        winston_logger.error(`notifyPayoutAccountChanged: ${(err as Error).message}`);
    }
};
