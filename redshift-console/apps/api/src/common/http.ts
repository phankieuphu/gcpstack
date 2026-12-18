import { ArgumentsHost, CallHandler, Catch, ExceptionFilter, ExecutionContext, HttpException, Inject, Injectable, NestInterceptor } from '@nestjs/common';
import { ErrorCodes } from '@redshift-console/api-contract';
import { isAwsProviderError } from '@redshift-console/aws-provider';
import { Prisma } from '@redshift-console/database';
import { CursorError, UnsafeSqlInputError } from '@redshift-console/domain';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { map, Observable } from 'rxjs';
import { ZodError, ZodTypeAny, z } from 'zod';
import { Envelope } from './envelope';
import { AppError, badRequest } from './errors';
import { APP_LOGGER, AppLogger } from './logger';

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  req.requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-ID', req.requestId);
  next();
}

export function securityHeadersMiddleware(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  next();
}

export function accessLogMiddleware(logger: AppLogger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = Date.now();
    res.on('finish', () => {
      logger.info({
        msg: 'http.request',
        requestId: req.requestId,
        method: req.method,
        // Paths only: query strings may contain cursors or search terms.
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - started,
        userId: req.principal?.userId,
      });
    });
    next();
  };
}

/** Validates input with a shared contract schema, producing HTTP 400 with field errors. */
export function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value ?? {});
  if (!result.success) throw zodToAppError(result.error);
  return result.data as z.output<S>;
}

export function zodToAppError(err: ZodError): AppError {
  return badRequest(
    'The request is malformed.',
    err.issues.map((i) => ({ field: i.path.join('.') || '(body)', code: i.code.toUpperCase(), message: i.message })),
  );
}

@Injectable()
export class EnvelopeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    return next.handle().pipe(
      map((value) => {
        if (value === undefined || value === null) return value;
        const env = value instanceof Envelope ? value : new Envelope(value);
        const meta: Record<string, string | boolean> = { requestId: req.requestId, timestamp: new Date().toISOString() };
        if (env.meta.nextCursor) meta.nextCursor = env.meta.nextCursor;
        if (env.meta.observedAt) meta.observedAt = env.meta.observedAt;
        if (env.meta.inventoryTruncated) meta.inventoryTruncated = true;
        return { data: env.data, meta };
      }),
    );
  }
}

const AWS_KIND_STATUS: Record<string, [number, string]> = {
  NOT_FOUND: [404, ErrorCodes.NOT_FOUND],
  ACCESS_DENIED: [403, ErrorCodes.AWS_ACCESS_DENIED],
  THROTTLED: [503, ErrorCodes.AWS_THROTTLED],
  CONFLICT: [409, ErrorCodes.CONFLICT],
  VALIDATION: [422, ErrorCodes.VALIDATION_FAILED],
  QUOTA_EXCEEDED: [422, ErrorCodes.POLICY_VIOLATION],
  TIMEOUT: [504, ErrorCodes.AWS_TIMEOUT],
  CREDENTIALS: [502, ErrorCodes.AWS_CREDENTIALS_UNAVAILABLE],
  UNAVAILABLE: [502, ErrorCodes.AWS_DEPENDENCY_FAILURE],
  UNKNOWN: [502, ErrorCodes.AWS_DEPENDENCY_FAILURE],
};

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  constructor(@Inject(APP_LOGGER) private readonly logger: AppLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    const err = this.toAppError(exception, req);
    if (res.headersSent) {
      res.end();
      return;
    }
    for (const [k, v] of Object.entries(err.options.headers ?? {})) res.setHeader(k, v);
    res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        retryable: err.options.retryable ?? (err.status === 429 || err.status >= 502),
        ...(err.options.fieldErrors?.length ? { fieldErrors: err.options.fieldErrors } : {}),
        ...(err.options.operationId ? { operationId: err.options.operationId } : {}),
      },
      meta: { requestId: req.requestId, timestamp: new Date().toISOString() },
    });
  }

  private toAppError(exception: unknown, req: Request): AppError {
    if (exception instanceof AppError) return exception;
    if (exception instanceof ZodError) return zodToAppError(exception);
    if (exception instanceof CursorError) return new AppError(400, ErrorCodes.CURSOR_INVALID, exception.message);
    if (exception instanceof UnsafeSqlInputError) {
      return new AppError(422, ErrorCodes.VALIDATION_FAILED, exception.message, { fieldErrors: [{ field: exception.field, code: 'UNSAFE_VALUE', message: exception.message }] });
    }
    if (isAwsProviderError(exception)) {
      const [status, code] = AWS_KIND_STATUS[exception.kind] ?? [502, ErrorCodes.AWS_DEPENDENCY_FAILURE];
      this.logger.warn({ msg: 'aws.error', requestId: req.requestId, service: exception.service, operation: exception.operation, awsCode: exception.awsCode, awsRequestId: exception.awsRequestId });
      return new AppError(status, code, exception.message, { retryable: exception.retryable });
    }
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') return new AppError(409, ErrorCodes.RESOURCE_EXISTS, 'A record with the same identity already exists.');
      if (exception.code === 'P2025') return new AppError(404, ErrorCodes.NOT_FOUND, 'The requested resource was not found.');
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status === 404) return new AppError(404, ErrorCodes.NOT_FOUND, 'The requested endpoint does not exist.');
      if (status === 413) return new AppError(413, ErrorCodes.REQUEST_INVALID, 'The request body is too large.');
      if (status === 400) return new AppError(400, ErrorCodes.REQUEST_INVALID, 'The request is malformed.');
      return new AppError(status, status === 401 ? ErrorCodes.AUTHENTICATION_REQUIRED : status === 403 ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.INTERNAL_ERROR, exception.message);
    }
    if ((exception as { type?: string })?.type === 'entity.parse.failed') return new AppError(400, ErrorCodes.REQUEST_INVALID, 'The request body is not valid JSON.');
    if ((exception as { type?: string })?.type === 'entity.too.large') return new AppError(413, ErrorCodes.REQUEST_INVALID, 'The request body is too large.');
    this.logger.error({ msg: 'unhandled.error', requestId: req.requestId, error: (exception as Error)?.message, stack: (exception as Error)?.stack?.split('\n').slice(0, 5).join(' | ') });
    return new AppError(500, ErrorCodes.INTERNAL_ERROR, 'An unexpected error occurred.', { retryable: true });
  }
}
