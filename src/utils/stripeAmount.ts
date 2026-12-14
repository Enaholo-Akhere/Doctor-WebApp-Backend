/**
 * Stripe wants amounts in the currency's smallest unit, and that unit isn't
 * always 1/100. See https://docs.stripe.com/currencies#zero-decimal
 */

/** No minor unit: ¥500 is sent as 500, not 50000. */
const ZERO_DECIMAL = new Set([
    'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

/** Three decimals, and Stripe requires the last digit to be 0. */
const THREE_DECIMAL = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

/** Stripe's largest amount for a single charge, in the smallest unit (8 digits). */
const MAX_UNIT_AMOUNT = 99_999_999;

/** Converts a price in major units (e.g. 49.50) to Stripe's unit_amount. */
export const toStripeUnitAmount = (amount: number, currency: string) => {
    const code = currency.toUpperCase();
    if (ZERO_DECIMAL.has(code)) return Math.ceil(amount);
    if (THREE_DECIMAL.has(code)) return Math.ceil(amount * 100) * 10;
    return Math.ceil(amount * 100);
};

export const fitsStripeLimit = (unitAmount: number) => unitAmount > 0 && unitAmount <= MAX_UNIT_AMOUNT;

/** How many of Stripe's units make one major unit (1 for JPY, 1000 for KWD, else 100). */
export const unitsPerMajor = (currency: string) => {
    const code = currency.toUpperCase();
    if (ZERO_DECIMAL.has(code)) return 1;
    if (THREE_DECIMAL.has(code)) return 1000;
    return 100;
};
