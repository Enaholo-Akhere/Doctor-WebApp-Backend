/**
 * Adds earnings for bookings that were paid before doctor payouts existed.
 * Only run it if those doctors haven't been paid some other way.
 *
 *   npm run backfill-earnings -- --since 2026-11-01            (dry run: shows what it would add)
 *   npm run backfill-earnings -- --since 2026-11-01 --apply    (adds them)
 *
 * Takes paid, not-cancelled bookings created on or after --since that have no
 * earning yet. Booked times are paid out after the usual hold. Bookings without
 * a time (made before scheduling existed) are treated as already consulted, so
 * they go on the next statement. Safe to run twice. Uses MONGO_URI from .env.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import Booking from 'models/BookingSchema';
import Earning from 'models/EarningSchema';
import { availableAtOf, grossCentsOf, splitFee } from 'Services/earningsService';

const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
};

const main = async () => {
    const since = arg('--since');
    const apply = process.argv.includes('--apply');
    if (!since || Number.isNaN(Date.parse(since))) throw new Error('Usage: npm run backfill-earnings -- --since YYYY-MM-DD [--apply]');

    await mongoose.connect(process.env.MONGO_URI as string);
    const known = await Earning.distinct('booking', { type: 'booking' });
    const bookings = await Booking.find({
        isPaid: true,
        status: { $ne: 'cancelled' },
        createdAt: { $gte: new Date(since) },
        _id: { $nin: known },
    }).lean();

    const now = new Date();
    let total = 0;
    for (const b of bookings) {
        const split = splitFee(grossCentsOf(b as never));
        total += split.amountCents;
        const availableAt = availableAtOf(b as never) ?? now;
        console.log(`${b._id}  doctor ${b.doctor}  fee $${(split.grossCents / 100).toFixed(2)}  doctor gets $${(split.amountCents / 100).toFixed(2)}  ready ${availableAt.toISOString()}`);
        if (apply) {
            await Earning.updateOne(
                { booking: b._id, type: 'booking' },
                { $setOnInsert: { doctor: b.doctor, booking: b._id, type: 'booking', ...split, status: 'pending', availableAt, appointmentStart: b.appointmentStart ?? null, note: 'Added by backfill' } },
                { upsert: true }
            );
        }
    }
    console.log(`\n${bookings.length} booking(s), $${(total / 100).toFixed(2)} owed to doctors. ${apply ? 'Added.' : 'Dry run: nothing changed. Add --apply to save.'}`);
};

main()
    .catch((e) => {
        console.error(e.message);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
