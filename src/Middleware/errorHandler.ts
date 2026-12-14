// middlewares/errorHandler.ts
import { Request, Response, NextFunction } from "express";

export const errorHandler = (
    err: any,
    req: Request,
    res: Response,
    next: NextFunction
) => {
    // CORS headers come from the cors() middleware, which allows the real
    // client origins. (This used to overwrite them with localhost:5173, so the
    // browser hid every error message from the deployed site.)
    if (res.headersSent) return next(err);
    // MongoDB Atlas connection error
    if (
        err.name === "MongoServerSelectionError" ||
        err.message === "DB_CONNECTION_FAILED"
    ) {
        res.status(503).json({
            success: false,
            message: "Service temporarily unavailable. Please try again later.",
        });
        return;
    }

    res.status(err.statusCode || 500).json({
        success: false,
        message: err.message || "Internal server error",
    });
};