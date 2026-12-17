import crypto from 'crypto';
import geoip from 'geoip-lite';
import mongoose from 'mongoose';
import { appError } from '@utils/appError';
import { winston_logger } from '@utils/logger';
import { NG_STATES, RESERVED_HANDLES, SAYIT } from 'config/sayit';
import { googleLoginService, verifyGoogleCredential } from 'games/playerAuth.service';
import { captureSubscriber } from 'marketing/subscriber.service';
import { checkMessage } from './filter';
import { SayItBan, SayItEvent, SayItInvite, SayItMessage, SayItPayment, SayItProfile, SayItPush, SayItThread } from './sayit.models';
import { notifyNewMessage } from './sayit.notify';
import { pushOwner, pushSender } from './sayit.push';

type Location = { country?: string; region?: string; city?: string };

// ---------- helpers ----------

export const ageThisYear = (birthYear: number, now = new Date()) => now.getUTCFullYear() - birthYear;

/** By this date they have certainly turned 18 (birth year alone can't be more exact). */
export const minorUntilFor = (birthYear: number) => new Date(Date.UTC(birthYear + SAYIT.adultAge + 1, 0, 1));

/** Estimated city and country for an IP address; nothing for private or unknown ones. */
export const locate = (ip?: string): Location | undefined => {
    if (!ip) return undefined;
    const geo = geoip.lookup(ip.replace(/^::ffff:/, ''));
    if (!geo) return undefined;
    return { country: geo.country || undefined, region: geo.region || undefined, city: geo.city || undefined };
};

/** State (Nigeria only) and country for the Plus area chip. Never the city. */
export const areaOf = (ip?: string): { state?: string; country?: string } | undefined => {
    const l = locate(ip);
    if (!l?.country) return undefined;
    return { country: l.country, state: l.country === 'NG' && l.region ? NG_STATES[l.region] : undefined };
};

const countryName = (code: string) => {
    try {
        return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code;
    } catch {
        return code;
    }
};

export const isAdult = (p: { birthYear: number }) => ageThisYear(p.birthYear) >= SAYIT.adultAge;
export const plusActive = (p: { plusUntil?: Date | null }, now = new Date()) => Boolean(p.plusUntil && p.plusUntil > now);

type Owner = { plusUntil?: Date | null; birthYear: number };
type ThreadLike = {
    _id: mongoose.Types.ObjectId;
    limited?: boolean | null;
    unlocked?: boolean | null;
    senderArea?: { state?: string | null; country?: string | null } | null;
};

/** "≈ Lagos, Nigeria": Plus owners (18+) only, and only for messages sent after the notice. */
/** "Lagos, Nigeria", or just the country. */
export const areaText = (a?: { state?: string | null; country?: string | null } | null) => {
    if (!a?.country) return null;
    const country = countryName(a.country);
    return a.state ? `${a.state}, ${country}` : country;
};

export const areaLabel = (t: ThreadLike, owner: Owner) => {
    const a = t.senderArea;
    if (!a?.country || !plusActive(owner) || !isAdult(owner)) return null;
    const country = countryName(a.country);
    return a.state ? `${a.state}, ${country}` : country;
};

/** How many messages each side has written, and whether either side is now out of messages. */
export const limitOf = async (t: ThreadLike, owner: Owner) => {
    const unlimited = !t.limited || Boolean(t.unlocked) || plusActive(owner);
    const counts = await SayItMessage.aggregate([{ $match: { thread: t._id } }, { $group: { _id: '$from', n: { $sum: 1 } } }]);
    const n = (from: string) => counts.find((c) => c._id === from)?.n ?? 0;
    const max = SAYIT.freeMessagesPerSide;
    return { unlimited, max, sender: n('sender'), owner: n('owner') };
};

const refuseOverLimit = async (t: ThreadLike, owner: Owner, side: 'sender' | 'owner') => {
    const l = await limitOf(t, owner);
    if (!l.unlimited && l[side] >= l.max) {
        throw appError({
            message:
                side === 'owner'
                    ? `Free chats allow ${l.max} replies each. Get Say It Plus for unlimited replies.`
                    : `Free chats allow ${l.max} messages each. Unlock this chat to keep talking.`,
            statusCode: 402,
            extras: { reason: 'reply-limit', side },
        });
    }
};

export const hashIp = (ip?: string) =>
    crypto.createHmac('sha256', SAYIT.ipSecret()).update((ip || 'unknown').replace(/^::ffff:/, '')).digest('hex');

const hashKey = (key: string) => crypto.createHash('sha256').update(key).digest('hex');

const ensureKind = (text: string) => {
    const r = checkMessage(text);
    if (!r.ok) throw appError({ message: r.message, statusCode: 422, extras: { reason: r.reason } });
    return text.trim().replace(/\n{3,}/g, '\n\n');
};

const HANDLE = /^[a-z0-9_]{3,20}$/;

const slug = (name: string) =>
    name
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, '')
        .slice(0, 14) || 'friend';

/** A free, unreserved handle based on their name: "ada", then "ada27", "ada4810"... */
const freeHandle = async (name: string) => {
    const base = slug(name).padEnd(3, '0');
    for (let i = 0; i < 20; i++) {
        const h = i === 0 ? base : `${base}${crypto.randomInt(10 ** Math.min(1 + Math.floor(i / 4), 5))}`;
        if (!RESERVED_HANDLES.has(h) && !(await SayItProfile.exists({ handle: h }))) return h;
    }
    return `${base.slice(0, 10)}${crypto.randomBytes(4).toString('hex')}`;
};

const isBanned = async (ipHash: string) => Boolean(await SayItBan.exists({ ipHash, until: { $gt: new Date() } }));

const firstName = (name: string) => name.trim().split(/\s+/)[0]?.slice(0, 40) || 'Friend';

export const profileView = (p: InstanceType<typeof SayItProfile>) => ({
    handle: p.handle,
    displayName: p.displayName,
    prompt: p.prompt,
    paused: p.paused,
    emailAlerts: p.emailAlerts,
    reminders: p.reminders !== false,
    link: `${SAYIT.clientUrl()}/${p.handle}`,
    plus: { active: plusActive(p), until: plusActive(p) ? p.plusUntil : null, canBuy: isAdult(p) },
});

// ---------- sign in ----------

/**
 * Google sign-in for Say It. A first sign-in needs their birth year: under 15s
 * are turned away before any account is made. Everyone who signs in joins the
 * marketing list (the sign-in screen says so); under-18s are kept off campaigns.
 */
export const sayItSignIn = async ({ credential, birthYear, ip, ref }: { credential: string; birthYear?: number; ip?: string; ref?: string }) => {
    const google = await verifyGoogleCredential(credential);
    let profile = await SayItProfile.findOne({ email: google.email });

    if (!profile) {
        if (!birthYear) {
            throw appError({ message: 'Tell us your birth year to create your link', statusCode: 428, extras: { reason: 'birth-year' } });
        }
        if (ageThisYear(birthYear) < SAYIT.minAge) {
            throw appError({ message: `Say It is for people aged ${SAYIT.minAge} and over.`, statusCode: 403, extras: { reason: 'too-young' } });
        }
    }

    const session = await googleLoginService(credential);
    if (!session.data) throw appError({ message: 'Google sign-in failed. Please try again.', statusCode: 401 });
    const account = session.data as unknown as { _id: mongoose.Types.ObjectId; name: string; email: string };

    let created = false;
    if (!profile) {
        try {
            profile = await SayItProfile.create({
                user: account._id,
                handle: await freeHandle(google.name),
                displayName: firstName(google.name),
                email: google.email,
                birthYear,
            });
            created = true;
        } catch (e: any) {
            // Two sign-ins at once: the other one made it.
            if (e?.code !== 11000) throw e;
            profile = await SayItProfile.findOne({ email: google.email });
            if (!profile) throw e;
        }
    }

    await captureSubscriber({
        email: google.email,
        name: account.name,
        user: String(account._id),
        source: 'say-it',
        sourceDetail: 'say-it',
        tags: ['say-it', ...(ageThisYear(profile.birthYear) < SAYIT.adultAge ? ['under-18'] : [])],
        verified: true,
        consent: { method: 'Say It sign-in with Google (notice)', text: SAYIT.noticeText, ip },
        location: locate(ip),
        minorUntil: ageThisYear(profile.birthYear) < SAYIT.adultAge ? minorUntilFor(profile.birthYear) : undefined,
        // Joining was a notice, not a ticked box: never undo an earlier unsubscribe.
        revive: false,
    }).catch((e) => winston_logger.error(`sayit: lead capture failed: ${e?.message}`));

    if (created && ref) await creditInvite(ref, profile).catch((e) => winston_logger.error(`sayit: invite failed: ${e?.message}`));

    return { ...session, profile: profileView(profile), created };
};

/**
 * A new link made from a friend's send page. When SAYIT.invitesForReward friends
 * have joined, the friend gets SAYIT.inviteRewardDays of Plus, once (18+ only).
 */
export const creditInvite = async (refHandle: string, invitee: InstanceType<typeof SayItProfile>) => {
    const referrer = await SayItProfile.findOne({ handle: refHandle.toLowerCase() });
    if (!referrer || referrer._id.equals(invitee._id)) return;
    try {
        await SayItInvite.create({ referrer: referrer._id, invitee: invitee._id });
    } catch (e: any) {
        if (e?.code === 11000) return; // Already counted.
        throw e;
    }
    if (referrer.inviteRewardAt || !isAdult(referrer)) return;
    const joined = await SayItInvite.countDocuments({ referrer: referrer._id });
    if (joined < SAYIT.invitesForReward) return;
    const now = new Date();
    const from = plusActive(referrer, now) ? referrer.plusUntil! : now;
    // Atomic: the reward is given once even if two invites land together.
    await SayItProfile.updateOne(
        { _id: referrer._id, inviteRewardAt: null },
        { inviteRewardAt: now, plusUntil: new Date(from.getTime() + SAYIT.inviteRewardDays * 86_400_000) },
    );
};

// ---------- the recipient's own settings ----------

const ownProfile = async (userId: string) => {
    const p = await SayItProfile.findOne({ user: userId });
    if (!p) throw appError({ message: 'Sign in with Google to get your Say It link', statusCode: 404 });
    return p;
};

export const getMe = async (userId: string) => {
    const p = await ownProfile(userId);
    const unread = await SayItThread.aggregate([
        { $match: { owner: p._id, status: 'open' } },
        { $group: { _id: null, n: { $sum: '$ownerUnread' } } },
    ]);
    const joined = await SayItInvite.countDocuments({ referrer: p._id });
    return {
        ...profileView(p),
        unread: unread[0]?.n ?? 0,
        // Plus: how many times their link was opened. Others only learn it exists.
        visits: plusActive(p) ? await linkVisits(p._id) : null,
        invites: { joined, needed: SAYIT.invitesForReward, rewardDays: SAYIT.inviteRewardDays, rewarded: Boolean(p.inviteRewardAt) },
    };
};

/** Times their send page was opened in the last 7 and 30 days. */
export const linkVisits = async (profile: mongoose.Types.ObjectId, now = new Date()) => {
    const since = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const [week, month] = await Promise.all([
        SayItEvent.countDocuments({ profile, type: 'view', at: { $gte: since(7) } }),
        SayItEvent.countDocuments({ profile, type: 'view', at: { $gte: since(30) } }),
    ]);
    return { week, month };
};

/** They shared their link from the inbox: counts for the growth funnel and pauses share reminders. */
export const markShared = async (userId: string, via: 'whatsapp' | 'copy' | 'card') => {
    const p = await ownProfile(userId);
    const now = new Date();
    await Promise.all([SayItProfile.updateOne({ _id: p._id }, { lastSharedAt: now }), SayItEvent.create({ type: 'share', profile: p._id, via, at: now })]);
    return { ok: true };
};

/**
 * Deletes their Say It account: link, settings, conversations, messages,
 * notifications and visit counts. Kept: payment records (amount and date only,
 * for accounting) and conversations they reported that the safety team hasn't
 * reviewed yet. Their CareConnect sign-in and health-tips emails are separate.
 */
export const deleteAccount = async (userId: string) => {
    const p = await ownProfile(userId);
    const threads = await SayItThread.find({ owner: p._id, $nor: [{ status: 'reported', reviewedAt: null }] }).select('_id').lean();
    const ids = threads.map((t) => t._id);
    await SayItMessage.deleteMany({ thread: { $in: ids } });
    await SayItPush.deleteMany({ $or: [{ profile: p._id }, { thread: { $in: ids } }] });
    await SayItThread.deleteMany({ _id: { $in: ids } });
    await SayItInvite.deleteMany({ $or: [{ referrer: p._id }, { invitee: p._id }] });
    await SayItEvent.deleteMany({ profile: p._id });
    await SayItPayment.updateMany({ profile: p._id }, { $unset: { profile: '', email: '', area: '' } });
    await SayItPayment.updateMany({ thread: { $in: ids } }, { $unset: { thread: '' } });
    await SayItProfile.deleteOne({ _id: p._id });
    return { deleted: true };
};

/** Notes when a side has used its last free message (for the admin growth funnel). */
const noteOut = async (t: ThreadLike, owner: Owner, side: 'sender' | 'owner') => {
    const l = await limitOf(t, owner);
    if (l.unlimited || l[side] < l.max) return;
    const field = side === 'sender' ? 'senderOutAt' : 'ownerOutAt';
    await SayItThread.updateOne({ _id: t._id, [field]: null }, { [field]: new Date() });
};

export const updateMe = async (
    userId: string,
    patch: { handle?: string; prompt?: string; paused?: boolean; emailAlerts?: boolean; reminders?: boolean; displayName?: string },
) => {
    const p = await ownProfile(userId);
    if (patch.handle !== undefined) {
        const h = patch.handle.trim().toLowerCase();
        if (!HANDLE.test(h)) throw appError({ message: 'Use 3–20 letters, numbers or underscores', statusCode: 400 });
        if (RESERVED_HANDLES.has(h)) throw appError({ message: 'That link is taken', statusCode: 409 });
        if (h !== p.handle && (await SayItProfile.exists({ handle: h }))) throw appError({ message: 'That link is taken', statusCode: 409 });
        p.handle = h;
    }
    if (patch.prompt !== undefined) p.prompt = ensureKind(patch.prompt).slice(0, 80);
    if (patch.displayName !== undefined) p.displayName = ensureKind(patch.displayName).slice(0, 40);
    if (patch.paused !== undefined) p.paused = patch.paused;
    if (patch.emailAlerts !== undefined) p.emailAlerts = patch.emailAlerts;
    if (patch.reminders !== undefined) p.reminders = patch.reminders;
    await p.save();
    return profileView(p);
};

// ---------- senders (anonymous) ----------

export const publicProfile = async (handle: string) => {
    const p = await SayItProfile.findOne({ handle: handle.toLowerCase() });
    if (!p) throw appError({ message: "This Say It link doesn't exist", statusCode: 404 });
    SayItEvent.create({ type: 'view', profile: p._id }).catch((e) => winston_logger.error(`sayit: visit not counted: ${e?.message}`));
    return {
        handle: p.handle,
        displayName: p.displayName,
        prompt: p.prompt,
        paused: p.paused,
        prompts: SAYIT.prompts,
        areaNotice: SAYIT.areaNoticeText,
    };
};

const refuseBlocked = async (owner: InstanceType<typeof SayItProfile>, ipHash: string) => {
    if ((await isBanned(ipHash)) || owner.blockedIpHashes.includes(ipHash)) {
        throw appError({ message: "You can't send messages to this person.", statusCode: 403 });
    }
};

/** A new anonymous message. Returns the secret key that lets the sender follow the conversation. */
export const sendMessage = async ({ handle, text, prompt, ip }: { handle: string; text: string; prompt?: string; ip?: string }) => {
    const clean = ensureKind(text);
    const owner = await SayItProfile.findOne({ handle: handle.toLowerCase() });
    if (!owner) throw appError({ message: "This Say It link doesn't exist", statusCode: 404 });
    if (owner.paused) throw appError({ message: `${owner.displayName} isn't receiving messages right now.`, statusCode: 409 });
    const ipHash = hashIp(ip);
    await refuseBlocked(owner, ipHash);

    const key = crypto.randomBytes(24).toString('base64url');
    const thread = await SayItThread.create({
        owner: owner._id,
        keyHash: hashKey(key),
        prompt: prompt?.slice(0, 80),
        senderIp: ip?.replace(/^::ffff:/, '').slice(0, 64),
        senderIpHash: ipHash,
        senderLocation: locate(ip),
        // The send page shows SAYIT.areaNoticeText next to the Send button.
        senderArea: areaOf(ip),
        limited: true,
        lastText: clean.slice(0, 120),
        lastFrom: 'sender',
        ownerUnread: 1,
    });
    await SayItMessage.create({ thread: thread._id, from: 'sender', text: clean });
    await notifyNewMessage(owner).catch((e) => winston_logger.error(`sayit: alert failed: ${e?.message}`));
    await pushOwner(owner._id, thread._id);
    return { key, to: owner.displayName };
};

const messagesOf = async (threadId: mongoose.Types.ObjectId) =>
    (await SayItMessage.find({ thread: threadId }).sort({ createdAt: 1 }).limit(500).lean()).map((m) => ({
        id: String(m._id),
        from: m.from,
        text: m.text,
        at: m.createdAt,
    }));

const threadByKey = async (key: string) => {
    const t = await SayItThread.findOne({ keyHash: hashKey(key) });
    if (!t) throw appError({ message: 'Conversation not found', statusCode: 404 });
    return t;
};

/** The sender's side of a conversation. */
export const senderThread = async (key: string) => {
    const t = await threadByKey(key);
    const owner = await SayItProfile.findById(t.owner).select('displayName handle plusUntil birthYear');
    const open = t.status === 'open' && !t.blocked;
    if (t.senderUnread) await SayItThread.updateOne({ _id: t._id }, { senderUnread: 0 });
    return {
        // Lets the sender's device open this chat from a notification.
        id: String(t._id),
        to: owner?.displayName ?? 'Someone',
        handle: owner?.handle,
        prompt: t.prompt,
        open,
        messages: open ? await messagesOf(t._id) : [],
        limit: owner && open ? await limitOf(t, owner) : null,
        unlockPrice: SAYIT.products.unlock.amount,
    };
};

export const senderReply = async ({ key, text, ip }: { key: string; text: string; ip?: string }) => {
    const clean = ensureKind(text);
    const t = await threadByKey(key);
    if (t.status !== 'open' || t.blocked) throw appError({ message: 'This conversation has been closed.', statusCode: 410 });
    if (await isBanned(hashIp(ip))) throw appError({ message: "You can't send messages to this person.", statusCode: 403 });
    const owner = await SayItProfile.findById(t.owner);
    if (!owner) throw appError({ message: 'Conversation not found', statusCode: 404 });
    await refuseOverLimit(t, owner, 'sender');

    const m = await SayItMessage.create({ thread: t._id, from: 'sender', text: clean });
    await SayItThread.updateOne(
        { _id: t._id },
        { $inc: { ownerUnread: 1 }, lastMessageAt: new Date(), lastText: clean.slice(0, 120), lastFrom: 'sender' },
    );
    await noteOut(t, owner, 'sender');
    await notifyNewMessage(owner).catch((e) => winston_logger.error(`sayit: alert failed: ${e?.message}`));
    await pushOwner(owner._id, t._id);
    return { id: String(m._id), from: 'sender' as const, text: clean, at: m.createdAt };
};

// ---------- the recipient's inbox ----------

export const inbox = async (userId: string, page = 1) => {
    const p = await ownProfile(userId);
    const limit = 30;
    const q = { owner: p._id, status: 'open' };
    const [rows, total] = await Promise.all([
        SayItThread.find(q).sort({ pinned: -1, lastMessageAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        SayItThread.countDocuments(q),
    ]);
    return {
        threads: rows.map((t) => ({
            id: String(t._id),
            prompt: t.prompt,
            lastText: t.lastText,
            lastFrom: t.lastFrom,
            lastMessageAt: t.lastMessageAt,
            unread: t.ownerUnread,
            pinned: Boolean(t.pinned),
            area: areaLabel(t, p),
        })),
        total,
        page,
        pages: Math.max(1, Math.ceil(total / limit)),
    };
};

const ownThread = async (userId: string, id: string) => {
    const p = await ownProfile(userId);
    if (!mongoose.isValidObjectId(id)) throw appError({ message: 'Conversation not found', statusCode: 404 });
    const t = await SayItThread.findOne({ _id: id, owner: p._id, status: 'open' });
    if (!t) throw appError({ message: 'Conversation not found', statusCode: 404 });
    return { p, t };
};

export const ownerThread = async (userId: string, id: string) => {
    const { p, t } = await ownThread(userId, id);
    if (t.ownerUnread) await SayItThread.updateOne({ _id: t._id }, { ownerUnread: 0 });
    return {
        id: String(t._id),
        prompt: t.prompt,
        blocked: t.blocked,
        pinned: Boolean(t.pinned),
        area: areaLabel(t, p),
        limit: await limitOf(t, p),
        messages: await messagesOf(t._id),
    };
};

export const ownerReply = async (userId: string, id: string, text: string) => {
    const clean = ensureKind(text);
    const { p, t } = await ownThread(userId, id);
    if (t.blocked) throw appError({ message: 'You blocked this person.', statusCode: 410 });
    await refuseOverLimit(t, p, 'owner');
    const m = await SayItMessage.create({ thread: t._id, from: 'owner', text: clean });
    await SayItThread.updateOne(
        { _id: t._id },
        { $inc: { senderUnread: 1 }, lastMessageAt: new Date(), lastText: clean.slice(0, 120), lastFrom: 'owner' },
    );
    await noteOut(t, p, 'owner');
    await pushSender(t._id);
    return { id: String(m._id), from: 'owner' as const, text: clean, at: m.createdAt };
};

/** Plus: keep a favourite conversation at the top of the inbox. */
export const pinThread = async (userId: string, id: string, pinned: boolean) => {
    const { p, t } = await ownThread(userId, id);
    if (pinned && !plusActive(p)) throw appError({ message: 'Pinning is part of Say It Plus.', statusCode: 402, extras: { reason: 'plus' } });
    t.pinned = pinned || undefined;
    await t.save();
    return { pinned: Boolean(t.pinned) };
};

export const deleteThread = async (userId: string, id: string) => {
    const { t } = await ownThread(userId, id);
    t.status = 'deleted';
    await t.save();
};

/** Stops this sender writing to them again, from any conversation. */
export const blockThread = async (userId: string, id: string) => {
    const { p, t } = await ownThread(userId, id);
    t.blocked = true;
    t.status = 'deleted';
    await t.save();
    if (t.senderIpHash) await SayItProfile.updateOne({ _id: p._id }, { $addToSet: { blockedIpHashes: t.senderIpHash } });
};

/** Sends the conversation to CareConnect admins, and blocks the sender. */
export const reportThread = async (userId: string, id: string, reason?: string) => {
    const { p, t } = await ownThread(userId, id);
    t.status = 'reported';
    t.blocked = true;
    t.reportReason = reason?.slice(0, 300);
    t.reportedAt = new Date();
    await t.save();
    if (t.senderIpHash) await SayItProfile.updateOne({ _id: p._id }, { $addToSet: { blockedIpHashes: t.senderIpHash } });
};

// ---------- admins ----------

export const listReports = async ({ page = 1, reviewed = false }: { page?: number; reviewed?: boolean }) => {
    const limit = 20;
    const q = { status: 'reported', reviewedAt: reviewed ? { $ne: null } : null };
    const [rows, total] = await Promise.all([
        SayItThread.find(q).sort({ reportedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        SayItThread.countDocuments(q),
    ]);
    const owners = await SayItProfile.find({ _id: { $in: rows.map((r) => r.owner) } }).select('handle displayName email').lean();
    const byId = new Map(owners.map((o) => [String(o._id), o]));
    const reports = await Promise.all(
        rows.map(async (t) => {
            const o = byId.get(String(t.owner));
            return {
                id: String(t._id),
                owner: o ? { handle: o.handle, name: o.displayName, email: o.email } : null,
                reason: t.reportReason,
                reportedAt: t.reportedAt,
                reviewedAt: t.reviewedAt,
                reviewAction: t.reviewAction,
                sender: { ip: t.senderIp ?? null, location: t.senderLocation ?? null },
                messages: await messagesOf(t._id),
            };
        }),
    );
    return { reports, total, page, pages: Math.max(1, Math.ceil(total / limit)) };
};

/** dismiss: nothing wrong. remove: delete the messages. ban: also stop this sender everywhere for a while. */
export const actOnReport = async (id: string, action: 'dismiss' | 'remove' | 'ban') => {
    if (!mongoose.isValidObjectId(id)) throw appError({ message: 'Report not found', statusCode: 404 });
    const t = await SayItThread.findOne({ _id: id, status: 'reported' });
    if (!t) throw appError({ message: 'Report not found', statusCode: 404 });
    if (action === 'remove' || action === 'ban') await SayItMessage.deleteMany({ thread: t._id });
    if (action === 'ban' && t.senderIpHash) {
        await SayItBan.create({
            ipHash: t.senderIpHash,
            until: new Date(Date.now() + SAYIT.banDays * 86_400_000),
            reason: t.reportReason,
        });
    }
    t.reviewedAt = new Date();
    t.reviewAction = action;
    await t.save();
};

/** Forgets anonymous senders' IP addresses and locations once they're old. */
export const clearOldSenderData = async (now = new Date()) => {
    const cutoff = new Date(now.getTime() - SAYIT.senderDataDays * 86_400_000);
    const r = await SayItThread.updateMany(
        { createdAt: { $lt: cutoff }, $or: [{ senderIp: { $ne: null } }, { 'senderLocation.country': { $ne: null } }] },
        { $unset: { senderIp: '', senderLocation: '' } },
    );
    await SayItBan.deleteMany({ until: { $lt: now } });
    return r.modifiedCount;
};
