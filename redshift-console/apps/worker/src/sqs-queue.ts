import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { JobQueue } from '@redshift-console/domain';

/**
 * Amazon SQS dispatch. Messages only carry the operation ID; the database is the source of truth,
 * so duplicate or out-of-order deliveries are harmless (claims are atomic and idempotent).
 * Configure a dead-letter queue (maxReceiveCount) on the queue itself — see infrastructure docs.
 */
export class SqsJobQueue implements JobQueue {
  constructor(
    private readonly client: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async publish(message: { operationId: string; eventId: string; eventType: string }): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
        ...(this.queueUrl.endsWith('.fifo') ? { MessageGroupId: message.operationId, MessageDeduplicationId: message.eventId } : {}),
      }),
    );
  }

  async receive(waitSeconds = 20, max = 10): Promise<Array<{ operationId: string; receiptHandle: string }>> {
    const out = await this.client.send(new ReceiveMessageCommand({ QueueUrl: this.queueUrl, WaitTimeSeconds: waitSeconds, MaxNumberOfMessages: max, VisibilityTimeout: 300 }));
    const messages: Array<{ operationId: string; receiptHandle: string }> = [];
    for (const m of out.Messages ?? []) {
      try {
        const body = JSON.parse(m.Body ?? '{}') as { operationId?: string };
        if (body.operationId && /^[0-9a-f-]{36}$/i.test(body.operationId)) messages.push({ operationId: body.operationId, receiptHandle: m.ReceiptHandle! });
        // Malformed messages are left for the DLQ redrive policy.
      } catch {
        /* ignore malformed */
      }
    }
    return messages;
  }

  async ack(receiptHandle: string): Promise<void> {
    await this.client.send(new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receiptHandle }));
  }
}
