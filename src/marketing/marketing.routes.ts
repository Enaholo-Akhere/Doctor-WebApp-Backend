import express from 'express';
import rateLimit from 'express-rate-limit';
import validate from 'DTO_Validations/zod_validate';
import { asyncHandler } from '@utils/asyncHandler';
import { sanitizedUser } from 'Middleware/sanitized';
import { restrict } from 'Middleware/auth';
import * as c from './marketing.controller';
import * as v from './marketing.validation';

/** Admin-only email marketing. Mounted at /admin/marketing. */
export const adminMarketingRoutes = express.Router();
adminMarketingRoutes.use(sanitizedUser, restrict(['admin']));

const a = adminMarketingRoutes;
a.get('/stats', asyncHandler(c.stats));
a.get('/tags', asyncHandler(c.listTags));
a.get('/subscribers', validate(v.listSubscribersSchema), asyncHandler(c.listSubscribers));
a.get('/subscribers/export.csv', validate(v.exportSubscribersSchema), asyncHandler(c.exportSubscribers));
a.post('/subscribers', validate(v.addSubscriberSchema), asyncHandler(c.addSubscriber));
a.post('/subscribers/import', validate(v.importSubscribersSchema), asyncHandler(c.importSubscribers));
a.post('/subscribers/bulk', validate(v.bulkSubscribersSchema), asyncHandler(c.bulkSubscribers));
a.patch('/subscribers/:id', validate(v.updateSubscriberSchema), asyncHandler(c.updateSubscriber));
a.delete('/subscribers/:id', validate(v.idParamSchema), asyncHandler(c.deleteSubscriber));

a.post('/audience', validate(v.audienceSchema), asyncHandler(c.audience));
a.get('/campaigns', validate(v.listCampaignsSchema), asyncHandler(c.listCampaigns));
a.post('/campaigns', validate(v.createCampaignSchema), asyncHandler(c.createCampaign));
a.get('/campaigns/:id', validate(v.idParamSchema), asyncHandler(c.getCampaign));
a.patch('/campaigns/:id', validate(v.updateCampaignSchema), asyncHandler(c.updateCampaign));
a.delete('/campaigns/:id', validate(v.idParamSchema), asyncHandler(c.deleteCampaign));
a.post('/campaigns/:id/duplicate', validate(v.idParamSchema), asyncHandler(c.duplicateCampaign));
a.post('/campaigns/:id/preview', validate(v.previewCampaignSchema), asyncHandler(c.previewCampaign));
a.post('/campaigns/:id/test', validate(v.testCampaignSchema), asyncHandler(c.testCampaign));
a.post('/campaigns/:id/schedule', validate(v.scheduleCampaignSchema), asyncHandler(c.scheduleCampaign));
a.post('/campaigns/:id/cancel', validate(v.idParamSchema), asyncHandler(c.cancelCampaign));
a.get('/campaigns/:id/recipients', validate(v.recipientsSchema), asyncHandler(c.campaignRecipients));
a.get('/campaigns/:id/export.csv', validate(v.idParamSchema), asyncHandler(c.exportCampaign));

/** Public: unsubscribe links and tracking. Mounted at /marketing. */
export const publicMarketingRoutes = express.Router();
const limit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });
// Mail apps' one-click unsubscribe posts a form, not JSON.
publicMarketingRoutes.use(express.urlencoded({ extended: false, limit: '10kb' }));

const p = publicMarketingRoutes;
p.get('/unsubscribe/:token', limit, validate(v.tokenSchema), asyncHandler(c.unsubscribeInfo));
p.post('/unsubscribe/:token', limit, validate(v.unsubscribeSchema), asyncHandler(c.unsubscribe));
p.post('/resubscribe/:token', limit, validate(v.tokenSchema), asyncHandler(c.resubscribe));
p.get('/t/o/:sendId', asyncHandler(c.trackOpen));
p.get('/t/c/:sendId', asyncHandler(c.trackClick));
