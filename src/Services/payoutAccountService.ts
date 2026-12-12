import Doctor from 'models/DoctorSchema';
import { decryptField, encryptField, isFieldCryptoConfigured } from '@utils/fieldCrypto';
import { PayoutError } from 'Services/earningsService';
import { winston_logger } from '@utils/logger';

/**
 * A doctor's bank details for monthly payouts. The account number is encrypted
 * at rest and only ever shown masked, except to an admin who explicitly reveals
 * it to make a payment (logged).
 */

export interface PayoutAccountInput {
    country: string;
    currency: string;
    bankName: string;
    accountName: string;
    accountNumber: string;
    routingCode?: string;
}

type Stored = {
    country?: string;
    currency?: string;
    bankName?: string;
    accountName?: string;
    accountNumberEnc?: string;
    accountLast4?: string;
    routingCode?: string;
    updatedAt?: Date;
};

export const maskAccount = (a?: Stored | null) =>
    a?.accountNumberEnc
        ? {
              country: a.country,
              currency: a.currency,
              bankName: a.bankName,
              accountName: a.accountName,
              accountLast4: a.accountLast4,
              routingCode: a.routingCode,
              updatedAt: a.updatedAt,
          }
        : null;

const loadDoctor = async (doctorId: string) => {
    const doctor = await Doctor.findById(doctorId).select('+payoutAccount name email');
    if (!doctor) throw new PayoutError('Doctor not found', 404);
    return doctor;
};

export const getMyPayoutAccount = async (doctorId: string) => {
    const doctor = await loadDoctor(doctorId);
    return { account: maskAccount(doctor.payoutAccount as Stored), canSave: isFieldCryptoConfigured() };
};

export const saveMyPayoutAccount = async (doctorId: string, input: PayoutAccountInput, now = new Date()) => {
    if (!isFieldCryptoConfigured()) {
        winston_logger.error('payouts: PAYOUT_ENCRYPTION_KEY is not set; refusing to store bank details');
        throw new PayoutError('Payout details can’t be saved right now. Please try again later.', 503);
    }
    const number = input.accountNumber.replace(/[\s-]/g, '').toUpperCase();
    const doctor = await loadDoctor(doctorId);
    const previous = maskAccount(doctor.payoutAccount as Stored);
    const account: Stored = {
        country: input.country.toUpperCase(),
        currency: input.currency.toUpperCase(),
        bankName: input.bankName.trim(),
        accountName: input.accountName.trim(),
        accountNumberEnc: encryptField(number),
        accountLast4: number.slice(-4),
        routingCode: input.routingCode?.trim() || undefined,
        updatedAt: now,
    };
    await Doctor.updateOne({ _id: doctor._id }, { $set: { payoutAccount: account } });
    return { account: maskAccount(account), previous, doctor: { name: doctor.name, email: doctor.email } };
};

/** Full details for an admin who is about to pay. Logged for audit. */
export const revealPayoutAccount = async (doctorId: string, adminId: string) => {
    const doctor = await loadDoctor(doctorId);
    const a = doctor.payoutAccount as Stored | undefined;
    if (!a?.accountNumberEnc) throw new PayoutError('This doctor has not added payout details yet', 404);
    winston_logger.info(`payouts: admin ${adminId} revealed payout account of doctor ${doctorId}`);
    return { ...maskAccount(a), accountNumber: decryptField(a.accountNumberEnc) };
};
