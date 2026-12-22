export class TransientLLMError extends Error {
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, statusCode?: number, cause?: unknown, retryAfterMs?: number) {
    super(message, { cause });
    this.name = 'TransientLLMError';
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
  }
}

export class PermanentLLMError extends Error {
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number, cause?: unknown) {
    super(message, { cause });
    this.name = 'PermanentLLMError';
    this.statusCode = statusCode;
  }
}

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (attempt: number, error: Error, delayMs: number) => void;
}

const TRANSIENT_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

export function isRetryableError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof PermanentLLMError) return false;
  if (error instanceof TransientLLMError) return true;

  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      // Distinguish caller cancellation vs internal fetch timeout if wrapped; caller handles signal check
      return false;
    }
    if (error.name === 'TimeoutError') return true;
    const msg = error.message.toLowerCase();
    if (
      msg.includes('timeout') ||
      msg.includes('timed out') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('etimedout') ||
      msg.includes('epipe') ||
      msg.includes('fetch failed') ||
      msg.includes('socket hang up') ||
      msg.includes('network')
    ) {
      return true;
    }
  }
  return false;
}

export function isTransientHttpStatus(status: number): boolean {
  return TRANSIENT_STATUS_CODES.has(status);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs an async operation with exponential backoff (capped at maxRetries, e.g. 2).
 */
export async function withExponentialBackoff<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions
): Promise<T> {
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 8000;
  const maxRetries = Math.max(0, options.maxRetries);

  let lastError: Error = new Error('Unknown error');

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    try {
      return await operation(attempt);
    } catch (err) {
      if (options.signal?.aborted) {
        throw err;
      }

      lastError = err instanceof Error ? err : new Error(String(err));
      const canRetry = attempt < maxRetries && isRetryableError(err);
      if (!canRetry) {
        throw lastError;
      }

      const expDelay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
      const retryAfter = err instanceof TransientLLMError ? err.retryAfterMs : undefined;
      const statusFloor =
        err instanceof TransientLLMError && err.statusCode === 429 ? 1500 * Math.pow(2, attempt) : 0;
      const jitter = Math.floor(Math.random() * 250);
      const delayMs = Math.max(expDelay, statusFloor, retryAfter ?? 0) + jitter;
      options.onRetry?.(attempt + 1, lastError, delayMs);
      await sleep(delayMs, options.signal);
    }
  }

  throw lastError;
}
