import type { ErrorCode } from './enums';

export interface NormalizedError {
  code: ErrorCode;
  message: string;
  details?: unknown;
  retryable?: boolean;
  provider?: string;
  httpStatus?: number;
}

export const HTTP_STATUS_BY_CODE: Record<ErrorCode, number> = {
  validation_failed: 400,
  not_configured: 400,
  provider_unreachable: 502,
  auth_failed: 401,
  payment_required: 402,
  rate_limited: 429,
  model_not_found: 404,
  context_overflow: 400,
  invalid_output: 422,
  timeout: 504,
  invalid_workflow: 400,
  provider_error: 502,
  cancelled: 409,
  interrupted: 409,
  conflict_stale: 409,
  locked_field: 409,
  not_found: 404,
  internal: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;
  readonly retryable: boolean;
  readonly provider?: string;
  readonly httpStatus: number;

  constructor(
    code: ErrorCode,
    message: string,
    opts: { details?: unknown; retryable?: boolean; provider?: string; httpStatus?: number } = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = opts.details;
    this.retryable = opts.retryable ?? false;
    this.provider = opts.provider;
    this.httpStatus = opts.httpStatus ?? HTTP_STATUS_BY_CODE[code] ?? 500;
  }

  toJSON(): NormalizedError {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
      retryable: this.retryable,
      ...(this.provider ? { provider: this.provider } : {}),
      httpStatus: this.httpStatus,
    };
  }
}

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}

export function toAppError(e: unknown, fallbackMessage = 'Unexpected server error'): AppError {
  if (e instanceof AppError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new AppError('internal', msg || fallbackMessage);
}

export function normalizeError(e: unknown): NormalizedError {
  return toAppError(e).toJSON();
}

export function validationError(message: string, details?: unknown): AppError {
  return new AppError('validation_failed', message, { details });
}

export function notFound(what = 'Resource'): AppError {
  return new AppError('not_found', `${what} not found`);
}
