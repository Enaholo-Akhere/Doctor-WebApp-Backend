import crypto from 'crypto';

/**
 * Email marketing settings. Marketing email goes through the same Brevo account
 * as account emails, so the daily cap leaves room for those.
 */
const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};

const dev = process.env.NODE_ENV !== 'production';

export const MARKETING = {
    fromName: () => process.env.MARKETING_FROM_NAME || 'CareConnect',
    fromEmail: () => process.env.MARKETING_FROM_EMAIL || process.env.AUTH_EMAIL || '',
    replyTo: () => process.env.MARKETING_REPLY_TO || undefined,
    /** Required by anti-spam law (CAN-SPAM) in every marketing email's footer. */
    postalAddress: () => process.env.MARKETING_POSTAL_ADDRESS || '',
    /** The main web app: it serves the unsubscribe page and proxies /api/v1 (tracking links). */
    clientUrl: () => ((dev ? process.env.DEV_CLIENT_URL : process.env.PROD_CLIENT_URL) || '').replace(/\/$/, ''),
    /** Emails sent per job run (every minute by default). */
    batchSize: () => num(process.env.MARKETING_BATCH_SIZE, 40),
    /** Most marketing emails in any 24 hours (Brevo's free plan allows 300 in all). */
    dailyCap: () => num(process.env.MARKETING_DAILY_CAP, 200),
    sendCron: () => process.env.MARKETING_SEND_CRON || '* * * * *',
    /** Signs tracked links so they can't be used as open redirects. */
    linkSecret: () =>
        process.env.MARKETING_LINK_SECRET ||
        crypto.createHash('sha256').update(`marketing-links:${process.env.PRIVATE_KEY || 'dev'}`).digest('hex'),
    maxImportRows: 10_000,
    maxTestRecipients: 5,
} as const;

export const SUBSCRIBER_STATUSES = ['pending', 'subscribed', 'unsubscribed', 'bounced', 'complained'] as const;
export type SubscriberStatus = (typeof SUBSCRIBER_STATUSES)[number];

/** Where a subscriber came from. */
export const SUBSCRIBER_SOURCES = ['game', 'say-it', 'signup', 'import', 'manual'] as const;
export type SubscriberSource = (typeof SUBSCRIBER_SOURCES)[number];

export const CAMPAIGN_STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'cancelled'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];
