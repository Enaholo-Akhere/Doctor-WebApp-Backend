import { z } from 'zod';
import { GAME, GAME_IDS } from 'config/game';

export const registerPlayerSchema = z.object({
    body: z.object({
        name: z.string({ required_error: 'Name is required' }).trim().min(2, 'Name must be at least 2 characters').max(40, 'Name must be less than 40 characters'),
        email: z.string({ required_error: 'Email is required' }).trim().email('Invalid email format'),
        password: z.string({ required_error: 'Password is required' }).min(8, 'Password must be at least 8 characters'),
        /** Ticked the "email me health tips" box. */
        marketingOptIn: z.boolean().optional(),
    }),
});

export const googleLoginSchema = z.object({
    body: z.object({
        credential: z.string({ required_error: 'Google credential is required' }).min(20, 'Invalid Google credential'),
        marketingOptIn: z.boolean().optional(),
    }),
});

const count = z.number().int().min(0).max(500);

export const saveScoreSchema = z.object({
    params: z.object({ game: z.enum(GAME_IDS) }),
    body: z
        .object({
            score: z.number().int().min(0).max(GAME.maxScore, 'That score is not possible'),
            caught: count,
            junk: count,
            bestCombo: count,
        })
        // A healthy catch is worth at most 50 points (10 × the top multiplier of 5).
        .refine((b) => b.score <= b.caught * 50, { message: 'That score is not possible' })
        .refine((b) => b.bestCombo <= b.caught, { message: 'That score is not possible' }),
});

export const leaderboardSchema = z.object({
    params: z.object({ game: z.enum(GAME_IDS) }),
    query: z.object({ period: z.enum(['week', 'all']).optional() }),
});

export const myBestSchema = z.object({
    params: z.object({ game: z.enum(GAME_IDS) }),
});
