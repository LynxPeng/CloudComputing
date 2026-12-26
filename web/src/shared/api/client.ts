import { resolvePage } from '@/shared/domain/portal';

export class ApiError extends Error {
  readonly status: number;
  readonly retryAfter: number;

  constructor(status: number, message: string, retryAfter = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

type UnauthorizedListener = () => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

export function subscribeUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function notifyUnauthorized() {
  for (const listener of unauthorizedListeners) {
    listener();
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

  return checked(response);
}

async function checked(response: Response) {
  if (!response.ok) {
    if (response.status === 401) {
      notifyUnauthorized();
    }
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

export async function putBinary<T>(path: string, data: Blob, signal: AbortSignal,
  progress: (bytes: number) => void): Promise<T> {
  signal.throwIfAborted();
  const response = await new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('PUT', '/api' + path);
    xhr.setRequestHeader('X-TrainCloud-Request', '1');
    xhr.setRequestHeader('X-TrainCloud-Portal', resolvePage(window.location.pathname).portal);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.timeout = 300000;
    xhr.upload.onprogress = e => progress(e.loaded);
    xhr.onload = () => resolve(new Response(xhr.responseText, {status:xhr.status}));
    xhr.onerror = xhr.ontimeout = () => reject(new Error('网络中断，请检查连接后继续上传'));
    xhr.onabort = () => reject(signal.reason);
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, {once:true});
    xhr.send(data);
  });
  return (await checked(response)).json();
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

export function patch(data: unknown): RequestInit {
  return {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  };
}
