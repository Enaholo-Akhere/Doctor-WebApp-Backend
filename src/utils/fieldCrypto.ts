import crypto from 'crypto';

/**
 * Encrypts small sensitive values (doctors' bank account numbers) before they
 * are stored, with AES-256-GCM. The key comes from PAYOUT_ENCRYPTION_KEY:
 * 32 random bytes as base64 or hex. Generate one with
 * `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
 *
 * Without the key nothing can be encrypted or read back, so saving payout
 * details is refused rather than storing them in plain text.
 */

const VERSION = 'v1';

const loadKey = (): Buffer | null => {
    const raw = process.env.PAYOUT_ENCRYPTION_KEY?.trim();
    if (!raw) return null;
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    return key.length === 32 ? key : null;
};

export const isFieldCryptoConfigured = () => loadKey() !== null;

export class FieldCryptoError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'FieldCryptoError';
        Object.setPrototypeOf(this, FieldCryptoError.prototype);
    }
}

export const encryptField = (plain: string): string => {
    const key = loadKey();
    if (!key) throw new FieldCryptoError('PAYOUT_ENCRYPTION_KEY is missing or not 32 bytes');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv.toString('base64'), tag.toString('base64'), data.toString('base64')].join(':');
};

export const decryptField = (stored: string): string => {
    const key = loadKey();
    if (!key) throw new FieldCryptoError('PAYOUT_ENCRYPTION_KEY is missing or not 32 bytes');
    const [version, iv, tag, data] = stored.split(':');
    if (version !== VERSION || !iv || !tag || !data) throw new FieldCryptoError('Unrecognised encrypted value');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
};
