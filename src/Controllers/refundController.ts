import { NextFunction, Request, Response } from 'express';
import { handleError } from '@utils/handledError';
import {
    adminCancelRefund,
    adminFindBookings,
    adminListRefunds,
    adminRefundBooking,
    adminRefundSummary,
    adminRetryRefund,
    RefundError,
} from 'Services/refundService';
import { addManualFundEntry, fundEntries, fundSummary, FundError } from 'Services/cancellationFundService';
import { getPricingSettings, PricingError, setCancellationFeeRate } from 'Services/pricingService';

const fail = (err: unknown, res: Response, next: NextFunction) => {
    if (err instanceof RefundError || err instanceof FundError || err instanceof PricingError) {
        res.status(err.status).json({ status: false, message: err.message });
        return;
    }
    next(handleError(err as Error));
};

const wrap =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response, next: NextFunction) => {
        try {
            const data = await fn(req, res);
            res.set('Cache-Control', 'no-store');
            if (!res.headersSent) res.status(200).json({ status: true, data });
        } catch (err) {
            fail(err, res, next);
        }
    };

const adminId = (res: Response) => String(res.locals.auth.id);

// ── Refunds ───────────────────────────────────────────────────────────

/** GET /admin/refunds/summary */
export const refundsSummary = wrap(async () => adminRefundSummary());

/** GET /admin/refunds?status=&page= */
export const refundsList = wrap(async (req) => adminListRefunds({ status: req.query.status as string, page: Number(req.query.page) || 1 }));

/** GET /admin/refunds/bookings?q= : paid bookings to refund */
export const refundableBookings = wrap(async (req) => adminFindBookings(String(req.query.q ?? '')));

/** POST /admin/refunds/bookings/:id { percent, note } */
export const refundBooking = wrap(async (req, res) =>
    adminRefundBooking({ bookingId: req.params.id, percent: Number(req.body?.percent), note: String(req.body?.note ?? ''), adminId: adminId(res) })
);

/** POST /admin/refunds/:id/retry */
export const refundRetry = wrap(async (req) => adminRetryRefund(req.params.id));

/** POST /admin/refunds/:id/cancel { note } */
export const refundCancel = wrap(async (req) => adminCancelRefund({ id: req.params.id, note: String(req.body?.note ?? ''), settled: req.body?.settled === true }));

// ── Cancellation fee account ──────────────────────────────────────────

/** GET /admin/cancellation-fund */
export const fundOverview = wrap(async () => fundSummary());

/** GET /admin/cancellation-fund/entries?page=&type= */
export const fundEntryList = wrap(async (req) => fundEntries({ page: Number(req.query.page) || 1, type: req.query.type as string }));

/** POST /admin/cancellation-fund/entries { type: manual|transfer, amountUsd, note } */
export const fundAddEntry = wrap(async (req, res) =>
    addManualFundEntry({
        type: req.body?.type === 'transfer' ? 'transfer' : 'manual',
        amountCents: Math.round(Number(req.body?.amountUsd) * 100),
        note: String(req.body?.note ?? ''),
        adminId: adminId(res),
    })
);

// ── Pricing ───────────────────────────────────────────────────────────

/** GET /admin/pricing */
export const pricingGet = wrap(async () => getPricingSettings());

/** PUT /admin/pricing { cancellationFeePercent } */
export const pricingUpdate = wrap(async (req, res) =>
    setCancellationFeeRate({ rate: Number(req.body?.cancellationFeePercent) / 100, adminId: adminId(res) })
);
