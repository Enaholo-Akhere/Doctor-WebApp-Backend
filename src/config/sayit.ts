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
    /** Free conversations: messages each side may write. Plus or an unlock lifts it. */
    freeMessagesPerSide: 2,
    /**
     * What Say It sells, in naira. Passes don't renew by themselves. Change prices
     * here only: checkout and payment checks both read them.
     */
    products: {
        plus7: { label: 'Say It Plus · 7 days', amount: 500, days: 7 },
        plus30: { label: 'Say It Plus · 30 days', amount: 1500, days: 30 },
        unlock: { label: 'Unlock this chat', amount: 200, days: 0 },
    },
    currency: 'NGN',
    /**
     * Flutterwave's fee, used only for payments made before the real fee was
     * recorded: 2% local fee plus 7.5% VAT on it, capped. Override with
     * SAYIT_FLW_FEE_PERCENT if your rate differs.
     */
    gatewayFee: {
        percent: () => {
            const v = Number(process.env.SAYIT_FLW_FEE_PERCENT);
            return Number.isFinite(v) && v >= 0 && v < 50 ? v : 2.15;
        },
        cap: 2000,
    },
    /** Friends who create their own link from yours to earn free Plus, and how many days. */
    invitesForReward: 3,
    inviteRewardDays: 7,
    /** On the send page: senders are told before they send. Stored per message as consent. */
    areaNoticeText: 'People with Say It Plus may see your approximate state. Never your exact location.',
    prompts: [
        'Something you admire about me',
        'A memory with me you will never forget',
        'What I do that makes you smile',
        'Words of encouragement for me',
        'Your honest (kind) first impression of me',
        'A wish for my health and happiness',
        'Areas I should work on',
    ],
} as const;

/** Paths of the Say It pages that a handle must never take. */
export const RESERVED_HANDLES = new Set([
    'inbox', 't', 'u', 'admin', 'api', 'login', 'logout', 'signin', 'signup', 'settings', 'say-it', 'sayit', 'careconnect', 'robots', 'sitemap', 'manifest', 'favicon', 'icon',
    'support', 'help', 'about', 'privacy', 'terms', 'me', 'new', 'null', 'undefined',
]);

export type SayItProduct = keyof typeof SAYIT.products;

/** Nigerian states by their ISO 3166-2 code (geoip-lite gives the code). */
export const NG_STATES: Record<string, string> = {
    AB: 'Abia', AD: 'Adamawa', AK: 'Akwa Ibom', AN: 'Anambra', BA: 'Bauchi', BY: 'Bayelsa', BE: 'Benue', BO: 'Borno',
    CR: 'Cross River', DE: 'Delta', EB: 'Ebonyi', ED: 'Edo', EK: 'Ekiti', EN: 'Enugu', FC: 'Abuja (FCT)', GO: 'Gombe',
    IM: 'Imo', JI: 'Jigawa', KD: 'Kaduna', KN: 'Kano', KT: 'Katsina', KE: 'Kebbi', KO: 'Kogi', KW: 'Kwara', LA: 'Lagos',
    NA: 'Nasarawa', NI: 'Niger', OG: 'Ogun', ON: 'Ondo', OS: 'Osun', OY: 'Oyo', PL: 'Plateau', RI: 'Rivers', SO: 'Sokoto',
    TA: 'Taraba', YO: 'Yobe', ZA: 'Zamfara',
};
