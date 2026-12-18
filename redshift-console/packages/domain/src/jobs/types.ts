import type { AwsContext, AwsProvider } from '@redshift-console/aws-provider';
import type { OperationType } from '@redshift-console/api-contract';
import type { PrismaClient, ProvisioningJob } from '@redshift-console/database';
import type { FieldCipher } from '../security/crypto';
import type { ProvisioningPolicy } from '../validation/provisioning';

export interface Logger {
  info(event: Record<string, unknown>): void;
  warn(event: Record<string, unknown>): void;
  error(event: Record<string, unknown>): void;
}

export const noopLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export interface JobDeps {
  prisma: PrismaClient;
  provider: AwsProvider;
  cipher: FieldCipher;
  logger?: Logger;
  workerId?: string;
  /** Lock lease per claim. Default 120s. */
  leaseMs?: number;
  /** Maximum steps executed per claim before yielding. Default 20. */
  maxStepsPerRun?: number;
  random?: () => number;
  /** Policy used when the worker re-validates provisioning requests. */
  provisioningPolicy: ProvisioningPolicy;
}

export type StepOutcome =
  | { kind: 'done'; output?: Record<string, unknown>; awsRequestId?: string }
  | { kind: 'skip'; output?: Record<string, unknown>; reason?: string }
  | { kind: 'wait'; delayMs: number; output?: Record<string, unknown>; message?: string }
  | { kind: 'fail'; code: string; message: string; retryable?: boolean; details?: Record<string, unknown> };

export interface CreatedResource {
  type: string;
  name: string;
  arn?: string;
  reused?: boolean;
}

export interface StepContext<I = Record<string, unknown>> {
  job: ProvisioningJob;
  input: I;
  aws: AwsContext;
  deps: JobDeps & { logger: Logger };
  step: { key: string; attempts: number; output: Record<string, unknown> };
  /** Outputs of all steps keyed by step key (checkpoints from earlier runs included). */
  outputs: Record<string, Record<string, unknown>>;
  /** Mutable job result accumulator, persisted with every checkpoint. */
  result: JobResult;
  /** Persists the step output immediately (before any further AWS call). */
  saveOutput(patch: Record<string, unknown>): Promise<void>;
  addCreatedResource(resource: CreatedResource): void;
}

export interface JobResult extends Record<string, unknown> {
  createdResources?: CreatedResource[];
  warnings?: string[];
  retryable?: boolean;
}

export interface StepDefinition<I = Record<string, unknown>> {
  key: string;
  run(ctx: StepContext<I>): Promise<StepOutcome>;
}

export interface JobDefinition<I = Record<string, unknown>> {
  type: OperationType;
  /** Steps are derived from the (immutable) job input so they can be persisted at creation. */
  steps(input: I): StepDefinition<I>[];
  /** Default operation deadline. */
  deadlineMs: number;
  onSucceeded?(ctx: Omit<StepContext<I>, 'step' | 'saveOutput'>): Promise<void>;
  onFailed?(ctx: Omit<StepContext<I>, 'step' | 'saveOutput'>, error: { code: string; message: string }): Promise<void>;
}

export class StepFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'StepFailure';
  }
}
