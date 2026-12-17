import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import bookingRoutes from 'Routers/booking';

let server: Server;
let base = '';
beforeAll(async () => {
    const app = express().use(express.json()).use('/bookings', bookingRoutes);
    await new Promise<void>((ok) => {
        server = app.listen(0, () => ok());
    });
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/bookings`;
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

const post = (path: string) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

describe('pausing CareConnect payments', () => {
    it('refuses both checkouts with a clear message while paused, before anything else runs', async () => {
        process.env.BOOKING_PAYMENTS = 'off';
        try {
            for (const path of ['/checkout-session/abc', '/flutterwave/abc']) {
                const res = await post(path);
                expect(res.status).toBe(503);
                expect(await res.json()).toMatchObject({ reason: 'payments-paused' });
            }
            expect(await (await fetch(base + '/payments-status')).json()).toMatchObject({ paused: true });
        } finally {
            process.env.BOOKING_PAYMENTS = 'on';
        }
    });

    it('lets checkouts through when payments are on', async () => {
        expect(await (await fetch(base + '/payments-status')).json()).toMatchObject({ paused: false });
        // No sign-in here, so the next step (sign-in) answers instead of the pause.
        expect((await post('/checkout-session/abc')).status).not.toBe(503);
    });
});
