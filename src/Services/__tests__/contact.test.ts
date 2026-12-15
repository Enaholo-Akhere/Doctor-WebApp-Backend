import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

// Never send a real email from a test.
const sent: { to: string; subject: string; replyTo?: string; html: string }[] = [];
vi.mock('@utils/message/nodemailer', () => ({
    sendAppointmentEmail: vi.fn(async (m: { to: string; subject: string; replyTo?: string; html: string }) => {
        sent.push(m);
        return { sent: { messageId: 'test' } };
    }),
}));

import ContactMessage from 'models/ContactMessageSchema';
import { createContactMessage, listContactMessages, notifyContactMessage, updateContactMessage } from 'Services/contactService';
import { sendContactMessage } from 'Controllers/contactController';
import { contactMessageSchema } from 'DTO_Validations/zod_schemas';

let mongo: MongoMemoryServer;
beforeAll(async () => {
    process.env.SUPPORT_INBOX_EMAIL = 'support-inbox@example.test';
    mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
    await mongoose.connect(mongo.getUri());
    await ContactMessage.init();
}, 120_000);
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});
beforeEach(async () => {
    sent.length = 0;
    await ContactMessage.deleteMany({});
});

const input = {
    name: 'Ada Obi',
    email: 'Ada.Obi@Example.test ',
    topic: 'payment' as const,
    bookingRef: '9F3A21BC',
    message: 'My refund has not arrived yet, can you check please?',
};

describe('contact messages', () => {
    it('saves a message with a readable reference and tidied fields', async () => {
        const m = await createContactMessage(input);
        expect(m.ref).toMatch(/^CC-[2-9A-HJ-NP-Z]{6}$/);
        expect(m).toMatchObject({ email: 'ada.obi@example.test', topic: 'payment', status: 'new', bookingRef: '9F3A21BC' });
    });

    it('emails the support inbox (reply-to the sender) and confirms to the sender', async () => {
        const m = await createContactMessage(input);
        await notifyContactMessage(m._id);
        expect(sent).toHaveLength(2);
        const support = sent.find((e) => e.to === 'support-inbox@example.test')!;
        expect(support.replyTo).toBe('Ada Obi <ada.obi@example.test>');
        expect(support.subject).toContain(m.ref);
        const confirm = sent.find((e) => e.to === 'ada.obi@example.test')!;
        expect(confirm.subject).toContain(m.ref);
        expect(confirm.html).toContain('emergency');
        expect((await ContactMessage.findById(m._id).lean())!.notified).toBe(true);
    });

    it('escapes what the sender wrote in the support email', async () => {
        const m = await createContactMessage({ ...input, message: '<script>alert(1)</script> please help me with this' });
        await notifyContactMessage(m._id);
        const support = sent.find((e) => e.to === 'support-inbox@example.test')!;
        expect(support.html).not.toContain('<script>');
        expect(support.html).toContain('&lt;script&gt;');
    });

    it('validates the form', () => {
        const ok = { body: { ...input } };
        expect(contactMessageSchema.safeParse(ok).success).toBe(true);
        expect(contactMessageSchema.safeParse({ body: { ...input, message: 'too short' } }).success).toBe(false);
        expect(contactMessageSchema.safeParse({ body: { ...input, email: 'not-an-email' } }).success).toBe(false);
        expect(contactMessageSchema.safeParse({ body: { ...input, topic: 'spam' } }).success).toBe(false);
    });

    it('quietly drops a bot that fills in the hidden field', async () => {
        const res = { statusCode: 0, body: null as unknown, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
        await sendContactMessage({ body: { ...input, website: 'http://spam.example' }, get: () => 'bot' } as any, res as any, vi.fn());
        expect(res.statusCode).toBe(201);
        expect(await ContactMessage.countDocuments()).toBe(0);
        expect(sent).toHaveLength(0);
    });

    it('lists, filters, searches and updates messages for admins', async () => {
        const a = await createContactMessage(input);
        await createContactMessage({ ...input, name: 'Bola Ade', email: 'bola@example.test', topic: 'technical', bookingRef: undefined });
        await updateContactMessage({ id: String(a._id), status: 'resolved', note: 'Refund confirmed by Stripe' });

        const all = await listContactMessages({});
        expect(all.total).toBe(2);
        expect(all.counts).toEqual({ new: 1, open: 0, resolved: 1 });
        expect((await listContactMessages({ status: 'resolved' })).items.map((m) => m.name)).toEqual(['Ada Obi']);
        expect((await listContactMessages({ q: 'bola@' })).items).toHaveLength(1);
        expect((await listContactMessages({ q: a.ref })).items[0].note).toBe('Refund confirmed by Stripe');
        // Search text is not treated as a pattern.
        expect((await listContactMessages({ q: '.*' })).items).toHaveLength(0);

        const reopened = await updateContactMessage({ id: String(a._id), status: 'open' });
        expect(reopened.resolvedAt).toBeNull();
        await expect(updateContactMessage({ id: 'nope', status: 'open' })).rejects.toThrow(/not found/);
    });
});
