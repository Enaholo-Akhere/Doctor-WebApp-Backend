import cron from 'node-cron';
import { PAYOUTS } from 'config/payouts';
import { runPayoutCycle } from 'Services/earningsService';
import { notifyStatementReady } from 'Services/payoutNotifications';
import { winston_logger } from '@utils/logger';

/**
 * Checks every hour whether this month's payout statements are due and makes
 * them if so. Checking hourly (not just once on the day) means a server that
 * was asleep or restarting on the payout day still catches up.
 */
export const runPayoutJobOnce = async (now = new Date()) => {
    const result = await runPayoutCycle(now);
    if (result.ran) {
        winston_logger.info(`payouts: ${result.period} statements made: ${result.statementCount} (${result.totalCents} cents)`);
        for (const id of result.created) await notifyStatementReady(id);
    }
    return result;
};

let task: ReturnType<typeof cron.schedule> | null = null;
let running = false;

export const startPayoutJob = () => {
    if (task) return task;
    if (!cron.validate(PAYOUTS.cycleCron)) {
        winston_logger.error('payouts: invalid PAYOUT_CYCLE_CRON, job not scheduled');
        return null;
    }
    task = cron.schedule(
        PAYOUTS.cycleCron,
        () => {
            if (running) return;
            running = true;
            runPayoutJobOnce()
                .catch((e) => winston_logger.error(`payout cycle failed: ${e?.message ?? e}`))
                .finally(() => {
                    running = false;
                });
        },
        { timezone: 'UTC' }
    );
    // Catch up straight away after a restart on or after the payout day.
    void runPayoutJobOnce().catch((e) => winston_logger.error(`payout cycle failed: ${e?.message ?? e}`));
    return task;
};
