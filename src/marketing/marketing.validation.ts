import { z } from 'zod';
import { CAMPAIGN_STATUSES, SUBSCRIBER_SOURCES, SUBSCRIBER_STATUSES } from 'config/marketing';

const id = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const page = z.coerce.number().int().min(1).max(100_000).optional();
const tags = z.array(z.string().trim().min(1).max(40)).max(50);

const subscriberFilter = {
    status: z.enum(SUBSCRIBER_STATUSES).optional(),
    source: z.enum(SUBSCRIBER_SOURCES).optional(),
    tag: z.string().max(40).optional(),
    q: z.string().max(120).optional(),
};

export const listSubscribersSchema = z.object({ query: z.object({ ...subscriberFilter, page }) });
export const exportSubscribersSchema = z.object({ query: z.object(subscriberFilter) });

export const addSubscriberSchema = z.object({
    body: z.object({
        email: z.string().trim().email('Invalid email'),
        name: z.string().trim().max(80).optional(),
        tags: tags.optional(),
        consentConfirmed: z.literal(true, { errorMap: () => ({ message: 'Confirm this person agreed to receive marketing email' }) }),
    }),
});

export const importSubscribersSchema = z.object({
    body: z.object({
        rows: z
            .array(z.object({ email: z.string().max(254), name: z.string().max(200).optional(), tags: z.array(z.string().max(40)).max(20).optional() }))
            .min(1, 'The file has no rows')
            .max(10_000, 'Import at most 10,000 rows at a time'),
        tags: tags.optional(),
        fileName: z.string().max(120).optional(),
        consentConfirmed: z.literal(true, { errorMap: () => ({ message: 'Confirm everyone on this list agreed to receive marketing email' }) }),
    }),
});

export const updateSubscriberSchema = z.object({
    params: z.object({ id }),
    body: z.object({
        name: z.string().trim().max(80).optional(),
        tags: tags.optional(),
        status: z.enum(['subscribed', 'unsubscribed']).optional(),
    }),
});

export const idParamSchema = z.object({ params: z.object({ id }) });

export const bulkSubscribersSchema = z.object({
    body: z.object({
        ids: z.array(id).min(1).max(1000),
        action: z.enum(['addTag', 'removeTag', 'unsubscribe', 'delete']),
        tag: z.string().max(40).optional(),
    }),
});

const segment = z.object({
    sources: z.array(z.enum(SUBSCRIBER_SOURCES)).max(SUBSCRIBER_SOURCES.length).optional(),
    tagsAny: tags.optional(),
    tagsNone: tags.optional(),
    joinedAfter: z.string().datetime({ offset: true }).nullable().optional(),
});

const campaignBody = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    subject: z.string().trim().max(200).optional(),
    preheader: z.string().trim().max(200).optional(),
    fromName: z.string().trim().max(80).optional(),
    html: z.string().max(200_000, 'The email is too long').optional(),
    segment: segment.optional(),
});

export const createCampaignSchema = z.object({ body: campaignBody });
export const updateCampaignSchema = z.object({ params: z.object({ id }), body: campaignBody });
export const previewCampaignSchema = z.object({ params: z.object({ id }), body: campaignBody.partial() });
export const audienceSchema = z.object({ body: z.object({ segment }) });
export const listCampaignsSchema = z.object({ query: z.object({ status: z.enum(CAMPAIGN_STATUSES).optional(), page }) });
export const testCampaignSchema = z.object({
    params: z.object({ id }),
    body: z.object({ emails: z.array(z.string().trim().email('Invalid email')).min(1).max(5) }),
});
export const scheduleCampaignSchema = z.object({
    params: z.object({ id }),
    body: z.object({ at: z.string().datetime({ offset: true }).nullable().optional() }),
});
export const recipientsSchema = z.object({
    params: z.object({ id }),
    query: z.object({
        filter: z.enum(['queued', 'sent', 'failed', 'opened', 'clicked', 'unsubscribed']).optional(),
        q: z.string().max(120).optional(),
        page,
    }),
});

export const tokenSchema = z.object({
    params: z.object({ token: z.string().regex(/^[a-f\d]{32,96}$/i, 'This unsubscribe link is not valid') }),
});
export const unsubscribeSchema = tokenSchema.extend({
    body: z.object({ reason: z.string().max(500).optional() }).passthrough().optional(),
    query: z.object({ c: z.string().optional() }).passthrough(),
});
