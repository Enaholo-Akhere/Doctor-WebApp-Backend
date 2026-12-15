import express from 'express';
import rateLimit from 'express-rate-limit';
import validate from 'DTO_Validations/zod_validate';
import { contactMessageSchema } from 'DTO_Validations/zod_schemas';
import { sendContactMessage } from 'Controllers/contactController';
import { CONTACT } from 'config/contact';

const router = express.Router();

const contactLimit = rateLimit({
    windowMs: CONTACT.rateLimit.windowMinutes * 60 * 1000,
    limit: CONTACT.rateLimit.max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { status: false, message: 'You’ve sent a few messages already. Please wait a few minutes before sending another.' },
});

router.post('/', contactLimit, validate(contactMessageSchema), sendContactMessage);

export default router;
