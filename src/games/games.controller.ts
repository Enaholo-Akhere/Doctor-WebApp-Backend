import { Request, Response } from 'express';
import { sendVerificationEmail } from '@utils/message/nodemailer';
import { deleteAccount } from 'Services/authService';
import { setRefreshCookie } from 'Controllers/authController';
import { GAME, GameId } from 'config/game';
import { googleLoginService, registerPlayerService } from './playerAuth.service';
import { bestFor, leaderboard, saveScore } from './gameScore.service';
import { decodedData } from 'types';
import { captureSubscriber, GAME_CONSENT_TEXT } from 'marketing/subscriber.service';
import { winston_logger } from '@utils/logger';
import { clientIp } from '@utils/clientIp';

/** Adds a player who ticked the opt-in box to the marketing list. Never fails the sign-in. */
const optIn = (req: Request, p: { email: string; name?: string; user?: string; verified: boolean }) =>
    req.body.marketingOptIn === true
        ? captureSubscriber({
              ...p,
              source: 'game',
              sourceDetail: 'healthy-plate',
              tags: ['healthy-plate'],
              consent: { method: p.verified ? 'game sign-in with Google' : 'game sign-up form', text: GAME_CONSENT_TEXT, ip: clientIp(req) },
          }).catch((e) => winston_logger.error(`marketing: opt-in failed: ${e?.message}`))
        : undefined;

/** POST /games/auth/register: name, email and password; emails a link back to the game. */
export const registerPlayer = async (req: Request, res: Response) => {
    const { data, error, token } = (await registerPlayerService(req.body)) as unknown as { data: decodedData; error: any; token: string };

    if (error) {
        const message = error.statusCode === 409
            ? 'You already have a CareConnect account with this email. Log in instead.'
            : error.statusCode ? error.message : 'Sign-up failed. Please try again.';
        res.status(error.statusCode || 500).json({ message, status: false });
        return;
    }

    const { error: mailError } = await sendVerificationEmail(data, token, GAME.clientUrl());
    if (mailError) {
        // Without the email the account can never be verified, so undo it and let them retry.
        await deleteAccount(String(data._id));
        res.status(502).json({ message: "We couldn't send your verification email. Please try again in a moment.", status: false });
        return;
    }

    await optIn(req, { email: data.email, name: data.name, user: String(data._id), verified: false });
    res.status(201).json({ message: `We sent a verification link to ${data.email}.`, status: true, data: { email: data.email } });
};

/** POST /games/auth/google: a Google ID token in, a CareConnect session out. */
export const googleLogin = async (req: Request, res: Response) => {
    const { data, token, refreshedToken, created } = await googleLoginService(req.body.credential);
    setRefreshCookie(res, refreshedToken);
    if (data) await optIn(req, { email: data.email, name: data.name, user: String(data._id), verified: true });
    res.status(created ? 201 : 200).json({ message: 'Signed in with Google', status: true, data, token });
};

/** POST /games/:game/scores (signed in) */
export const postScore = async (req: Request, res: Response) => {
    const result = await saveScore(res.locals.auth.id, req.params.game as GameId, req.body);
    res.status(201).json({ status: true, message: 'Score saved', data: result });
};

/** GET /games/:game/me (signed in) */
export const getMyBest = async (req: Request, res: Response) => {
    const data = await bestFor(res.locals.auth.id, req.params.game as GameId);
    res.status(200).json({ status: true, data });
};

/** GET /games/:game/leaderboard?period=week|all */
export const getLeaderboard = async (req: Request, res: Response) => {
    const period = req.query.period === 'week' ? 'week' : 'all';
    const data = await leaderboard(req.params.game as GameId, period);
    // Public and the same for everyone: let CDNs and browsers reuse it briefly.
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.status(200).json({ status: true, data });
};
