import { Request, Response } from 'express';
import { setRefreshCookie } from 'Controllers/authController';
import * as s from './sayit.service';
import * as pay from './sayit.pay';
import * as push from './sayit.push';
import { growthFunnel } from './sayit.growth';
import { clientIp } from '@utils/clientIp';

const me = (res: Response) => String(res.locals.auth.id);
const ok = (res: Response, data?: unknown, status = 200) => res.status(status).json({ status: true, data });

/** POST /sayit/auth/google */
export const signIn = async (req: Request, res: Response) => {
    const { data, token, refreshedToken, profile, created } = await s.sayItSignIn({
        credential: req.body.credential,
        birthYear: req.body.birthYear,
        ref: req.body.ref,
        ip: clientIp(req),
    });
    setRefreshCookie(res, refreshedToken);
    res.status(created ? 201 : 200).json({ status: true, message: 'Signed in with Google', data, token, profile });
};

export const getMe = async (_req: Request, res: Response) => ok(res, await s.getMe(me(res)));
export const updateMe = async (req: Request, res: Response) => ok(res, await s.updateMe(me(res), req.body));
export const deleteMe = async (_req: Request, res: Response) => ok(res, await s.deleteAccount(me(res)));
export const shared = async (req: Request, res: Response) => ok(res, await s.markShared(me(res), req.body.via));

/** Public pages may be cached briefly; they hold nothing private. */
export const publicProfile = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'public, max-age=15');
    ok(res, await s.publicProfile(req.params.handle));
};
export const send = async (req: Request, res: Response) =>
    ok(res, await s.sendMessage({ handle: req.params.handle, text: req.body.text, prompt: req.body.prompt, ip: clientIp(req) }), 201);

export const senderThread = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    ok(res, await s.senderThread(req.params.key));
};
export const senderReply = async (req: Request, res: Response) =>
    ok(res, await s.senderReply({ key: req.params.key, text: req.body.text, ip: clientIp(req) }), 201);

export const inbox = async (req: Request, res: Response) => ok(res, await s.inbox(me(res), Number(req.query.page) || 1));
export const thread = async (req: Request, res: Response) => ok(res, await s.ownerThread(me(res), req.params.id));
export const reply = async (req: Request, res: Response) => ok(res, await s.ownerReply(me(res), req.params.id, req.body.text), 201);
export const pin = async (req: Request, res: Response) => ok(res, await s.pinThread(me(res), req.params.id, req.body.pinned));
export const remove = async (req: Request, res: Response) => ok(res, await s.deleteThread(me(res), req.params.id));
export const block = async (req: Request, res: Response) => ok(res, await s.blockThread(me(res), req.params.id));
export const report = async (req: Request, res: Response) => ok(res, await s.reportThread(me(res), req.params.id, req.body.reason));

// ---------- Say It Plus and chat unlocks ----------

export const prices = async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'public, max-age=300');
    ok(res, pay.prices());
};
export const plusCheckout = async (req: Request, res: Response) => ok(res, await pay.plusCheckout(me(res), req.body.plan, clientIp(req)), 201);
export const unlockCheckout = async (req: Request, res: Response) => ok(res, await pay.unlockCheckout(req.params.key, req.body.email, clientIp(req)), 201);
export const verifyPayment = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    ok(res, await pay.verifyPayment({ transactionId: String(req.query.transaction_id), txRef: String(req.query.tx_ref) }));
};
/** Flutterwave expects a quick 200 for anything it may not retry. */
export const webhook = async (req: Request, res: Response) => ok(res, await pay.handleWebhook(req.get('verif-hash'), req.body));
export const listPayments = async (req: Request, res: Response) => ok(res, await pay.listPayments({ page: Number(req.query.page) || 1 }));
export const paymentAnalytics = async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    ok(res, await pay.paymentAnalytics());
};

export const growth = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    ok(res, await growthFunnel(Number(req.query.days) || 30));
};

export const listReports = async (req: Request, res: Response) =>
    ok(res, await s.listReports({ page: Number(req.query.page) || 1, reviewed: req.query.reviewed === 'true' }));
export const actOnReport = async (req: Request, res: Response) => ok(res, await s.actOnReport(req.params.id, req.body.action));

// Push notifications: the owner's devices, or a sender's devices for one conversation.
export const ownerPushOn = async (req: Request, res: Response) => ok(res, await push.subscribeOwner(me(res), req.body, req.get('user-agent')), 201);
export const ownerPushOff = async (req: Request, res: Response) => ok(res, await push.unsubscribeOwner(me(res), req.body.endpoint));
export const senderPushOn = async (req: Request, res: Response) => ok(res, await push.subscribeSender(req.params.key, req.body, req.get('user-agent')), 201);
export const senderPushOff = async (req: Request, res: Response) => ok(res, await push.unsubscribeSender(req.params.key, req.body.endpoint));
