import { Request, Response } from 'express';
import { clientIp } from '@utils/clientIp';
import * as subs from './subscriber.service';
import * as camps from './campaign.service';
import { verifyLink } from './render';
import { MARKETING } from 'config/marketing';

const adminId = (res: Response) => String(res.locals.auth.id);
const ok = (res: Response, data: unknown, status = 200) => res.status(status).json({ status: true, data });
const csv = (res: Response, name: string, body: string) => {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]+/g, '-')}"`);
    res.status(200).send(body);
};
/** Query strings arrive as text; page numbers need to be numbers. */
const withPage = (q: Request['query']) => ({ ...q, page: Number(q.page) || 1 }) as never;
const stamp = () => new Date().toISOString().slice(0, 10);

// ── Admin ───────────────────────────────────────────────────────────────

export const stats = async (_req: Request, res: Response) => ok(res, await subs.marketingStats());

export const listSubscribers = async (req: Request, res: Response) => ok(res, await subs.listSubscribers(withPage(req.query)));

export const exportSubscribers = async (req: Request, res: Response) =>
    csv(res, `careconnect-subscribers-${stamp()}.csv`, await subs.subscribersCsv(req.query as never));

export const addSubscriber = async (req: Request, res: Response) => ok(res, await subs.addSubscriber(req.body, adminId(res)), 201);

export const importSubscribers = async (req: Request, res: Response) =>
    ok(res, await subs.importSubscribers(req.body.rows, { tags: req.body.tags, fileName: req.body.fileName, adminId: adminId(res) }));

export const updateSubscriber = async (req: Request, res: Response) => ok(res, await subs.updateSubscriber(req.params.id as string, req.body));

export const deleteSubscriber = async (req: Request, res: Response) => ok(res, await subs.deleteSubscribers([req.params.id as string]));

export const bulkSubscribers = async (req: Request, res: Response) => ok(res, await subs.bulkSubscribers(req.body.ids, req.body.action, req.body.tag));

export const listTags = async (_req: Request, res: Response) => ok(res, await subs.listTags());

export const audience = async (req: Request, res: Response) => ok(res, { count: await camps.audienceCount(req.body.segment) });

export const listCampaigns = async (req: Request, res: Response) => ok(res, await camps.listCampaigns(withPage(req.query)));
export const createCampaign = async (req: Request, res: Response) => ok(res, await camps.createCampaign(req.body, adminId(res)), 201);
export const getCampaign = async (req: Request, res: Response) => ok(res, await camps.getCampaign(req.params.id as string));
export const updateCampaign = async (req: Request, res: Response) => ok(res, await camps.updateCampaign(req.params.id as string, req.body));
export const duplicateCampaign = async (req: Request, res: Response) => ok(res, await camps.duplicateCampaign(req.params.id as string, adminId(res)), 201);
export const deleteCampaign = async (req: Request, res: Response) => ok(res, await camps.deleteCampaign(req.params.id as string));
export const previewCampaign = async (req: Request, res: Response) => ok(res, await camps.previewCampaign(req.params.id as string, req.body));
export const testCampaign = async (req: Request, res: Response) => ok(res, await camps.sendTest(req.params.id as string, req.body.emails));
export const scheduleCampaign = async (req: Request, res: Response) => ok(res, await camps.scheduleCampaign(req.params.id as string, req.body.at));
export const cancelCampaign = async (req: Request, res: Response) => ok(res, await camps.cancelCampaign(req.params.id as string));
export const campaignRecipients = async (req: Request, res: Response) =>
    ok(res, await camps.campaignRecipients(req.params.id as string, withPage(req.query)));
export const exportCampaign = async (req: Request, res: Response) => {
    const { name, csv: body } = await camps.campaignCsv(req.params.id as string);
    csv(res, `campaign-${name}-${stamp()}.csv`, body);
};

// ── Public ──────────────────────────────────────────────────────────────

export const unsubscribeInfo = async (req: Request, res: Response) => ok(res, await subs.unsubscribeStatus(req.params.token as string));

/** The page's button, and the one-click unsubscribe mail apps send (RFC 8058). */
export const unsubscribe = async (req: Request, res: Response) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const sendId = typeof req.query.c === 'string' ? req.query.c : typeof req.body?.c === 'string' ? req.body.c : undefined;
    ok(res, await subs.unsubscribeByToken(req.params.token as string, { reason, sendId }));
};

export const resubscribe = async (req: Request, res: Response) => ok(res, await subs.resubscribeByToken(req.params.token as string, clientIp(req)));

// A 1×1 transparent GIF.
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

export const trackOpen = async (req: Request, res: Response) => {
    // Never let tracking fail the image.
    await camps.recordOpen(String(req.params.sendId).replace(/\.gif$/, '')).catch(() => undefined);
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0' });
    res.status(200).send(PIXEL);
};

export const trackClick = async (req: Request, res: Response) => {
    const sendId = String(req.params.sendId);
    const url = typeof req.query.u === 'string' ? req.query.u : '';
    const sig = typeof req.query.s === 'string' ? req.query.s : '';
    // Only links we signed: otherwise this would redirect anywhere (an open redirect).
    if (!/^https?:\/\//.test(url) || !verifyLink(sendId, url, sig)) {
        res.redirect(302, MARKETING.clientUrl() || '/');
        return;
    }
    await camps.recordClick(sendId).catch(() => undefined);
    res.redirect(302, url);
};
