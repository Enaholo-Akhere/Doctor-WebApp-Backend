import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
    process.env.DEV_CLIENT_URL = 'http://localhost:5173';
    process.env.AUTH_EMAIL = 'hello@careconnect.test';
    process.env.MARKETING_POSTAL_ADDRESS = '1 Health Way, Lagos';
    process.env.MARKETING_BATCH_SIZE = '3';
    process.env.MARKETING_DAILY_CAP = '5';
});

const sendMail = vi.hoisted(() => vi.fn(async () => ({ messageId: '<id>' })));
vi.mock('@utils/message/nodemailer', () => ({ transporter: { sendMail } }));

import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Subscriber from 'marketing/subscriber.model';
import Campaign from 'marketing/campaign.model';
import CampaignSend from 'marketing/campaignSend.model';
import {
    bulkSubscribers, captureSubscriber, confirmPendingSubscriber, deleteSubscribers, importSubscribers, listSubscribers,
    marketingStats, resubscribeByToken, subscribersCsv, unsubscribeByToken,
} from 'marketing/subscriber.service';
import {
    audienceCount, campaignCsv, cancelCampaign, createCampaign, recordClick, recordOpen, runMarketingJob, scheduleCampaign,
} from 'marketing/campaign.service';
import { mergeTags, renderEmail, sanitizeCampaignHtml, signLink, verifyLink } from 'marketing/render';

let mongo: MongoMemoryServer;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
    await mongoose.connect(mongo.getUri());
}, 120_000);
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});
afterEach(async () => {
    sendMail.mockClear();
    await Promise.all([Subscriber.deleteMany({}), Campaign.deleteMany({}), CampaignSend.deleteMany({})]);
});

const admin = String(new mongoose.Types.ObjectId());
const game = (email: string, verified: boolean, name = 'Ada Obi') =>
    captureSubscriber({ email, name, source: 'game', tags: ['healthy-plate'], verified, consent: { method: 'test', text: 'yes' } });

describe('consent and subscriptions', () => {
    it('keeps an unverified opt-in pending until the email is verified', async () => {
        await game('Ada@X.com', false);
        expect((await Subscriber.findOne({ email: 'ada@x.com' }))?.status).toBe('pending');
        await confirmPendingSubscriber('ada@x.com');
        const s = await Subscriber.findOne({ email: 'ada@x.com' });
        expect(s?.status).toBe('subscribed');
        expect(s?.consent?.text).toBe('yes');
    });

    it('subscribes a Google opt-in at once, and treats a new opt-in after unsubscribing as fresh consent', async () => {
        const s = await game('b@x.com', true);
        expect(s.status).toBe('subscribed');
        await unsubscribeByToken(s.token, { reason: 'too many' });
        expect((await Subscriber.findById(s._id))?.status).toBe('unsubscribed');
        await game('b@x.com', true);
        expect((await Subscriber.findById(s._id))?.status).toBe('subscribed');
    });

    it('never revives a bounced address', async () => {
        const s = await game('c@x.com', true);
        await Subscriber.updateOne({ _id: s._id }, { status: 'bounced' });
        await game('c@x.com', true);
        expect((await Subscriber.findById(s._id))?.status).toBe('bounced');
    });

    it('imports valid, de-duplicated rows and never resubscribes someone who left', async () => {
        const left = await game('left@x.com', true);
        await unsubscribeByToken(left.token);
        const r = await importSubscribers(
            [{ email: 'new@x.com', name: 'New' }, { email: 'NEW@x.com' }, { email: 'not-an-email' }, { email: 'left@x.com' }],
            { tags: ['VIP list'], adminId: admin, fileName: 'list.csv' },
        );
        expect(r).toEqual({ added: 1, updated: 1, invalid: 1, duplicatesInFile: 1 });
        expect((await Subscriber.findOne({ email: 'new@x.com' }))?.tags).toEqual(['vip-list']);
        const l = await Subscriber.findOne({ email: 'left@x.com' });
        expect(l?.status).toBe('unsubscribed');
        expect(l?.tags).toContain('vip-list');
    });

    it('filters, exports CSV with consent, and erases on request', async () => {
        await game('a@x.com', true);
        await game('p@x.com', false);
        const list = await listSubscribers({ status: 'subscribed' });
        expect(list.items.map((s) => s.email)).toEqual(['a@x.com']);
        expect(list.counts).toMatchObject({ subscribed: 1, pending: 1 });
        expect((list.items[0] as any).token).toBeUndefined();

        const csv = await subscribersCsv({});
        expect(csv.split('\r\n')[0]).toContain('consent_text');
        expect(csv).toContain('"a@x.com"');

        const a = await Subscriber.findOne({ email: 'a@x.com' });
        await deleteSubscribers([String(a!._id)]);
        expect(await Subscriber.exists({ email: 'a@x.com' })).toBeNull();
    });

    it('tags and unsubscribes in bulk', async () => {
        const a = await game('a@x.com', true);
        const b = await game('b@x.com', true);
        await bulkSubscribers([String(a._id), String(b._id)], 'addTag', 'Winners');
        expect((await Subscriber.findById(a._id))?.tags).toContain('winners');
        const r = await bulkSubscribers([String(a._id)], 'unsubscribe');
        expect(r).toEqual({ updated: 1 });
    });

    it('lets someone resubscribe from the page', async () => {
        const s = await game('r@x.com', true);
        await unsubscribeByToken(s.token);
        const r = await resubscribeByToken(s.token, '1.2.3.4');
        expect(r.status).toBe('subscribed');
        expect(r.email).toMatch(/^r.*@x\.com$/);
        expect(r.email).not.toBe('r@x.com');
    });
});

describe('rendering', () => {
    it('fills in names safely and strips anything dangerous', () => {
        expect(mergeTags('Hi {{first_name}}!', { email: 'e', name: 'Ada <b>Obi</b>' })).toBe('Hi Ada!');
        expect(mergeTags('Hi {{ name }}', { email: 'e', name: '<script>' })).toBe('Hi &lt;script&gt;');
        expect(mergeTags('Hi {{first_name}}', { email: 'e' })).toBe('Hi there');
        const clean = sanitizeCampaignHtml('<p onclick="x()">Hi<script>alert(1)</script><a href="javascript:x">y</a></p>');
        expect(clean).not.toMatch(/script|onclick|javascript/);
    });

    it('adds the unsubscribe link, postal address, one-click headers and tracking', () => {
        const m = renderEmail({
            campaign: { subject: 'Hello {{first_name}}', html: '<p>Go <a href="https://careconnect.test/a?b=1&amp;c=2">here</a></p>' },
            to: { email: 'a@x.com', name: 'Ada Obi' },
            token: 'tok',
            sendId: '0123456789abcdef01234567',
        });
        expect(m.subject).toBe('Hello Ada');
        expect(m.html).toContain('http://localhost:5173/unsubscribe?t=tok&c=0123456789abcdef01234567');
        expect(m.html).toContain('1 Health Way, Lagos');
        expect(m.html).toContain('/api/v1/marketing/t/o/0123456789abcdef01234567.gif');
        expect(m.html).toContain('/api/v1/marketing/t/c/0123456789abcdef01234567?u=');
        expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
        expect(m.text).toContain('Unsubscribe: http://localhost:5173/unsubscribe?t=tok');
    });

    it('signs tracked links so they cannot redirect anywhere', () => {
        const sig = signLink('s1', 'https://a.test');
        expect(verifyLink('s1', 'https://a.test', sig)).toBe(true);
        expect(verifyLink('s1', 'https://evil.test', sig)).toBe(false);
        expect(verifyLink('s2', 'https://a.test', sig)).toBe(false);
    });
});

describe('campaigns', () => {
    const draft = (segment = {}) =>
        createCampaign({ name: 'Welcome', subject: 'Hi {{first_name}}', html: '<p>Eat your greens</p>', segment }, admin);

    it('counts the audience by source and tags, subscribed only', async () => {
        await game('a@x.com', true);
        await game('b@x.com', false);
        await captureSubscriber({ email: 'c@x.com', source: 'manual', tags: ['vip'], verified: true, consent: { method: 't' } });
        expect(await audienceCount({})).toBe(2);
        expect(await audienceCount({ sources: ['game'] })).toBe(1);
        expect(await audienceCount({ tagsAny: ['VIP'] })).toBe(1);
        expect(await audienceCount({ tagsNone: ['healthy-plate'] })).toBe(1);
    });

    it('sends in batches within the daily cap, skips people who left, and tracks activity', async () => {
        const subs = await Promise.all(['1', '2', '3', '4', '5', '6', '7'].map((n) => game(`p${n}@x.com`, true, `P${n}`)));
        const c = await draft();
        await scheduleCampaign(String(c._id));

        // Someone leaves after the list is fixed: they must not get it.
        const first = await runMarketingJob();
        expect(first).toMatchObject({ sent: 3, failed: 0 });
        expect((await Campaign.findById(c._id))?.stats?.recipients).toBe(7);
        const pending = await CampaignSend.find({ campaign: c._id, status: 'queued' }).sort({ _id: 1 });
        const leaver = subs.find((s) => String(s._id) === String(pending[0].subscriber))!;
        await unsubscribeByToken(leaver.token);

        const second = await runMarketingJob();
        expect(second.sent).toBe(2); // the cap is 5 a day
        const third = await runMarketingJob();
        expect(third).toMatchObject({ sent: 0, capped: true });
        expect(await CampaignSend.countDocuments({ campaign: c._id, status: 'skipped' })).toBe(1);

        const [call] = sendMail.mock.calls[0] as any[];
        expect(call.headers['List-Unsubscribe']).toMatch(/\/api\/v1\/marketing\/unsubscribe\/[a-f\d]+\?c=/);
        expect(call.subject).toMatch(/^Hi P\d$/);

        const sent = await CampaignSend.findOne({ campaign: c._id, status: 'sent' });
        await recordOpen(String(sent!._id));
        await recordOpen(String(sent!._id));
        await recordClick(String(sent!._id));
        const after = await Campaign.findById(c._id);
        expect(after?.stats).toMatchObject({ sent: 5, opened: 1, clicked: 1 });

        const { csv } = await campaignCsv(String(c._id));
        expect(csv.split('\r\n').length).toBe(9); // header, 7 rows, trailing newline
    });

    it('credits an unsubscribe to the campaign it came from', async () => {
        const s = await game('u@x.com', true);
        const c = await draft();
        await scheduleCampaign(String(c._id));
        await runMarketingJob();
        const send = await CampaignSend.findOne({ campaign: c._id });
        await unsubscribeByToken(s.token, { sendId: String(send!._id) });
        expect((await Campaign.findById(c._id))?.stats?.unsubscribed).toBe(1);
        expect((await Campaign.findById(c._id))?.status).toBe('sent');
    });

    it('refuses to send without content or audience, and can be cancelled back to draft', async () => {
        const empty = await createCampaign({ name: 'Empty' }, admin);
        await expect(scheduleCampaign(String(empty._id))).rejects.toMatchObject({ statusCode: 400 });
        const c = await draft();
        await expect(scheduleCampaign(String(c._id))).rejects.toThrow('No subscribers');
        await game('a@x.com', true);
        await scheduleCampaign(String(c._id), new Date(Date.now() + 3_600_000).toISOString());
        expect((await runMarketingJob()).sent).toBe(0); // not due yet
        const back = await cancelCampaign(String(c._id));
        expect(back.status).toBe('draft');
    });

    it('reports overview numbers', async () => {
        await game('a@x.com', true);
        await game('b@x.com', false);
        const s = await marketingStats();
        expect(s.subscribers).toMatchObject({ total: 2, subscribed: 1, pending: 1, new30: 2 });
        expect(s.growth).toHaveLength(30);
        expect(s.bySource).toEqual({ game: 1 });
        expect(s.sending.postalAddressSet).toBe(true);
    });
});
