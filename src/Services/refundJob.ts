import cron from 'node-cron';
import { REFUNDS } from 'config/refunds';
import { runRefundJob } from 'Services/refundService';
import { winston_logger } from '@utils/logger';

/** Hourly: resend failed refunds and check on ones the processor is still working on. */
let task: ReturnType<typeof cron.schedule> | null = null;
let running = false;

export const startRefundJob = () => {
    if (task) return task;
    if (!cron.validate(REFUNDS.refundCron)) {
        winston_logger.error('refunds: invalid REFUND_RETRY_CRON, job not scheduled');
        return null;
    }
    task = cron.schedule(
        REFUNDS.refundCron,
        () => {
            if (running) return;
            running = true;
            runRefundJob()
                .then((r) => (r.retried || r.checked) && winston_logger.info(`refunds: retried ${r.retried}, checked ${r.checked}`))
                .catch((e) => winston_logger.error(`refund job failed: ${e?.message ?? e}`))
                .finally(() => {
                    running = false;
                });
        },
        { timezone: 'UTC' }
    );
    return task;
};
