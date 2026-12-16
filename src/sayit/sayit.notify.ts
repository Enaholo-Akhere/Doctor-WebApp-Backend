import cron from 'node-cron';
import { transporter } from '@utils/message/nodemailer';
import { winston_logger } from '@utils/logger';
import { SAYIT } from 'config/sayit';
import { SayItProfile } from './sayit.models';

const DAY = 86_400_000;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The alert email. It never includes the message itself: that stays private in their inbox. */
export const alertEmail = (name: string, count: number) => {
    const inbox = `${SAYIT.clientUrl()}/say-it/inbox`;
    const subject = count > 1 ? `💌 ${count} new kind messages are waiting for you` : '💌 Someone sent you a kind message';
    const lead = count > 1 ? `You have ${count} new anonymous messages on Say It.` : 'Someone just sent you an anonymous message on Say It.';
    const html = `<!doctype html><html><body style="margin:0;background:#effaf8;font-family:Arial,Helvetica,sans-serif;color:#032c29">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:480px;background:#ffffff;border-radius:20px;padding:32px" cellpadding="0" cellspacing="0">
<tr><td style="font-size:40px;text-align:center">💌</td></tr>
<tr><td style="font-size:22px;font-weight:bold;text-align:center;padding:12px 0 4px">Hi ${esc(name)},</td></tr>
<tr><td style="font-size:16px;line-height:1.5;text-align:center;color:#3d5a57">${esc(lead)} Open your inbox to read it, reply, or share it as a card.</td></tr>
<tr><td align="center" style="padding:24px 0 8px"><a href="${inbox}" style="background:#109b8f;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:999px;display:inline-block">Read my messages</a></td></tr>
<tr><td style="font-size:12px;line-height:1.5;text-align:center;color:#6b8582;padding-top:16px">CareConnect – Say It. You can turn these emails off in your Say It settings.</td></tr>
</table></td></tr></table></body></html>`;
    const text = `Hi ${name},\n\n${lead} Read it here: ${inbox}\n\nYou can turn these emails off in your Say It settings.`;
    return { subject, html, text };
};

const send = async (p: { email: string; displayName: string }, count: number) => {
    const m = alertEmail(p.displayName, count);
    await transporter.sendMail({ from: `CareConnect Say It <${process.env.AUTH_EMAIL}>`, to: p.email, ...m });
};

/**
 * At most one alert email a day per person, to protect the Brevo daily limit:
 * the first new message is emailed at once; later ones wait for the daily digest.
 */
export const notifyNewMessage = async (p: InstanceType<typeof SayItProfile>, now = new Date()) => {
    if (!p.emailAlerts) return 'off';
    if (!p.lastAlertAt || now.getTime() - p.lastAlertAt.getTime() >= DAY) {
        // Claim the slot first so two messages at once send one email.
        const claimed = await SayItProfile.findOneAndUpdate(
            { _id: p._id, $or: [{ lastAlertAt: null }, { lastAlertAt: { $lte: new Date(now.getTime() - DAY) } }] },
            { lastAlertAt: now, pendingAlerts: 0 },
        );
        if (claimed) {
            await send(p, 1);
            return 'sent';
        }
    }
    await SayItProfile.updateOne({ _id: p._id }, { $inc: { pendingAlerts: 1 } });
    return 'queued';
};

/** One summary email for everyone with messages they haven't been told about. */
export const sendDigests = async (now = new Date()) => {
    const due = await SayItProfile.find({
        emailAlerts: true,
        pendingAlerts: { $gt: 0 },
        $or: [{ lastAlertAt: null }, { lastAlertAt: { $lte: new Date(now.getTime() - 20 * 3_600_000) } }],
    }).limit(150);
    let sent = 0;
    for (const p of due) {
        const count = p.pendingAlerts;
        const claimed = await SayItProfile.findOneAndUpdate(
            { _id: p._id, pendingAlerts: count },
            { pendingAlerts: 0, lastAlertAt: now },
        );
        if (!claimed) continue;
        try {
            await send(p, count);
            sent++;
        } catch (e: any) {
            winston_logger.error(`sayit: digest to ${p._id} failed: ${e?.message}`);
        }
    }
    return sent;
};

let task: ReturnType<typeof cron.schedule> | null = null;

export const startSayItJob = () => {
    if (task) return task;
    if (!cron.validate(SAYIT.dailyCron())) {
        winston_logger.error('sayit: invalid SAYIT_DAILY_CRON, job not scheduled');
        return null;
    }
    task = cron.schedule(
        SAYIT.dailyCron(),
        async () => {
            try {
                // Imported here to avoid a cycle (the service imports this file).
                const { clearOldSenderData } = await import('./sayit.service');
                const [digests, cleared] = await Promise.all([sendDigests(), clearOldSenderData()]);
                winston_logger.info(`sayit: ${digests} digests sent, sender data cleared on ${cleared} conversations`);
            } catch (e: any) {
                winston_logger.error(`sayit job failed: ${e?.message ?? e}`);
            }
        },
        { timezone: 'UTC' },
    );
    return task;
};
