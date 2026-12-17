import { z } from 'zod';
import { SAYIT } from 'config/sayit';

const text = z
    .string({ required_error: 'Write a message first' })
    .trim()
    .min(2, 'Write a little more first')
    .max(SAYIT.maxText, `Keep it under ${SAYIT.maxText} characters`);
const handle = z.string().trim().min(3).max(20);
const key = z.string().min(20).max(64).regex(/^[A-Za-z0-9_-]+$/, 'Conversation not found');
const id = z.string().regex(/^[a-f0-9]{24}$/i, 'Conversation not found');
const thisYear = new Date().getUTCFullYear();

export const signInSchema = z.object({
    body: z.object({
        credential: z.string({ required_error: 'Google credential is required' }).min(20, 'Invalid Google credential'),
        birthYear: z.number().int().min(thisYear - 110).max(thisYear).optional(),
        /** The friend whose send page they came from. */
        ref: handle.optional(),
    }),
});

export const updateMeSchema = z.object({
    body: z
        .object({
            handle: handle.optional(),
            prompt: z.string().trim().min(2).max(80).optional(),
            displayName: z.string().trim().min(1).max(40).optional(),
            paused: z.boolean().optional(),
            emailAlerts: z.boolean().optional(),
            reminders: z.boolean().optional(),
        })
        .strict(),
});

export const sharedSchema = z.object({ body: z.object({ via: z.enum(['whatsapp', 'copy', 'card']) }) });
/** Typed by the person, so a stray tap can't delete an account. */
export const deleteMeSchema = z.object({ body: z.object({ confirm: z.literal('DELETE', { errorMap: () => ({ message: 'Type DELETE to confirm' }) }) }) });
export const growthSchema = z.object({ query: z.object({ days: z.enum(['7', '30', '90', '365']).optional() }) });

export const handleSchema = z.object({ params: z.object({ handle }) });

export const sendSchema = z.object({
    params: z.object({ handle }),
    body: z.object({ text, prompt: z.string().trim().max(80).optional() }),
});

export const keySchema = z.object({ params: z.object({ key }) });

/** A browser push subscription (PushSubscription.toJSON()). */
const pushSubscription = z.object({
    endpoint: z.string().url().max(2000).startsWith('https://'),
    keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});
const endpoint = z.object({ endpoint: z.string().url().max(2000) });
export const ownerPushSchema = z.object({ body: pushSubscription });
export const ownerPushOffSchema = z.object({ body: endpoint });
export const senderPushSchema = z.object({ params: z.object({ key }), body: pushSubscription });
export const senderPushOffSchema = z.object({ params: z.object({ key }), body: endpoint });
export const senderReplySchema = z.object({ params: z.object({ key }), body: z.object({ text }) });

export const inboxSchema = z.object({ query: z.object({ page: z.coerce.number().int().min(1).max(1000).optional() }) });
export const threadSchema = z.object({ params: z.object({ id }) });
export const ownerReplySchema = z.object({ params: z.object({ id }), body: z.object({ text }) });
export const reportSchema = z.object({ params: z.object({ id }), body: z.object({ reason: z.string().trim().max(300).optional() }) });

export const pinSchema = z.object({ params: z.object({ id }), body: z.object({ pinned: z.boolean() }) });

export const plusCheckoutSchema = z.object({ body: z.object({ plan: z.enum(['plus7', 'plus30']) }) });
export const unlockCheckoutSchema = z.object({
    params: z.object({ key }),
    body: z.object({ email: z.string().trim().email('Enter a valid email for your receipt').max(120) }),
});
export const verifyPaymentSchema = z.object({
    query: z.object({
        transaction_id: z.string().regex(/^\d{1,20}$/, 'Payment not found'),
        tx_ref: z.string().regex(/^sayit-[\w-]{5,60}$/, 'Payment not found'),
    }),
});
export const listPaymentsSchema = z.object({ query: z.object({ page: z.coerce.number().int().min(1).max(1000).optional() }) });

export const listReportsSchema = z.object({
    query: z.object({ page: z.coerce.number().int().min(1).max(1000).optional(), reviewed: z.enum(['true', 'false']).optional() }),
});
export const actOnReportSchema = z.object({
    params: z.object({ id }),
    body: z.object({ action: z.enum(['dismiss', 'remove', 'ban']) }),
});
