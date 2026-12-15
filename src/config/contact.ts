/** Contact form settings. */
export const CONTACT_TOPICS = ['booking', 'payment', 'technical', 'account', 'doctors', 'feedback', 'other'] as const;
export type ContactTopic = (typeof CONTACT_TOPICS)[number];

export const CONTACT_TOPIC_LABEL: Record<ContactTopic, string> = {
    booking: 'Bookings & appointments',
    payment: 'Payments & refunds',
    technical: 'Technical problem',
    account: 'My account',
    doctors: 'Joining as a doctor',
    feedback: 'Feedback & ideas',
    other: 'Something else',
};

export const CONTACT_STATUSES = ['new', 'open', 'resolved'] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];

export const CONTACT = {
    /** Where new messages are sent. Defaults to the address the site sends email from. */
    inbox: () => process.env.SUPPORT_INBOX_EMAIL || process.env.AUTH_EMAIL || '',
    /** What we promise on the page and in the confirmation email. */
    replyWithin: process.env.SUPPORT_REPLY_WITHIN || '1 business day',
    /** Per IP address. */
    rateLimit: { windowMinutes: 15, max: 5 },
};
