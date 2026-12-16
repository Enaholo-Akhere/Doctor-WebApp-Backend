import mongoose from 'mongoose';
import Subscriber from './subscriber.model';
import CampaignSend from './campaignSend.model';
import Campaign from './campaign.model';
import { appError } from '@utils/appError';
import { toCsv } from '@utils/csv';
import { MARKETING, type SubscriberSource, type SubscriberStatus } from 'config/marketing';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cleanTag = (t: string) => t.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 40);
export const cleanTags = (tags: string[] = []) => Array.from(new Set(tags.map(cleanTag).filter(Boolean)));

/** The words shown next to the game's opt-in checkbox, kept as proof of consent. */
export const GAME_CONSENT_TEXT = 'Email me health tips, new challenges and CareConnect news. Unsubscribe anytime.';

type Capture = {
    email: string;
    name?: string;
    user?: string;
    source: SubscriberSource;
    sourceDetail?: string;
    tags?: string[];
    /** True when the email address is already proven (Google, or a verified account). */
    verified: boolean;
    consent: { method: string; text?: string; ip?: string };
    location?: { country?: string; region?: string; city?: string };
    minorUntil?: Date;
    /**
     * Whether this capture may re-subscribe someone who unsubscribed. True for a
     * fresh, explicit opt-in (ticking a box); false when joining was only a
     * notice at sign-in, so an earlier unsubscribe always stands.
     */
    revive?: boolean;
};

/**
 * Records someone who opted in. Unverified addresses wait as "pending" until
 * their email is verified. Opting in again after unsubscribing counts as fresh
 * consent; bounced and complained addresses are never revived automatically.
 */
export const captureSubscriber = async (c: Capture) => {
    const email = c.email.trim().toLowerCase();
    const now = new Date();
    const existing = await Subscriber.findOne({ email });
    const consent = { at: now, method: c.consent.method, text: c.consent.text, ip: c.consent.ip };
    const revive = c.revive ?? true;

    if (!existing) {
        return Subscriber.create({
            email,
            name: c.name ?? '',
            user: c.user,
            source: c.source,
            sourceDetail: c.sourceDetail,
            tags: cleanTags(c.tags),
            status: c.verified ? 'subscribed' : 'pending',
            subscribedAt: c.verified ? now : undefined,
            consent,
            location: c.location,
            minorUntil: c.minorUntil,
        });
    }

    existing.tags = cleanTags([...(existing.tags ?? []), ...(c.tags ?? [])]);
    if (!existing.name && c.name) existing.name = c.name;
    if (!existing.user && c.user) existing.user = c.user as never;
    if (c.location && !existing.location?.country) existing.location = c.location as never;
    // A later, younger birth year only ever extends the protection.
    if (c.minorUntil && (!existing.minorUntil || existing.minorUntil < c.minorUntil)) existing.minorUntil = c.minorUntil;
    if ((existing.status === 'unsubscribed' && revive) || existing.status === 'pending') {
        existing.status = c.verified ? 'subscribed' : 'pending';
        existing.consent = consent as never;
        if (c.verified) existing.subscribedAt = now;
        existing.unsubscribedAt = undefined;
        existing.unsubscribeReason = undefined;
    }
    return existing.save();
};

/** Called once an email address is verified: its pending opt-in becomes a subscription. */
export const confirmPendingSubscriber = async (email: string) =>
    Subscriber.updateOne({ email: email.toLowerCase(), status: 'pending' }, { status: 'subscribed', subscribedAt: new Date() });

// ── Admin: list, export, edit ───────────────────────────────────────────

export type SubscriberFilter = { status?: SubscriberStatus; source?: SubscriberSource; tag?: string; q?: string };

const toQuery = ({ status, source, tag, q }: SubscriberFilter) => {
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;
    if (source) filter.source = source;
    if (tag) filter.tags = cleanTag(tag);
    if (q?.trim()) {
        const re = new RegExp(escapeRegex(q.trim()), 'i');
        filter.$or = [{ email: re }, { name: re }];
    }
    return filter;
};

export const listSubscribers = async (f: SubscriberFilter & { page?: number; limit?: number }) => {
    const limit = Math.min(Math.max(f.limit ?? 25, 1), 100);
    const page = Math.max(f.page ?? 1, 1);
    const filter = toQuery(f);
    const [items, total, counts] = await Promise.all([
        Subscriber.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).select('-token').lean(),
        Subscriber.countDocuments(filter),
        Subscriber.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    return {
        items,
        total,
        page,
        pages: Math.max(1, Math.ceil(total / limit)),
        counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) as Partial<Record<SubscriberStatus, number>>,
    };
};

const day = (d?: Date | null) => (d ? new Date(d).toISOString() : '');

/** Every subscriber matching the filter, as a spreadsheet, with proof of consent. */
export const subscribersCsv = async (f: SubscriberFilter) => {
    const rows = await Subscriber.find(toQuery(f)).sort({ createdAt: -1 }).select('-token').lean();
    return toCsv(
        ['email', 'name', 'status', 'source', 'source_detail', 'tags', 'joined_at', 'subscribed_at', 'unsubscribed_at', 'unsubscribe_reason',
            'consent_at', 'consent_method', 'consent_text', 'consent_ip', 'country', 'region', 'city', 'under_18_until', 'emails_sent', 'opens', 'clicks', 'last_emailed_at', 'last_opened_at', 'last_clicked_at'],
        rows.map((s) => [
            s.email, s.name, s.status, s.source, s.sourceDetail ?? '', (s.tags ?? []).join(' '), day(s.createdAt), day(s.subscribedAt),
            day(s.unsubscribedAt), s.unsubscribeReason ?? '', day(s.consent?.at), s.consent?.method ?? '', s.consent?.text ?? '',
            s.consent?.ip ?? '', s.location?.country ?? '', s.location?.region ?? '', s.location?.city ?? '',
            s.minorUntil && s.minorUntil > new Date() ? day(s.minorUntil) : '',
            s.stats?.sent ?? 0, s.stats?.opened ?? 0, s.stats?.clicked ?? 0, day(s.lastEmailedAt), day(s.lastOpenedAt), day(s.lastClickedAt),
        ]),
    );
};

/** Adds one person by hand. The admin confirms they agreed to receive email. */
export const addSubscriber = async (input: { email: string; name?: string; tags?: string[] }, adminId: string) => {
    const email = input.email.trim().toLowerCase();
    if (await Subscriber.exists({ email })) throw appError({ message: 'This email is already on your list', statusCode: 409 });
    return Subscriber.create({
        email,
        name: input.name ?? '',
        source: 'manual',
        tags: cleanTags(input.tags),
        status: 'subscribed',
        subscribedAt: new Date(),
        consent: { at: new Date(), method: `added by admin ${adminId}`, text: 'Admin confirmed this person agreed to receive marketing email.' },
    });
};

/**
 * Imports a list. Everyone imported must have agreed to receive email; the admin
 * confirms that. Existing subscribers only gain the new tags: an import never
 * resubscribes someone who unsubscribed.
 */
export const importSubscribers = async (
    rows: { email: string; name?: string; tags?: string[] }[],
    { tags = [], fileName, adminId }: { tags?: string[]; fileName?: string; adminId: string },
) => {
    if (rows.length > MARKETING.maxImportRows) {
        throw appError({ message: `Import at most ${MARKETING.maxImportRows.toLocaleString()} rows at a time`, statusCode: 400 });
    }
    const extra = cleanTags(tags);
    const seen = new Set<string>();
    const valid: typeof rows = [];
    let invalid = 0;
    for (const r of rows) {
        const email = String(r.email ?? '').trim().toLowerCase();
        if (!EMAIL_RE.test(email) || email.length > 254) {
            invalid++;
            continue;
        }
        if (seen.has(email)) continue;
        seen.add(email);
        valid.push({ email, name: String(r.name ?? '').trim().slice(0, 80), tags: cleanTags([...(r.tags ?? []), ...extra]) });
    }

    const existing = new Set((await Subscriber.find({ email: { $in: Array.from(seen) } }).select('email').lean()).map((s) => s.email));
    const now = new Date();
    const consent = { at: now, method: `import by admin ${adminId}`, text: `Imported${fileName ? ` from ${fileName}` : ''}; admin confirmed consent.` };

    const ops = valid.map((r) =>
        existing.has(r.email)
            ? { updateOne: { filter: { email: r.email }, update: { $addToSet: { tags: { $each: r.tags } } } } }
            : {
                  insertOne: {
                      document: {
                          email: r.email, name: r.name, source: 'import', sourceDetail: fileName?.slice(0, 120), tags: r.tags,
                          status: 'subscribed', subscribedAt: now, consent,
                      },
                  },
              },
    );
    if (ops.length) await Subscriber.bulkWrite(ops as never, { ordered: false });
    return { added: valid.length - existing.size, updated: existing.size, invalid, duplicatesInFile: rows.length - invalid - valid.length };
};

export const updateSubscriber = async (id: string, patch: { name?: string; tags?: string[]; status?: 'subscribed' | 'unsubscribed' }) => {
    const s = await Subscriber.findById(id);
    if (!s) throw appError({ message: 'Subscriber not found', statusCode: 404 });
    if (patch.name !== undefined) s.name = patch.name;
    if (patch.tags) s.tags = cleanTags(patch.tags);
    if (patch.status && patch.status !== s.status) {
        if (patch.status === 'subscribed' && s.status !== 'unsubscribed') {
            // Only someone who unsubscribed can be put back (e.g. they asked by email).
            throw appError({ message: `A ${s.status} subscriber can't be resubscribed`, statusCode: 400 });
        }
        s.status = patch.status;
        if (patch.status === 'unsubscribed') {
            s.unsubscribedAt = new Date();
            s.unsubscribeReason = 'Unsubscribed by an admin';
        } else {
            s.subscribedAt = new Date();
            s.unsubscribedAt = undefined;
            s.unsubscribeReason = undefined;
        }
    }
    await s.save();
    return s;
};

/** Erases someone completely (a data-deletion request). Their past sends keep no email address. */
export const deleteSubscribers = async (ids: string[]) => {
    const oids = ids.filter((i) => mongoose.isValidObjectId(i));
    await CampaignSend.updateMany({ subscriber: { $in: oids } }, { email: 'deleted' });
    const { deletedCount } = await Subscriber.deleteMany({ _id: { $in: oids } });
    return { deleted: deletedCount };
};

export const bulkSubscribers = async (ids: string[], action: 'addTag' | 'removeTag' | 'unsubscribe' | 'delete', tag?: string) => {
    const oids = ids.filter((i) => mongoose.isValidObjectId(i));
    if (action === 'delete') return deleteSubscribers(oids);
    if (action === 'unsubscribe') {
        const r = await Subscriber.updateMany(
            { _id: { $in: oids }, status: { $in: ['subscribed', 'pending'] } },
            { status: 'unsubscribed', unsubscribedAt: new Date(), unsubscribeReason: 'Unsubscribed by an admin' },
        );
        return { updated: r.modifiedCount };
    }
    const t = cleanTag(tag ?? '');
    if (!t) throw appError({ message: 'Give a tag', statusCode: 400 });
    const r = await Subscriber.updateMany({ _id: { $in: oids } }, action === 'addTag' ? { $addToSet: { tags: t } } : { $pull: { tags: t } });
    return { updated: r.modifiedCount };
};

export const listTags = async () => {
    const rows = await Subscriber.aggregate<{ _id: string; n: number }>([
        { $unwind: '$tags' },
        { $group: { _id: '$tags', n: { $sum: 1 } } },
        { $sort: { n: -1, _id: 1 } },
        { $limit: 200 },
    ]);
    return rows.map((r) => ({ tag: r._id, count: r.n }));
};

// ── Public: unsubscribe ─────────────────────────────────────────────────

const maskEmail = (email: string) => {
    const [user, domain] = email.split('@');
    return `${user.slice(0, 2)}${'•'.repeat(Math.max(1, Math.min(6, user.length - 2)))}@${domain}`;
};

export const subscriberByToken = async (token: string) => {
    const s = token && token.length >= 32 ? await Subscriber.findOne({ token }) : null;
    if (!s) throw appError({ message: 'This unsubscribe link is not valid', statusCode: 404 });
    return s;
};

export const unsubscribeStatus = async (token: string) => {
    const s = await subscriberByToken(token);
    return { email: maskEmail(s.email), status: s.status };
};

/** Unsubscribes (one click from the email, or the page). `sendId` credits the campaign. */
export const unsubscribeByToken = async (token: string, { reason, sendId }: { reason?: string; sendId?: string } = {}) => {
    const s = await subscriberByToken(token);
    if (s.status === 'subscribed' || s.status === 'pending') {
        s.status = 'unsubscribed';
        s.unsubscribedAt = new Date();
        s.unsubscribeReason = reason?.slice(0, 500) || undefined;
        await s.save();
        if (sendId && mongoose.isValidObjectId(sendId)) {
            const send = await CampaignSend.findOneAndUpdate(
                { _id: sendId, subscriber: s._id, unsubscribedAt: { $exists: false } },
                { unsubscribedAt: new Date() },
            );
            if (send) await Campaign.updateOne({ _id: send.campaign }, { $inc: { 'stats.unsubscribed': 1 } });
        }
    } else if (reason && !s.unsubscribeReason) {
        s.unsubscribeReason = reason.slice(0, 500);
        await s.save();
    }
    return { email: maskEmail(s.email), status: s.status };
};

/** Changed their mind on the unsubscribe page: fresh consent, recorded as such. */
export const resubscribeByToken = async (token: string, ip?: string) => {
    const s = await subscriberByToken(token);
    if (s.status !== 'unsubscribed') return { email: maskEmail(s.email), status: s.status };
    s.status = 'subscribed';
    s.subscribedAt = new Date();
    s.unsubscribedAt = undefined;
    s.unsubscribeReason = undefined;
    s.consent = { at: new Date(), method: 'resubscribed from unsubscribe page', text: 'Clicked "Resubscribe".', ip } as never;
    await s.save();
    return { email: maskEmail(s.email), status: s.status };
};

// ── Admin: overview numbers ─────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Headline numbers, sign-ups per day (last 30 vs the 30 before), and campaign performance. */
export const marketingStats = async () => {
    const today = startOfUtcDay(new Date());
    const from = new Date(today.getTime() - 59 * DAY_MS);
    const since30 = new Date(today.getTime() - 29 * DAY_MS);

    const [byStatus, bySource, daily, unsub30, campaigns, sent24h] = await Promise.all([
        Subscriber.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
        Subscriber.aggregate<{ _id: string; n: number }>([{ $match: { status: 'subscribed' } }, { $group: { _id: '$source', n: { $sum: 1 } } }]),
        Subscriber.aggregate<{ _id: string; n: number }>([
            { $match: { createdAt: { $gte: from } } },
            { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, n: { $sum: 1 } } },
        ]),
        Subscriber.countDocuments({ unsubscribedAt: { $gte: since30 } }),
        Campaign.aggregate<{ sent: number; opened: number; clicked: number; unsubscribed: number; count: number }>([
            { $match: { status: { $in: ['sent', 'sending'] } } },
            {
                $group: {
                    _id: null, count: { $sum: 1 }, sent: { $sum: '$stats.sent' }, opened: { $sum: '$stats.opened' },
                    clicked: { $sum: '$stats.clicked' }, unsubscribed: { $sum: '$stats.unsubscribed' },
                },
            },
        ]),
        CampaignSend.countDocuments({ status: 'sent', sentAt: { $gte: new Date(Date.now() - DAY_MS) } }),
    ]);

    const perDay = new Map(daily.map((d) => [d._id, d.n]));
    const key = (d: Date) => d.toISOString().slice(0, 10);
    const growth = Array.from({ length: 30 }, (_, i) => {
        const cur = new Date(since30.getTime() + i * DAY_MS);
        const prev = new Date(cur.getTime() - 30 * DAY_MS);
        return { date: key(cur), current: perDay.get(key(cur)) ?? 0, previous: perDay.get(key(prev)) ?? 0 };
    });
    const status = Object.fromEntries(byStatus.map((s) => [s._id, s.n])) as Partial<Record<SubscriberStatus, number>>;
    const c = campaigns[0] ?? { sent: 0, opened: 0, clicked: 0, unsubscribed: 0, count: 0 };
    const rate = (n: number) => (c.sent ? n / c.sent : null);

    return {
        subscribers: {
            total: Object.values(status).reduce((a, b) => a + (b ?? 0), 0),
            subscribed: status.subscribed ?? 0,
            pending: status.pending ?? 0,
            unsubscribed: status.unsubscribed ?? 0,
            bounced: (status.bounced ?? 0) + (status.complained ?? 0),
            new30: growth.reduce((a, g) => a + g.current, 0),
            newPrev30: growth.reduce((a, g) => a + g.previous, 0),
            unsubscribed30: unsub30,
        },
        bySource: Object.fromEntries(bySource.map((s) => [s._id, s.n])),
        growth,
        campaigns: { count: c.count, sent: c.sent, openRate: rate(c.opened), clickRate: rate(c.clicked), unsubscribeRate: rate(c.unsubscribed) },
        sending: { sentLast24h: sent24h, dailyCap: MARKETING.dailyCap(), postalAddressSet: Boolean(MARKETING.postalAddress()) },
    };
};
