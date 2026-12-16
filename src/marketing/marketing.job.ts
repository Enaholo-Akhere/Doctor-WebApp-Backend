import cron from 'node-cron';
import { MARKETING } from 'config/marketing';
import { runMarketingJob } from './campaign.service';
import { winston_logger } from '@utils/logger';

/** Every minute: start campaigns that are due and send the next batch. */
let task: ReturnType<typeof cron.schedule> | null = null;
let running = false;

export const startMarketingJob = () => {
    if (task) return task;
    if (!cron.validate(MARKETING.sendCron())) {
        winston_logger.error('marketing: invalid MARKETING_SEND_CRON, job not scheduled');
        return null;
    }
    task = cron.schedule(
        MARKETING.sendCron(),
        () => {
            if (running) return;
            running = true;
            runMarketingJob()
                .then((r) => (r.sent || r.failed) && winston_logger.info(`marketing: sent ${r.sent}, failed ${r.failed}`))
                .catch((e) => winston_logger.error(`marketing job failed: ${e?.message ?? e}`))
                .finally(() => {
                    running = false;
                });
        },
        { timezone: 'UTC' },
    );
    return task;
};
