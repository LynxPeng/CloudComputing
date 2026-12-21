export type PendingRegistration = {
  email: string;
  expires: number;
  retryAt: number;
  resent: boolean;
};

const STORAGE_KEY = 'traincloud.pendingRegistration';

// Only presentation state lives here. The resend credential is an HttpOnly cookie.
export function readPendingRegistration(): PendingRegistration | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null');
    if (
      typeof value?.email === 'string' &&
      Number.isFinite(value.retryAt) &&
      Number.isFinite(value.expires) &&
      value.expires > Date.now()
    ) {
      return value;
    }
  } catch {
    /* Storage may be disabled. */
  }
  return null;
}

export function savePendingRegistration(pending: PendingRegistration | null) {
  try {
    if (pending) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* The current page still works without storage. */
  }
}
