import { NextFunction, Request, Response } from 'express';
import { handleError } from '@utils/handledError';
import { CONTACT } from 'config/contact';
import { ContactError, createContactMessage, listContactMessages, notifyContactMessage, updateContactMessage } from 'Services/contactService';

const fail = (err: unknown, res: Response, next: NextFunction) => {
    if (err instanceof ContactError) {
        res.status(err.status).json({ status: false, message: err.message });
        return;
    }
    next(handleError(err as Error));
};

/** POST /contact (public, rate limited). */
export const sendContactMessage = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { name, email, topic, bookingRef, message, website } = req.body ?? {};
        // Honeypot: a hidden field people never fill in. Pretend it worked so bots don't adapt.
        if (typeof website === 'string' && website.trim()) {
            res.status(201).json({ status: true, data: { ref: 'CC-RECEIVED', replyWithin: CONTACT.replyWithin } });
            return;
        }
        const saved = await createContactMessage({ name, email, topic, bookingRef, message, userAgent: req.get('user-agent') });
        void notifyContactMessage(saved._id);
        res.status(201).json({ status: true, data: { ref: saved.ref, replyWithin: CONTACT.replyWithin } });
    } catch (err) {
        fail(err, res, next);
    }
};

/** GET /admin/contact-messages?status=&q=&page= */
export const adminContactList = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = await listContactMessages({
            status: typeof req.query.status === 'string' ? req.query.status : undefined,
            q: typeof req.query.q === 'string' ? req.query.q : undefined,
            page: Number(req.query.page) || 1,
        });
        res.set('Cache-Control', 'no-store').status(200).json({ status: true, data });
    } catch (err) {
        fail(err, res, next);
    }
};

/** PATCH /admin/contact-messages/:id { status?, note? } */
export const adminContactUpdate = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = await updateContactMessage({ id: req.params.id, status: req.body?.status, note: req.body?.note, adminId: res.locals.auth?.sub });
        res.status(200).json({ status: true, data });
    } catch (err) {
        fail(err, res, next);
    }
};
