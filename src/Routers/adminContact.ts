import express from 'express';
import { sanitizedUser } from 'Middleware/sanitized';
import { restrict } from 'Middleware/auth';
import validate from 'DTO_Validations/zod_validate';
import { updateContactMessageSchema } from 'DTO_Validations/zod_schemas';
import { adminContactList, adminContactUpdate } from 'Controllers/contactController';

/** Admin-only: messages sent through the Contact page. Mounted at /admin/contact-messages. */
const router = express.Router();
router.use(sanitizedUser, restrict(['admin']));

router.get('/', adminContactList);
router.patch('/:id', validate(updateContactMessageSchema), adminContactUpdate);

export default router;
