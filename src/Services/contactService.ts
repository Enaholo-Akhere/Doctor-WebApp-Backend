import crypto from 'crypto';
import mongoose from 'mongoose';
import ContactMessage from 'models/ContactMessageSchema';
import { CONTACT, CONTACT_STATUSES, CONTACT_TOPIC_LABEL, ContactStatus, ContactTopic } from 'config/contact';
import { sendAppointmentEmail } from '@utils/message/nodemailer';
import { appointmentTemplate } from '@utils/message/appointmentTemplate';
import { clientUrl } from 'config/scheduling';
import { winston_logger } from '@utils/logger';

export class ContactError extends Error {
    constructor(message: string, public status = 400) {
        super(message);
    }
}

// No 0/O or 1/I, so a reference read out over the phone can't be misheard.
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const newRef = () => {
    const bytes = crypto.randomBytes(6);
    return `CC-${Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('')}`;
};

export interface ContactInput {
    name: string;
    email: string;
    topic: ContactTopic;
    bookingRef?: string;
    message: string;
    userAgent?: string;
}

/** Emails the support inbox and a confirmation to the sender. Best effort: the message is already saved. */
export const notifyContactMessage = async (id: unknown) => {
    try {
        const m = await ContactMessage.findById(id).lean();
        if (!m) return;
        const topic = CONTACT_TOPIC_LABEL[m.topic as ContactTopic];
        const rows = [
            { label: 'Reference', value: m.ref },
            { label: 'Topic', value: topic },
            ...(m.bookingRef ? [{ label: 'Booking reference', value: m.bookingRef }] : []),
        ];
        const inbox = CONTACT.inbox();
        const [toSupport] = await Promise.allSettled([
            inbox
                ? sendAppointmentEmail({
                      to: inbox,
                      replyTo: `${m.name} <${m.email}>`,
                      subject: `[${m.ref}] ${topic}: message from ${m.name}`,
                      html: appointmentTemplate({
                          icon: '📨',
                          heading: 'New message from the Contact page',
                          subheading: topic,
                          greetingName: 'team',
                          intro: `${m.name} (${m.email}) wrote: “${m.message}”`,
                          rows,
                          cta: { label: 'Open the inbox', url: `${clientUrl()}/admin/inbox` },
                          note: 'Reply to this email to answer them directly.',
                      }),
                  })
                : Promise.resolve({ error: new Error('No support inbox configured') }),
            sendAppointmentEmail({
                to: m.email,
                subject: `We’ve got your message (${m.ref})`,
                html: appointmentTemplate({
                    icon: '💬',
                    heading: 'Thanks, we’ve got your message',
                    subheading: `We usually reply within ${CONTACT.replyWithin}`,
                    greetingName: m.name,
                    intro: 'A member of our support team will reply to this email address. If you need to add anything, reply to this email and keep the reference in the subject.',
                    rows,
                    cta: { label: 'Visit CareConnect', url: clientUrl() || 'https://care-connect-ena.netlify.app' },
                    note: 'If this is a medical emergency, call your local emergency number now. Our support team can’t give medical advice.',
                }),
            }),
        ]);
        const ok = toSupport.status === 'fulfilled' && !(toSupport.value as { error?: unknown })?.error;
        if (ok) await ContactMessage.updateOne({ _id: m._id }, { $set: { notified: true } });
    } catch (err) {
        winston_logger.error(`contact notification failed: ${(err as Error)?.message}`);
    }
};

/** Saves a Contact page message and returns its reference. */
export const createContactMessage = async (input: ContactInput) => {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const saved = await ContactMessage.create({
                ref: newRef(),
                name: input.name.trim(),
                email: input.email.trim().toLowerCase(),
                topic: input.topic,
                bookingRef: input.bookingRef?.trim() || undefined,
                message: input.message.trim(),
                userAgent: input.userAgent?.slice(0, 300),
            });
            return saved;
        } catch (err) {
            // A clash on the random reference: try another one.
            if ((err as { code?: number })?.code === 11000 && attempt < 2) continue;
            throw err;
        }
    }
    throw new ContactError('Could not save your message. Please try again.', 500);
};

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const listContactMessages = async ({ status, q, page = 1, limit = 20 }: { status?: string; q?: string; page?: number; limit?: number }) => {
    const filter: Record<string, unknown> = {};
    if (status && (CONTACT_STATUSES as readonly string[]).includes(status)) filter.status = status;
    if (q?.trim()) {
        const rx = new RegExp(escapeRegex(q.trim().slice(0, 80)), 'i');
        filter.$or = [{ ref: rx }, { name: rx }, { email: rx }, { bookingRef: rx }];
    }
    const size = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const skip = (Math.max(Number(page) || 1, 1) - 1) * size;
    const [items, total, counts] = await Promise.all([
        ContactMessage.find(filter).sort({ createdAt: -1 }).skip(skip).limit(size).lean(),
        ContactMessage.countDocuments(filter),
        ContactMessage.aggregate<{ _id: ContactStatus; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const byStatus = Object.fromEntries(CONTACT_STATUSES.map((s) => [s, counts.find((c) => c._id === s)?.n ?? 0]));
    return { items, total, page: Math.max(Number(page) || 1, 1), pages: Math.max(Math.ceil(total / size), 1), counts: byStatus };
};

export const updateContactMessage = async ({ id, status, note, adminId }: { id: string; status?: ContactStatus; note?: string; adminId?: string }) => {
    if (!mongoose.isValidObjectId(id)) throw new ContactError('Message not found', 404);
    const set: Record<string, unknown> = {};
    if (status) {
        set.status = status;
        set.resolvedAt = status === 'resolved' ? new Date() : null;
    }
    if (note !== undefined) set.note = note.trim().slice(0, 1000);
    if (adminId && mongoose.isValidObjectId(adminId)) set.handledBy = adminId;
    const m = await ContactMessage.findByIdAndUpdate(id, { $set: set }, { new: true }).lean();
    if (!m) throw new ContactError('Message not found', 404);
    return m;
};
