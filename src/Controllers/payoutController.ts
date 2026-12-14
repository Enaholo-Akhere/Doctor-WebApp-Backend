import { NextFunction, Request, Response } from 'express';
import { handleError } from '@utils/handledError';
import {
    doctorEarningsCsv,
    doctorEarningsForRange,
    doctorEarningsList,
    doctorEarningsSummary,
    EARNINGS_RANGES,
    EarningsRange,
    doctorPayouts,
    markPayoutPaid,
    PayoutError,
    periodOf,
    runPayoutCycle,
} from 'Services/earningsService';
import { getMyPayoutAccount, maskAccount, PayoutAccountInput, revealPayoutAccount, saveMyPayoutAccount } from 'Services/payoutAccountService';
import { adminGetPayout, adminListPayouts, adminPayoutsCsv, adminPayoutSummary } from 'Services/adminPayoutService';
import { notifyPayoutAccountChanged, notifyPayoutSent, notifyStatementReady } from 'Services/payoutNotifications';
import Payout from 'models/PayoutSchema';
import Doctor from 'models/DoctorSchema';
import { REFUNDS } from 'config/refunds';

const fail = (err: unknown, res: Response, next: NextFunction) => {
    if (err instanceof PayoutError) {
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
            if (!res.headersSent) res.status(200).json({ status: true, data });
        } catch (err) {
            fail(err, res, next);
        }
    };

const me = (res: Response) => String(res.locals.auth.id);

// ── Doctor ────────────────────────────────────────────────────────────

/** GET /doctors/me/earnings/range?range=this_month|last_month|3m|6m|12m|all */
export const myEarningsRange = wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const range = (EARNINGS_RANGES as string[]).includes(String(req.query.range)) ? (req.query.range as EarningsRange) : 'this_month';
    return doctorEarningsForRange(me(res), range);
});

/** GET /doctors/me/earnings/export.csv?range= : the doctor's earnings for a period, as a spreadsheet. */
export const myEarningsCsv = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const range = (EARNINGS_RANGES as string[]).includes(String(req.query.range)) ? (req.query.range as EarningsRange) : 'this_month';
        const csv = await doctorEarningsCsv(me(res), range);
        res.set('Cache-Control', 'no-store');
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="careconnect-earnings-${range}.csv"`);
        res.status(200).send(csv);
    } catch (err) {
        fail(err, res, next);
    }
};

/** PUT /doctors/me/policy-ack { version }: the doctor has read the current cancellation and payout policy. */
export const acknowledgePolicy = wrap(async (req, res) => {
    const version = String(req.body?.version ?? '');
    if (version !== REFUNDS.policyVersion) throw new PayoutError('Please read the latest version of the policy', 409);
    await Doctor.updateOne({ _id: me(res) }, { $set: { policyAcknowledgedVersion: version, policyAcknowledgedAt: new Date() } });
    return { version };
});

/** GET /doctors/me/earnings/summary */
export const myEarningsSummary = wrap(async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return doctorEarningsSummary(me(res));
});

/** GET /doctors/me/earnings?page= */
export const myEarnings = wrap(async (req, res) => doctorEarningsList(me(res), Number(req.query.page) || 1));

/** GET /doctors/me/payouts */
export const myPayouts = wrap(async (_req, res) => doctorPayouts(me(res)));

/** GET /doctors/me/payout-account */
export const myPayoutAccount = wrap(async (_req, res) => getMyPayoutAccount(me(res)));

/** PUT /doctors/me/payout-account */
export const updateMyPayoutAccount = wrap(async (req, res) => {
    const { account, previous, doctor } = await saveMyPayoutAccount(me(res), req.body as PayoutAccountInput);
    void notifyPayoutAccountChanged({ _id: me(res), ...doctor }, account, Boolean(previous));
    return { account };
});

// ── Admin ─────────────────────────────────────────────────────────────

/** GET /admin/payouts/summary */
export const payoutsSummary = wrap(async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return adminPayoutSummary();
});

/** GET /admin/payouts?period=YYYY-MM&status=due|paid */
export const payoutsList = wrap(async (req) =>
    adminListPayouts({
        period: typeof req.query.period === 'string' && /^\d{4}-\d{2}$/.test(req.query.period) ? req.query.period : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
    })
);

/** GET /admin/payouts/export.csv?period=YYYY-MM */
export const payoutsCsv = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const period = typeof req.query.period === 'string' && /^\d{4}-\d{2}$/.test(req.query.period) ? req.query.period : periodOf(new Date());
        const csv = await adminPayoutsCsv(period);
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="careconnect-payouts-${period}.csv"`);
        res.set('Cache-Control', 'no-store');
        res.status(200).send(csv);
    } catch (err) {
        fail(err, res, next);
    }
};

/** GET /admin/payouts/:id */
export const payoutDetail = wrap(async (req) => adminGetPayout(req.params.id));

/** POST /admin/payouts/:id/reveal-account — full bank details for paying (logged). */
export const payoutRevealAccount = wrap(async (req, res) => {
    const payout = await Payout.findById(req.params.id).select('doctor').lean();
    if (!payout) throw new PayoutError('Payout not found', 404);
    res.set('Cache-Control', 'no-store');
    return revealPayoutAccount(String(payout.doctor), me(res));
});

/** PATCH /admin/payouts/:id/paid { reference } */
export const payoutMarkPaid = wrap(async (req, res) => {
    const existing = await Payout.findById(req.params.id).select('doctor').lean();
    if (!existing) throw new PayoutError('Payout not found', 404);
    const doctor = await Doctor.findById(existing.doctor).select('+payoutAccount').lean();
    const snapshot = maskAccount(doctor?.payoutAccount);
    const payout = await markPayoutPaid({
        payoutId: req.params.id,
        adminId: me(res),
        reference: String(req.body.reference),
        accountSnapshot: snapshot
            ? { country: snapshot.country, currency: snapshot.currency, bankName: snapshot.bankName, accountName: snapshot.accountName, accountLast4: snapshot.accountLast4 }
            : undefined,
    });
    void notifyPayoutSent(payout._id);
    return payout;
});

/** POST /admin/payouts/run-cycle — make this month's statements now if the payout day has passed and they don't exist yet. */
export const payoutsRunCycle = wrap(async () => {
    const result = await runPayoutCycle();
    if (!result.ran && result.reason === 'before payout day') {
        throw new PayoutError('Statements are made on the payout day. It hasn’t arrived yet this month.', 409);
    }
    for (const id of result.created) void notifyStatementReady(id);
    return result;
});
