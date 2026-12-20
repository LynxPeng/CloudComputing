import { resolvePage } from './portal';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string, readonly retryAfter = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export async function apiResponse(path: string, options?: RequestInit): Promise<Response> {
  const headers = new Headers(options?.headers);
  headers.set('X-TrainCloud-Request', '1');
  headers.set('X-TrainCloud-Portal', resolvePage(window.location.pathname).portal);

  const response = await fetch('/api' + path, {
    credentials: 'same-origin',
    ...options,
    headers,
  });

  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const detail = data?.detail;
    const message =
      typeof detail === 'string'
        ? detail
        : Array.isArray(detail)
          ? detail
              .map((item) =>
                [item.loc?.filter((part: unknown) => part !== 'body').join('.'), item.msg].filter(Boolean).join(' · '),
              )
              .join(' / ')
          : detail
            ? JSON.stringify(detail)
            : `请求失败 (${response.status})`;
    throw new ApiError(response.status, message, Number(response.headers.get('Retry-After')) || 0);
  }

  return response;
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await apiResponse(path, options);
  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

export function post(data: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  };
}
