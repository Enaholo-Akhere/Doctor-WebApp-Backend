import express from 'express';
import { sanitizedUser } from 'Middleware/sanitized';
import { restrict } from 'Middleware/auth';
import validate from 'DTO_Validations/zod_validate';
import { markPayoutPaidSchema } from 'DTO_Validations/zod_schemas';
import {
    payoutDetail,
    payoutMarkPaid,
    payoutRevealAccount,
    payoutsCsv,
    payoutsList,
    payoutsRunCycle,
    payoutsSummary,
} from 'Controllers/payoutController';

/** Admin-only: doctors' monthly payout statements. Mounted at /admin/payouts. */
const router = express.Router();
router.use(sanitizedUser, restrict(['admin']));

router.get('/summary', payoutsSummary);
router.get('/export.csv', payoutsCsv);
router.post('/run-cycle', payoutsRunCycle);
router.get('/', payoutsList);
router.get('/:id', payoutDetail);
router.post('/:id/reveal-account', payoutRevealAccount);
router.patch('/:id/paid', validate(markPayoutPaidSchema), payoutMarkPaid);

export default router;
