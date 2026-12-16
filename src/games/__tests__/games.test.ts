import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Token signing reads its keys and audiences when the modules load, so set them first.
vi.hoisted(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { generateKeyPairSync } = require('crypto');
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    process.env.PRIVATE_KEY = privateKey;
    process.env.PUBLIC_KEY = publicKey;
    process.env.PATIENT_AUD = 'patient-aud';
    process.env.DOCTOR_AUD = 'doctor-aud';
    process.env.ACCESS_TOKEN_EXPIRY = '60m';
    process.env.REFRESH_TOKEN_EXPIRY = '2d';
    process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
});

const googlePayload = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock('google-auth-library', () => ({
    OAuth2Client: class {
        async verifyIdToken() {
            if (!googlePayload.current) throw new Error('bad token');
            return { getPayload: () => googlePayload.current };
        }
    },
}));

import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import User from 'models/UserSchema';
import Doctor from 'models/DoctorSchema';
import GameScore from 'games/gameScore.model';
import { googleLoginService, registerPlayerService } from 'games/playerAuth.service';
import { bestFor, leaderboard, saveScore } from 'games/gameScore.service';
import { saveScoreSchema } from 'games/games.validation';
import { verifyToken } from '@utils/generateTokens';
import { verifyEmailTemplate } from '@utils/message/emailTemplate';

let mongo: MongoMemoryServer;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
    await mongoose.connect(mongo.getUri());
}, 120_000);
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});
afterEach(async () => {
    googlePayload.current = null;
    await Promise.all([User.deleteMany({}), Doctor.deleteMany({}), GameScore.deleteMany({})]);
});

const makeUser = (name: string, email: string) =>
    new User({ name, email, password: 'x', verified: true, photo: { imageUrl: 'u', publicId: 'p' } }).save();

describe('player sign-up', () => {
    it('creates an unverified patient from just a name, email and password', async () => {
        const { data, token, error } = (await registerPlayerService({ name: 'Ada', email: 'Ada@X.com', password: 'password123' })) as any;
        expect(error).toBeUndefined();
        expect(typeof token).toBe('string');
        const saved = await User.findById(data._id);
        expect(saved?.email).toBe('ada@x.com');
        expect(saved?.verified).toBe(false);
        expect(saved?.role).toBe('patient');
        expect(saved?.photo?.imageUrl).toBeTruthy();
    });

    it('points the verification link at the game site when asked', async () => {
        const html = verifyEmailTemplate({ name: 'Ada', email: 'a@x.com', _id: 'abc' }, 'tok', 'http://localhost:5174');
        expect(html).toContain('http://localhost:5174/verify-email?userId=abc&amp;token=tok'.replace('&amp;', '&'));
    });
});

describe('Google sign-in', () => {
    it('creates a verified account on first use and signs it in', async () => {
        googlePayload.current = { email: 'Bola@gmail.com', email_verified: true, name: 'Bola Ade', picture: 'https://pic' };
        const { data, token, created } = await googleLoginService('a'.repeat(30));
        expect(created).toBe(true);
        expect(data?.email).toBe('bola@gmail.com');
        expect((await User.findOne({ email: 'bola@gmail.com' }))?.verified).toBe(true);
        expect(verifyToken(token, 'patient-aud').decoded).toBeTruthy();
    });

    it('signs in an existing account and marks it verified', async () => {
        const user = await new User({ name: 'C', email: 'c@x.com', password: 'x', verified: false, photo: { imageUrl: 'u', publicId: 'p' } }).save();
        googlePayload.current = { email: 'c@x.com', email_verified: true, name: 'C' };
        const { data, created } = await googleLoginService('a'.repeat(30));
        expect(created).toBe(false);
        expect(String(data?._id)).toBe(String(user._id));
        expect((await User.findById(user._id))?.verified).toBe(true);
    });

    it('refuses an unverified Google email and a bad token', async () => {
        googlePayload.current = { email: 'd@x.com', email_verified: false };
        await expect(googleLoginService('a'.repeat(30))).rejects.toMatchObject({ statusCode: 401 });
        googlePayload.current = null;
        await expect(googleLoginService('a'.repeat(30))).rejects.toMatchObject({ statusCode: 401 });
        expect(await User.countDocuments()).toBe(0);
    });
});

describe('scores', () => {
    const valid = (body: Record<string, number>) =>
        saveScoreSchema.safeParse({ params: { game: 'healthy-plate' }, body }).success;

    it('refuses impossible scores', () => {
        expect(valid({ score: 500, caught: 20, junk: 2, bestCombo: 12 })).toBe(true);
        expect(valid({ score: 1001, caught: 20, junk: 0, bestCombo: 20 })).toBe(false);
        expect(valid({ score: 100, caught: 5, junk: 0, bestCombo: 6 })).toBe(false);
        expect(valid({ score: 99999, caught: 500, junk: 0, bestCombo: 10 })).toBe(false);
    });

    it('tracks a best score and a rank', async () => {
        const a = await makeUser('Ada Obi', 'a@x.com');
        const b = await makeUser('Bayo', 'b@x.com');
        await saveScore(String(b._id), 'healthy-plate', { score: 900, caught: 30, junk: 1, bestCombo: 20 });
        const first = await saveScore(String(a._id), 'healthy-plate', { score: 400, caught: 20, junk: 1, bestCombo: 10 });
        expect(first).toMatchObject({ best: 400, rank: 2, isPersonalBest: true });
        const second = await saveScore(String(a._id), 'healthy-plate', { score: 300, caught: 20, junk: 1, bestCombo: 10 });
        expect(second).toMatchObject({ best: 400, isPersonalBest: false });
        expect(await bestFor(String(new mongoose.Types.ObjectId()), 'healthy-plate')).toEqual({ best: 0, rank: null });
    });

    it('lists each player once, by best score, with first names only', async () => {
        const a = await makeUser('Ada Obi', 'a@x.com');
        const b = await makeUser('Bayo', 'b@x.com');
        await saveScore(String(a._id), 'healthy-plate', { score: 400, caught: 20, junk: 0, bestCombo: 10 });
        await saveScore(String(a._id), 'healthy-plate', { score: 700, caught: 20, junk: 0, bestCombo: 10 });
        await saveScore(String(b._id), 'healthy-plate', { score: 500, caught: 20, junk: 0, bestCombo: 10 });
        expect(await leaderboard('healthy-plate')).toEqual([
            { rank: 1, name: 'Ada', score: 700 },
            { rank: 2, name: 'Bayo', score: 500 },
        ]);
    });
});

describe('rate limits behind the Netlify proxy', () => {
    it("counts each player by their own address, so one player can't use up everyone's limit", async () => {
        const http = await import('http');
        const express = (await import('express')).default;
        const { default: gameRoutes } = await import('games/games.routes');
        const { errorHandler } = await import('Middleware/errorHandler');
        const app = express();
        app.set('trust proxy', 1);
        app.use(express.json());
        app.use('/games', gameRoutes);
        app.use(errorHandler);
        const server = http.createServer(app).listen(0);
        const port = (server.address() as { port: number }).port;
        // Through Netlify, the visitor is first and Netlify's server is last.
        const register = (visitor: string) =>
            fetch(`http://127.0.0.1:${port}/games/auth/register`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-forwarded-for': `${visitor}, 3.120.0.9` },
                body: JSON.stringify({}),
            }).then((r) => r.status);
        try {
            const first = [];
            for (let i = 0; i < 6; i++) first.push(await register('41.58.1.1'));
            expect(first).toEqual([400, 400, 400, 400, 400, 429]);
            expect(await register('102.89.2.2')).toBe(400);
        } finally {
            server.close();
        }
    });
});
