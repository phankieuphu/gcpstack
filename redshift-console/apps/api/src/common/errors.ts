import { ApiFieldError, ErrorCode, ErrorCodes } from '@redshift-console/api-contract';

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | string,
    message: string,
    readonly options: { retryable?: boolean; fieldErrors?: ApiFieldError[]; operationId?: string; headers?: Record<string, string> } = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (message: string, fieldErrors?: ApiFieldError[]) => new AppError(400, ErrorCodes.REQUEST_INVALID, message, { fieldErrors });
export const unauthorized = (message = 'Authentication is required.') => new AppError(401, ErrorCodes.AUTHENTICATION_REQUIRED, message);
export const forbidden = (message = 'You do not have permission to perform this action.', code: string = ErrorCodes.PERMISSION_DENIED) => new AppError(403, code, message);
export const notFound = (message = 'The requested resource was not found or is outside your authorized scope.') => new AppError(404, ErrorCodes.NOT_FOUND, message);
export const conflict = (message: string, code: string = ErrorCodes.CONFLICT, operationId?: string) => new AppError(409, code, message, { operationId });
export const preconditionFailed = (message: string, code: string = ErrorCodes.STALE_CONFIGURATION) => new AppError(412, code, message);
export const unprocessable = (message: string, fieldErrors?: ApiFieldError[], code: string = ErrorCodes.VALIDATION_FAILED) =>
  new AppError(422, code, message, { fieldErrors });
