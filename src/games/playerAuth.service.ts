import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import User from 'models/UserSchema';
import Doctor from 'models/DoctorSchema';
import { appError } from '@utils/appError';
import { GAME } from 'config/game';
import { issueSession, registerService } from 'Services/authService';
import { UserSchemaInterface } from 'types';

/**
 * A game player's sign-up: name, email and password only. They become a
 * normal, unverified patient account, so the same login works on the main site.
 */
export const registerPlayerService = async ({ name, email, password }: { name: string; email: string; password: string }) =>
    registerService({
        name,
        email: email.toLowerCase(),
        password,
        role: 'patient',
        photo: GAME.defaultPhoto,
    } as unknown as UserSchemaInterface);

const googleClient = new OAuth2Client();

/** Checks a "Sign in with Google" ID token and returns the Google profile it vouches for. */
export const verifyGoogleCredential = async (credential: string) => {
    const audience = GAME.googleClientId();
    if (!audience) throw appError({ message: 'Google sign-in is not set up yet', statusCode: 503 });

    let payload;
    try {
        const ticket = await googleClient.verifyIdToken({ idToken: credential, audience });
        payload = ticket.getPayload();
    } catch {
        throw appError({ message: 'Google sign-in failed. Please try again.', statusCode: 401 });
    }

    if (!payload?.email || !payload.email_verified) {
        throw appError({ message: 'Your Google account has no verified email', statusCode: 401 });
    }
    return { email: payload.email.toLowerCase(), name: payload.name || payload.email.split('@')[0], picture: payload.picture };
};

/**
 * Signs a player in with Google, creating their account on first use.
 * Google has already proved they own the email, so the account counts as verified.
 */
export const googleLoginService = async (credential: string) => {
    const profile = await verifyGoogleCredential(credential);

    const [patient, doctor] = await Promise.all([User.findOne({ email: profile.email }), Doctor.findOne({ email: profile.email })]);
    const existing = patient || doctor;

    if (existing) {
        if (existing.deletedAt) throw appError({ message: 'This account has been deactivated', statusCode: 403 });
        if (!existing.verified) {
            if (doctor) await Doctor.updateOne({ _id: existing._id }, { verified: true });
            else await User.updateOne({ _id: existing._id }, { verified: true });
        }
        return { ...(await issueSession(String(existing._id), Boolean(doctor))), created: false };
    }

    // They sign in with Google, never with this password; it only fills the required field.
    const password = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    const account = await new User({
        name: profile.name.slice(0, 40),
        email: profile.email,
        password,
        role: 'patient',
        verified: true,
        photo: profile.picture ? { imageUrl: profile.picture, publicId: 'google' } : GAME.defaultPhoto,
    }).save();

    return { ...(await issueSession(String(account._id), false)), created: true };
};
