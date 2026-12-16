import mongoose from 'mongoose';
import GameScore from './gameScore.model';
import { GameId } from 'config/game';

export type ScoreInput = { score: number; caught: number; junk: number; bestCombo: number };

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Saves a finished round and returns the player's best and their all-time rank. */
export const saveScore = async (userId: string, game: GameId, input: ScoreInput) => {
    await GameScore.create({ user: userId, game, ...input });
    const best = await bestFor(userId, game);
    return { ...best, isPersonalBest: best.best === input.score };
};

/** A player's best score for a game, and how many players have a higher one. */
export const bestFor = async (userId: string, game: GameId) => {
    const top = await GameScore.findOne({ user: userId, game }).sort({ score: -1 }).select('score').lean();
    const best = top?.score ?? 0;
    const ahead = top
        ? await GameScore.distinct('user', { game, score: { $gt: best } }).then((ids) => ids.length)
        : null;
    return { best, rank: ahead === null ? null : ahead + 1 };
};

/** Each player's best score, highest first. Only first names are shown. */
export const leaderboard = async (game: GameId, period: 'week' | 'all' = 'all', limit = 10) => {
    const match: Record<string, unknown> = { game };
    if (period === 'week') match.createdAt = { $gte: new Date(Date.now() - WEEK_MS) };

    const rows = await GameScore.aggregate<{ _id: mongoose.Types.ObjectId; score: number; name?: string }>([
        { $match: match },
        { $sort: { score: -1, createdAt: 1 } },
        { $group: { _id: '$user', score: { $first: '$score' } } },
        { $sort: { score: -1 } },
        { $limit: limit },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'u', pipeline: [{ $project: { name: 1, deletedAt: 1 } }] } },
        { $unwind: '$u' },
        { $match: { 'u.deletedAt': null } },
        { $project: { score: 1, name: '$u.name' } },
    ]);

    return rows.map((r, i) => ({ rank: i + 1, name: String(r.name ?? 'Player').trim().split(/\s+/)[0], score: r.score }));
};
