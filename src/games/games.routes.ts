import express from 'express';
import rateLimit from 'express-rate-limit';
import validate from 'DTO_Validations/zod_validate';
import { asyncHandler } from '@utils/asyncHandler';
import { sanitizedUser } from 'Middleware/sanitized';
import { clientIp } from '@utils/clientIp';
import { getLeaderboard, getMyBest, googleLogin, postScore, registerPlayer } from './games.controller';
import { googleLoginSchema, leaderboardSchema, myBestSchema, registerPlayerSchema, saveScoreSchema } from './games.validation';

const router = express.Router();

const limit = (per15Min: number) =>
    rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: per15Min,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        // Each player by their own address, not the Netlify proxy's.
        keyGenerator: clientIp,
        message: { status: false, message: 'Too many requests. Please wait a few minutes and try again.' },
    });

// Each sign-up sends a real email (the Brevo plan has a daily cap).
router.post('/auth/register', limit(5), validate(registerPlayerSchema), asyncHandler(registerPlayer));
router.post('/auth/google', limit(30), validate(googleLoginSchema), asyncHandler(googleLogin));

router.get('/:game/leaderboard', validate(leaderboardSchema), asyncHandler(getLeaderboard));
router.get('/:game/me', sanitizedUser, validate(myBestSchema), asyncHandler(getMyBest));
router.post('/:game/scores', limit(60), sanitizedUser, validate(saveScoreSchema), asyncHandler(postScore));

export default router;
