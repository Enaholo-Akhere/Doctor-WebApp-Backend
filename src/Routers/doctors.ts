import express from 'express';
import { sanitizedUser } from 'Middleware/sanitized';
import validate from 'DTO_Validations/zod_validate';
import { deleteMyDoctorAccount, updateMyBookingStatus, deleteDoctor, getAllDoctors, getDoctorById, getDoctorProfile, updateDoctor } from 'Controllers/doctorController';
import { restrict } from 'Middleware/auth';
import { bookingStatusSchema, payoutAccountSchema, updateDoctorSchema } from 'DTO_Validations/zod_schemas';
import { acknowledgePolicy, myEarnings, myEarningsCsv, myEarningsRange, myEarningsSummary, myPayoutAccount, myPayouts, updateMyPayoutAccount } from 'Controllers/payoutController';
import { multerErrorHandler } from 'Middleware/multerErrorHandler';
import { validateImage } from 'Middleware/validateImage';
import { upload } from 'config/cloudStorageMulter';
import { asyncHandler } from '@utils/asyncHandler';
import { myVerification, removeDocument, uploadDocument } from 'Controllers/verificationController';

const router = express.Router();

router.get('/', getAllDoctors);
// The signed-in doctor's own verification documents.
router.get('/me/verification', [sanitizedUser, restrict(['doctor'])], myVerification)
router.post('/me/documents', [sanitizedUser, restrict(['doctor'])], uploadDocument)
router.delete('/me/documents/:documentId', [sanitizedUser, restrict(['doctor'])], removeDocument)
// The signed-in doctor's earnings and monthly payouts.
const doctorOnly = [sanitizedUser, restrict(['doctor'])];
router.get('/me/earnings/summary', doctorOnly, myEarningsSummary)
router.get('/me/earnings/range', doctorOnly, myEarningsRange)
router.get('/me/earnings/export.csv', doctorOnly, myEarningsCsv)
router.put('/me/policy-ack', doctorOnly, acknowledgePolicy)
router.get('/me/earnings', doctorOnly, myEarnings)
router.get('/me/payouts', doctorOnly, myPayouts)
router.get('/me/payout-account', doctorOnly, myPayoutAccount)
router.put('/me/payout-account', [...doctorOnly, validate(payoutAccountSchema)], updateMyPayoutAccount)
router.get('/:id', getDoctorById);
router.patch('/me/appointments/:bookingId/status', [sanitizedUser, restrict(['doctor']), validate(bookingStatusSchema)], asyncHandler(updateMyBookingStatus))
router.delete('/me', [sanitizedUser, restrict(['doctor'])], asyncHandler(deleteMyDoctorAccount))
router.put('/:id', [sanitizedUser, restrict(['doctor']), upload.single('photo'), multerErrorHandler, validateImage, validate(updateDoctorSchema)], asyncHandler(updateDoctor))
router.delete('/:id', [sanitizedUser, restrict(['doctor'])], deleteDoctor)
router.get('/profile/me/:id', [sanitizedUser, restrict(['doctor'])], getDoctorProfile)

export default router;