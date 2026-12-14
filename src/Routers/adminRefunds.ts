import express from 'express';
import { sanitizedUser } from 'Middleware/sanitized';
import { restrict } from 'Middleware/auth';
import validate from 'DTO_Validations/zod_validate';
import { adminRefundBookingSchema, cancelRefundSchema, fundEntrySchema, pricingSchema } from 'DTO_Validations/zod_schemas';
import {
    fundAddEntry,
    fundEntryList,
    fundOverview,
    pricingGet,
    pricingUpdate,
    refundableBookings,
    refundBooking,
    refundCancel,
    refundRetry,
    refundsList,
    refundsSummary,
} from 'Controllers/refundController';

/** Admin-only: refunds, the Cancellation fee account and the fee setting. Mounted at /admin. */
const router = express.Router();
router.use(['/refunds', '/cancellation-fund', '/pricing'], sanitizedUser, restrict(['admin']));

router.get('/refunds/summary', refundsSummary);
router.get('/refunds/bookings', refundableBookings);
router.post('/refunds/bookings/:id', validate(adminRefundBookingSchema), refundBooking);
router.get('/refunds', refundsList);
router.post('/refunds/:id/retry', refundRetry);
router.post('/refunds/:id/cancel', validate(cancelRefundSchema), refundCancel);

router.get('/cancellation-fund', fundOverview);
router.get('/cancellation-fund/entries', fundEntryList);
router.post('/cancellation-fund/entries', validate(fundEntrySchema), fundAddEntry);

router.get('/pricing', pricingGet);
router.put('/pricing', validate(pricingSchema), pricingUpdate);

export default router;
