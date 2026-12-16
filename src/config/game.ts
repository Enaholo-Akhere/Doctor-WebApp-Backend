/**
 * Settings for the Healthy Plate Catcher game (a separate Next.js site in /Game).
 * Players sign up there with just a name, email and password, or with Google.
 */
const dev = process.env.NODE_ENV !== 'production';

export const GAME = {
    /** The game site's origin: its email links and CORS. */
    clientUrl: () =>
        (dev ? process.env.GAME_DEV_CLIENT_URL || 'http://localhost:5174' : process.env.GAME_PROD_CLIENT_URL || '').replace(/\/$/, ''),
    /** The OAuth client the game's "Sign in with Google" button uses. */
    googleClientId: () => process.env.GOOGLE_CLIENT_ID || '',
    /** User.photo is required; players who sign up by email get this one until they upload their own. */
    defaultPhoto: {
        imageUrl: process.env.DEFAULT_AVATAR_URL || 'https://res.cloudinary.com/careconnects/image/upload/default-avatar.png',
        publicId: 'default-avatar',
    },
    /**
     * The highest score a 45-second round can plausibly reach. Anything above
     * it was not played honestly and is refused.
     */
    maxScore: 4000,
    roundSeconds: 45,
} as const;

export const GAME_IDS = ['healthy-plate'] as const;
export type GameId = (typeof GAME_IDS)[number];
