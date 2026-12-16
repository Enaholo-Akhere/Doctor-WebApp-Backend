import mongoose from 'mongoose';
import { GAME_IDS } from 'config/game';

/** One finished round of a game, saved by a signed-in player. */
const GameScoreSchema = new mongoose.Schema(
    {
        user: { type: mongoose.Types.ObjectId, ref: 'User', required: true, index: true },
        game: { type: String, enum: GAME_IDS, required: true },
        score: { type: Number, required: true, min: 0 },
        caught: { type: Number, required: true, min: 0 },
        junk: { type: Number, required: true, min: 0 },
        bestCombo: { type: Number, required: true, min: 0 },
    },
    { timestamps: true },
);

// Leaderboards: best scores for a game, newest first among equals.
GameScoreSchema.index({ game: 1, score: -1, createdAt: -1 });

export default mongoose.model('GameScore', GameScoreSchema);
