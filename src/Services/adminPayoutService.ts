import mongoose from 'mongoose';
import Earning from 'models/EarningSchema';
import Payout, { PayoutCycle } from 'models/PayoutSchema';
import Doctor from 'models/DoctorSchema';
import { PAYOUTS } from 'config/payouts';
import { cutoffOf, nextPayoutDate, PayoutError, periodOf } from 'Services/earningsService';
import { maskAccount } from 'Services/payoutAccountService';

/** Platform-wide money picture for the admin Payouts page. */
export const adminPayoutSummary = async (now = new Date()) => {
    const [row] = await Earning.aggregate<{
        gross: number;
        commission: number;
        owedPending: number;
        owedOnStatement: number;
        paid: number;
    }>([
        { $match: { status: { $ne: 'void' } } },
        {
            $group: {
                _id: null,
                gross: { $sum: '$grossCents' },
                commission: { $sum: '$commissionCents' },
                owedPending: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, '$amountCents', 0] } },
                owedOnStatement: { $sum: { $cond: [{ $eq: ['$status', 'in_payout'] }, '$amountCents', 0] } },
                paid: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, '$amountCents', 0] } },
            },
        },
    ]);
    const [due] = await Payout.aggregate<{ n: number; amount: number }>([
        { $match: { status: 'due' } },
        { $group: { _id: null, n: { $sum: 1 }, amount: { $sum: '$amountCents' } } },
    ]);
    const periods = await Payout.distinct('period');
    const lastCycle = await PayoutCycle.findOne().sort({ period: -1 }).lean();
    return {
        currency: PAYOUTS.currency,
        commissionRate: PAYOUTS.commissionRate,
        payoutDay: PAYOUTS.payoutDay,
        holdHours: PAYOUTS.holdHours,
        nextPayoutDate: nextPayoutDate(now),
        currentPeriod: periodOf(now),
        currentCutoff: cutoffOf(periodOf(now)),
        grossCents: row?.gross ?? 0,
        commissionCents: row?.commission ?? 0,
        owedPendingCents: row?.owedPending ?? 0,
        owedOnStatementCents: row?.owedOnStatement ?? 0,
        paidCents: row?.paid ?? 0,
        dueCount: due?.n ?? 0,
        dueCents: due?.amount ?? 0,
        periods: periods.sort().reverse(),
        lastCycle,
    };
};

export const adminListPayouts = async ({ period, status }: { period?: string; status?: string }) => {
    const filter: Record<string, unknown> = {};
    if (period) filter.period = period;
    if (status === 'due' || status === 'paid') filter.status = status;
    const payouts = await Payout.find(filter).sort({ status: 1, amountCents: -1 }).lean();
    const doctors = await Doctor.find({ _id: { $in: payouts.map((p) => p.doctor) } })
        .select('+payoutAccount name email photo specialization deletedAt')
        .lean();
    const byId = new Map(doctors.map((d) => [String(d._id), d]));
    return payouts.map((p) => {
        const d = byId.get(String(p.doctor));
        return {
            ...p,
            doctor: d
                ? { _id: d._id, name: d.name, email: d.email, photo: d.photo, specialization: d.specialization, deleted: Boolean(d.deletedAt) }
                : { _id: p.doctor, name: 'Deleted doctor', email: '', deleted: true },
            account: maskAccount(d?.payoutAccount),
        };
    });
};

export const adminGetPayout = async (id: string) => {
    if (!mongoose.isValidObjectId(id)) throw new PayoutError('Payout not found', 404);
    const payout = await Payout.findById(id).lean();
    if (!payout) throw new PayoutError('Payout not found', 404);
    const [doctor, earnings] = await Promise.all([
        Doctor.findById(payout.doctor).select('+payoutAccount name email photo specialization').lean(),
        Earning.find({ payout: payout._id })
            .sort({ appointmentStart: 1, createdAt: 1 })
            .populate({ path: 'booking', select: 'user appointmentStart', populate: { path: 'user', select: 'name' } })
            .lean(),
    ]);
    return {
        ...payout,
        doctor: doctor ? { _id: doctor._id, name: doctor.name, email: doctor.email, photo: doctor.photo, specialization: doctor.specialization } : null,
        account: maskAccount(doctor?.payoutAccount),
        earnings,
    };
};

const csvCell = (v: unknown) => {
    const s = String(v ?? '');
    // Neutralise spreadsheet formulas and quote everything.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
};

/** One row per statement. Account numbers stay masked: reveal them one at a time when paying. */
export const adminPayoutsCsv = async (period: string) => {
    const rows = await adminListPayouts({ period });
    const header = ['Period', 'Doctor', 'Email', 'Amount (USD)', 'Status', 'Country', 'Currency', 'Bank', 'Account name', 'Account ending', 'Routing / SWIFT', 'Paid at', 'Reference'];
    const lines = rows.map((r) =>
        [
            r.period,
            r.doctor.name,
            r.doctor.email,
            (r.amountCents / 100).toFixed(2),
            r.status,
            r.account?.country,
            r.account?.currency,
            r.account?.bankName,
            r.account?.accountName,
            r.account?.accountLast4 ? `••••${r.account.accountLast4}` : 'missing',
            r.account?.routingCode,
            r.paidAt ? new Date(r.paidAt).toISOString() : '',
            r.reference,
        ]
            .map(csvCell)
            .join(',')
    );
    return [header.map(csvCell).join(','), ...lines].join('\r\n') + '\r\n';
};
