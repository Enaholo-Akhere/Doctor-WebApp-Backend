import crypto from 'crypto';

/**
 * Settings for CareConnect – Say It: kind, anonymous messages, served by its
 * own site (/SayIt). Recipients sign in with Google only; senders never do.
 */
const dev = process.env.NODE_ENV !== 'production';

export const SAYIT = {
    /** The Say It site: links (yoursite/handle) and email links point here. */
    clientUrl: () =>
        (dev
            ? process.env.SAYIT_DEV_CLIENT_URL || 'http://localhost:5175'
            : process.env.SAYIT_PROD_CLIENT_URL || 'https://careconnect-say-it.netlify.app'
        ).replace(/\/$/, ''),
    /** Youngest age (this calendar year) allowed to create a Say It link. */
    minAge: 15,
    /** Under this age, someone's email is kept off marketing campaigns. */
    adultAge: 18,
    maxText: 500,
    /** Days an anonymous sender's IP address and location are kept, for abuse reports. */
    senderDataDays: 90,
    /** Days an admin ban on a sender lasts. */
    banDays: 30,
    /** Hashes sender IPs so blocks work without keeping the address itself. */
    ipSecret: () =>
        process.env.SAYIT_IP_SECRET || crypto.createHash('sha256').update(`sayit-ip:${process.env.PRIVATE_KEY || 'dev'}`).digest('hex'),
    /** Daily: digest emails and clearing old sender data (07:00 UTC = 08:00 in Lagos). */
    dailyCron: () => process.env.SAYIT_DAILY_CRON || '0 7 * * *',
    /** Shown on the sign-in screen and stored as the record of consent. */
    noticeText: "By continuing you'll get CareConnect health tips by email. Unsubscribe anytime.",
    prompts: [
        'Something you admire about me',
        'A memory with me you will never forget',
        'What I do that makes you smile',
        'Words of encouragement for me',
        'Thank me for something',
        'Your honest (kind) first impression of me',
        'A wish for my health and happiness',
    ],
} as const;

/** Paths of the Say It pages that a handle must never take. */
export const RESERVED_HANDLES = new Set([
    'inbox', 't', 'u', 'admin', 'api', 'login', 'logout', 'signin', 'signup', 'settings', 'say-it', 'sayit', 'careconnect', 'robots', 'sitemap', 'manifest', 'favicon', 'icon',
    'support', 'help', 'about', 'privacy', 'terms', 'me', 'new', 'null', 'undefined',
]);
