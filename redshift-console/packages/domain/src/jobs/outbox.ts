import type { PrismaClient } from '@redshift-console/database';
import { backoffDelayMs } from '../operations/state';
import { Logger, noopLogger } from './types';

export interface JobQueue {
  /** Publishes a dispatch message. Delivery is at-least-once; consumers must be idempotent. */
  publish(message: { operationId: string; eventId: string; eventType: string }): Promise<void>;
}

/** Used when the worker discovers due jobs by polling the database (local/embedded mode). */
export class PollingOnlyQueue implements JobQueue {
  async publish(): Promise<void> {
    /* the scheduler sweep picks the job up */
  }
}

/**
 * Relays committed outbox events to the queue. Rows are locked with SKIP LOCKED so multiple
 * relays can run concurrently; failed publishes are retried with backoff.
 */
export class OutboxRelay {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly queue: JobQueue,
    private readonly logger: Logger = noopLogger,
  ) {}

  async publishBatch(limit = 50): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string; event_type: string; aggregate_id: string; attempts: number }>>`
        SELECT id, event_type, aggregate_id, attempts FROM outbox_events
         WHERE published_at IS NULL AND available_at <= now()
         ORDER BY available_at
         LIMIT ${limit}
         FOR UPDATE SKIP LOCKED`;
      let published = 0;
      for (const row of rows) {
        try {
          await this.queue.publish({ operationId: row.aggregate_id, eventId: row.id, eventType: row.event_type });
          await tx.outboxEvent.update({ where: { id: row.id }, data: { publishedAt: new Date(), attempts: { increment: 1 } } });
          published++;
        } catch (err) {
          const delay = backoffDelayMs(row.attempts + 1, { baseMs: 2000, capMs: 300_000 });
          await tx.outboxEvent.update({
            where: { id: row.id },
            data: { attempts: { increment: 1 }, lastError: (err as Error).message.slice(0, 500), availableAt: new Date(Date.now() + delay) },
          });
          this.logger.warn({ msg: 'outbox.publish_failed', eventId: row.id, delayMs: delay });
        }
      }
      return published;
    });
  }
}
