import mongoose from 'mongoose';
import Campaign from './campaign.model';
import CampaignSend from './campaignSend.model';
import Subscriber from './subscriber.model';
import { renderEmail, sanitizeCampaignHtml } from './render';
import { cleanTags } from './subscriber.service';
import { appError } from '@utils/appError';
import { toCsv } from '@utils/csv';
import { winston_logger } from '@utils/logger';
import { transporter } from '@utils/message/nodemailer';
import { MARKETING, type CampaignStatus, type SubscriberSource } from 'config/marketing';

export type Segment = { sources?: SubscriberSource[]; tagsAny?: string[]; tagsNone?: string[]; joinedAfter?: Date | string | null };

/** The subscribers a segment means. Only "subscribed" people ever get a campaign. */
export const segmentQuery = (s: Segment = {}) => {
    // Minors (sign-ups under 18) never get campaigns until they come of age.
    const q: Record<string, unknown> = { status: 'subscribed', $or: [{ minorUntil: null }, { minorUntil: { $lte: new Date() } }] };
    if (s.sources?.length) q.source = { $in: s.sources };
    const tags: Record<string, unknown> = {};
    if (s.tagsAny?.length) tags.$in = cleanTags(s.tagsAny);
    if (s.tagsNone?.length) tags.$nin = cleanTags(s.tagsNone);
    if (Object.keys(tags).length) q.tags = tags;
    if (s.joinedAfter) q.createdAt = { $gte: new Date(s.joinedAfter) };
    return q;
};

export const audienceCount = (s: Segment) => Subscriber.countDocuments(segmentQuery(s));

const DAY_MS = 24 * 60 * 60 * 1000;

const sentInLastDay = () => CampaignSend.countDocuments({ status: 'sent', sentAt: { $gte: new Date(Date.now() - DAY_MS) } });

/** Roughly how many hours sending `n` emails takes, given the batch size and the daily cap. */
const estimateHours = (n: number) => {
    const cap = MARKETING.dailyCap();
    const perHour = MARKETING.batchSize() * 60;
    return n <= cap ? n / perHour : Math.floor(n / cap) * 24 + (n % cap) / perHour;
};

// ── CRUD ────────────────────────────────────────────────────────────────

type CampaignInput = {
    name?: string;
    subject?: string;
    preheader?: string;
    fromName?: string;
    html?: string;
    segment?: Segment;
};

const clean = (input: CampaignInput) => ({
    ...input,
    ...(input.html !== undefined ? { html: sanitizeCampaignHtml(input.html) } : {}),
    ...(input.segment
        ? {
              segment: {
                  sources: input.segment.sources ?? [],
                  tagsAny: cleanTags(input.segment.tagsAny),
                  tagsNone: cleanTags(input.segment.tagsNone),
                  joinedAfter: input.segment.joinedAfter ? new Date(input.segment.joinedAfter) : undefined,
              },
          }
        : {}),
});

export const createCampaign = (input: CampaignInput, adminId: string) =>
    Campaign.create({ name: input.name || 'Untitled campaign', ...clean(input), createdBy: adminId });

const findCampaign = async (id: string) => {
    const c = mongoose.isValidObjectId(id) ? await Campaign.findById(id) : null;
    if (!c) throw appError({ message: 'Campaign not found', statusCode: 404 });
    return c;
};

export const getCampaign = async (id: string) => {
    const c = await findCampaign(id);
    const [audience, queued] = await Promise.all([
        c.status === 'draft' || c.status === 'scheduled' ? audienceCount(c.segment as Segment) : Promise.resolve(c.stats?.recipients ?? 0),
        CampaignSend.countDocuments({ campaign: c._id, status: 'queued' }),
    ]);
    return { ...c.toObject(), audience, queued, etaHours: estimateHours(queued || audience) };
};

export const listCampaigns = async ({ status, page = 1, limit = 20 }: { status?: CampaignStatus; page?: number; limit?: number }) => {
    const filter = status ? { status } : {};
    const size = Math.min(Math.max(limit, 1), 50);
    const [items, total] = await Promise.all([
        Campaign.find(filter).sort({ createdAt: -1 }).skip((Math.max(page, 1) - 1) * size).limit(size).select('-html').lean(),
        Campaign.countDocuments(filter),
    ]);
    return { items, total, page, pages: Math.max(1, Math.ceil(total / size)) };
};

const editable = (c: { status: string }) => {
    if (c.status !== 'draft') throw appError({ message: 'Only draft campaigns can be edited. Cancel the schedule first.', statusCode: 409 });
};

export const updateCampaign = async (id: string, input: CampaignInput) => {
    const c = await findCampaign(id);
    editable(c);
    c.set(clean(input));
    await c.save();
    return getCampaign(id);
};

export const duplicateCampaign = async (id: string, adminId: string) => {
    const c = await findCampaign(id);
    return Campaign.create({
        name: `${c.name} (copy)`.slice(0, 120),
        subject: c.subject,
        preheader: c.preheader,
        fromName: c.fromName,
        html: c.html,
        segment: c.segment,
        createdBy: adminId,
    });
};

export const deleteCampaign = async (id: string) => {
    const c = await findCampaign(id);
    if (c.status === 'sending' || c.status === 'sent') {
        throw appError({ message: 'A sent campaign is kept for its report and can\'t be deleted', statusCode: 409 });
    }
    await CampaignSend.deleteMany({ campaign: c._id });
    await c.deleteOne();
    return { deleted: true };
};

// ── Preview, test, schedule ─────────────────────────────────────────────

const ready = (c: { subject?: string; html?: string }) => {
    if (!c.subject?.trim()) throw appError({ message: 'Add a subject line first', statusCode: 400 });
    if (!c.html?.replace(/<[^>]*>/g, '').trim()) throw appError({ message: 'Write the email first', statusCode: 400 });
    if (!MARKETING.fromEmail()) throw appError({ message: 'No sender address: set MARKETING_FROM_EMAIL or AUTH_EMAIL', statusCode: 503 });
};

const sample = { name: 'Ada Obi', email: 'ada@example.com' };

export const previewCampaign = async (id: string, draft?: CampaignInput) => {
    const c = await findCampaign(id);
    const merged = { subject: draft?.subject ?? c.subject, preheader: draft?.preheader ?? c.preheader, html: draft?.html ?? c.html };
    const { subject, html } = renderEmail({ campaign: merged, to: sample, token: 'preview', track: false });
    return { subject, html };
};

const from = (c: { fromName?: string | null }) => `${(c.fromName || MARKETING.fromName()).replace(/[<>"]/g, '')} <${MARKETING.fromEmail()}>`;

/** Sends the campaign to a few addresses, marked [TEST], with no tracking. */
export const sendTest = async (id: string, emails: string[]) => {
    const c = await findCampaign(id);
    ready(c);
    const list = Array.from(new Set(emails.map((e) => e.trim().toLowerCase()))).slice(0, MARKETING.maxTestRecipients);
    for (const email of list) {
        const sub = await Subscriber.findOne({ email }).select('name token').lean();
        const msg = renderEmail({ campaign: c, to: { email, name: sub?.name ?? sample.name }, token: sub?.token ?? 'test', track: false });
        await transporter.sendMail({ from: from(c), to: email, replyTo: MARKETING.replyTo(), subject: `[TEST] ${msg.subject}`, html: msg.html, text: msg.text });
    }
    return { sent: list.length };
};

/** Schedules the campaign (no date means now). The job picks it up within a minute. */
export const scheduleCampaign = async (id: string, at?: string | null) => {
    const c = await findCampaign(id);
    editable(c);
    ready(c);
    if (!MARKETING.postalAddress()) {
        throw appError({ message: 'Set MARKETING_POSTAL_ADDRESS first: every marketing email must show your postal address', statusCode: 503 });
    }
    const when = at ? new Date(at) : new Date();
    if (Number.isNaN(when.getTime())) throw appError({ message: 'Invalid date', statusCode: 400 });
    if (at && when.getTime() < Date.now() - 60_000) throw appError({ message: 'Pick a time in the future', statusCode: 400 });
    if ((await audienceCount(c.segment as Segment)) === 0) throw appError({ message: 'No subscribers match this audience', statusCode: 400 });
    c.status = 'scheduled';
    c.scheduledAt = when;
    await c.save();
    return getCampaign(id);
};

/** Back to draft if it hasn't started; stops the rest if it's sending. */
export const cancelCampaign = async (id: string) => {
    const c = await findCampaign(id);
    if (c.status === 'scheduled') {
        c.status = 'draft';
        c.scheduledAt = undefined;
    } else if (c.status === 'sending') {
        await CampaignSend.updateMany({ campaign: c._id, status: 'queued' }, { status: 'cancelled' });
        c.status = 'cancelled';
        c.cancelledAt = new Date();
    } else {
        throw appError({ message: `A ${c.status} campaign can't be cancelled`, statusCode: 409 });
    }
    await c.save();
    return getCampaign(id);
};

// ── Report ──────────────────────────────────────────────────────────────

type SendFilter = 'queued' | 'sent' | 'failed' | 'opened' | 'clicked' | 'unsubscribed';
const sendQuery = (campaign: string, f?: SendFilter) => {
    const q: Record<string, unknown> = { campaign };
    if (f === 'opened') q.openedAt = { $exists: true };
    else if (f === 'clicked') q.clickedAt = { $exists: true };
    else if (f === 'unsubscribed') q.unsubscribedAt = { $exists: true };
    else if (f) q.status = f;
    return q;
};

export const campaignRecipients = async (id: string, { filter, page = 1, q }: { filter?: SendFilter; page?: number; q?: string }) => {
    const c = await findCampaign(id);
    const query = sendQuery(String(c._id), filter);
    if (q?.trim()) query.email = new RegExp(q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const size = 25;
    const [items, total] = await Promise.all([
        CampaignSend.find(query).sort({ sentAt: -1, createdAt: 1 }).skip((Math.max(page, 1) - 1) * size).limit(size).lean(),
        CampaignSend.countDocuments(query),
    ]);
    return { items, total, page, pages: Math.max(1, Math.ceil(total / size)) };
};

export const campaignCsv = async (id: string) => {
    const c = await findCampaign(id);
    const rows = await CampaignSend.find({ campaign: c._id }).sort({ sentAt: 1 }).lean();
    const iso = (d?: Date | null) => (d ? new Date(d).toISOString() : '');
    return {
        name: c.name,
        csv: toCsv(
            ['email', 'status', 'sent_at', 'opened_at', 'clicked_at', 'clicks', 'unsubscribed_at', 'error'],
            rows.map((r) => [r.email, r.status, iso(r.sentAt), iso(r.openedAt), iso(r.clickedAt), r.clicks ?? 0, iso(r.unsubscribedAt), r.error ?? '']),
        ),
    };
};

// ── Tracking ────────────────────────────────────────────────────────────

/** First open of a send counts once. */
export const recordOpen = async (sendId: string) => {
    if (!mongoose.isValidObjectId(sendId)) return;
    const s = await CampaignSend.findOneAndUpdate({ _id: sendId, openedAt: { $exists: false } }, { openedAt: new Date() });
    if (!s) return;
    await Promise.all([
        Campaign.updateOne({ _id: s.campaign }, { $inc: { 'stats.opened': 1 } }),
        Subscriber.updateOne({ _id: s.subscriber }, { $inc: { 'stats.opened': 1 }, lastOpenedAt: new Date() }),
    ]);
};

/** A click also proves an open (images are often blocked). Unique clicks per send. */
export const recordClick = async (sendId: string) => {
    if (!mongoose.isValidObjectId(sendId)) return;
    const now = new Date();
    const s = await CampaignSend.findByIdAndUpdate(sendId, { $inc: { clicks: 1 } });
    if (!s) return;
    if (!s.clickedAt) {
        await CampaignSend.updateOne({ _id: s._id }, { clickedAt: now });
        await Promise.all([
            Campaign.updateOne({ _id: s.campaign }, { $inc: { 'stats.clicked': 1 } }),
            Subscriber.updateOne({ _id: s.subscriber }, { $inc: { 'stats.clicked': 1 }, lastClickedAt: now }),
        ]);
    }
    if (!s.openedAt) await recordOpen(sendId);
};

// ── The sending job ─────────────────────────────────────────────────────

/** Fixes the recipient list of campaigns whose time has come. */
const startDueCampaigns = async () => {
    const due = await Campaign.find({ status: 'scheduled', scheduledAt: { $lte: new Date() } });
    for (const c of due) {
        // Claim it first, so two servers never both start it.
        const claimed = await Campaign.findOneAndUpdate({ _id: c._id, status: 'scheduled' }, { status: 'sending', startedAt: new Date() });
        if (!claimed) continue;
        const cursor = Subscriber.find(segmentQuery(c.segment as Segment)).select('_id email').lean().cursor();
        let batch: { campaign: unknown; subscriber: unknown; email: string }[] = [];
        let total = 0;
        const flush = async () => {
            if (!batch.length) return;
            await CampaignSend.insertMany(batch, { ordered: false }).catch((e) => {
                if (e?.code !== 11000 && !e?.writeErrors) throw e;
            });
            total += batch.length;
            batch = [];
        };
        for await (const s of cursor) {
            batch.push({ campaign: c._id, subscriber: s._id, email: s.email });
            if (batch.length >= 1000) await flush();
        }
        await flush();
        await Campaign.updateOne({ _id: c._id }, { 'stats.recipients': total });
        winston_logger.info(`marketing: campaign ${c._id} started with ${total} recipients`);
    }
};

/** Sends the next batch, within the batch size and the daily cap. */
const sendBatch = async () => {
    // A run that crashed mid-send leaves its claim behind: put those back in the queue.
    await CampaignSend.updateMany({ status: 'sending', updatedAt: { $lt: new Date(Date.now() - 10 * 60_000) } }, { status: 'queued' });
    const room = Math.min(MARKETING.batchSize(), MARKETING.dailyCap() - (await sentInLastDay()));
    if (room <= 0) return { sent: 0, failed: 0, capped: true };

    const sending = await Campaign.find({ status: 'sending' }).sort({ startedAt: 1 });
    let sent = 0;
    let failed = 0;
    for (const c of sending) {
        if (sent + failed >= room) break;
        // Skipped people don't use up the batch, so keep taking from the queue until it's full or empty.
        while (sent + failed < room) {
            const send = await CampaignSend.findOneAndUpdate(
                { campaign: c._id, status: 'queued' },
                { status: 'sending' },
                { sort: { _id: 1 } },
            );
            if (!send) break;
            const sub = await Subscriber.findById(send.subscriber).select('email name token status').lean();
            // Unsubscribed (or erased) since the list was fixed: skip them.
            if (!sub || sub.status !== 'subscribed') {
                await CampaignSend.updateOne({ _id: send._id }, { status: 'skipped' });
                continue;
            }
            const msg = renderEmail({ campaign: c, to: { email: sub.email, name: sub.name }, token: sub.token, sendId: String(send._id) });
            try {
                await transporter.sendMail({
                    from: from(c), to: sub.email, replyTo: MARKETING.replyTo(), subject: msg.subject, html: msg.html, text: msg.text, headers: msg.headers,
                });
                const now = new Date();
                await Promise.all([
                    CampaignSend.updateOne({ _id: send._id }, { status: 'sent', sentAt: now }),
                    Campaign.updateOne({ _id: c._id }, { $inc: { 'stats.sent': 1 } }),
                    Subscriber.updateOne({ _id: sub._id }, { $inc: { 'stats.sent': 1 }, lastEmailedAt: now }),
                ]);
                sent++;
            } catch (e: any) {
                await Promise.all([
                    CampaignSend.updateOne({ _id: send._id }, { status: 'failed', error: String(e?.message ?? e).slice(0, 500) }),
                    Campaign.updateOne({ _id: c._id }, { $inc: { 'stats.failed': 1 } }),
                ]);
                failed++;
            }
        }
        if (!(await CampaignSend.exists({ campaign: c._id, status: { $in: ['queued', 'sending'] } }))) {
            await Campaign.updateOne({ _id: c._id, status: 'sending' }, { status: 'sent', sentAt: new Date() });
            winston_logger.info(`marketing: campaign ${c._id} finished`);
        }
    }
    return { sent, failed, capped: false };
};

export const runMarketingJob = async () => {
    await startDueCampaigns();
    return sendBatch();
};
