import { api, apiResponse, patch, post } from '@/shared/api/client';
import type { Account } from '@/shared/domain/types';

export function fetchCurrentAccount(signal?: AbortSignal) {
  return api<Account>('/auth/me', { signal });
}

export function loginAccount(payload: { email: string; password: string }) {
  return api<Account>('/auth/login', post(payload));
}

export function logoutAccount() {
  return api<void>('/auth/logout', { method: 'POST' });
}

export function registerAccount(payload: {
  email: string;
  username?: string;
  password: string;
  captcha_token: string;
}) {
  return apiResponse('/auth/register', post(payload));
}

export function activateAccount(token: string) {
  return api<Account>('/auth/activate', post({ token }));
}

export function resendActivationEmail(email: string) {
  return api<void>('/auth/resend', post({ email }));
}

export function confirmEmailChange(token: string) {
  return api<void>('/auth/confirm-email', post({ token }));
}

export function updateUsername(username: string) {
  return api<Account>('/auth/me', patch({ username }));
}

export function requestEmailChange(payload: { email: string; current_password: string }) {
  return api<void>('/auth/email', post(payload));
}

export function updatePassword(payload: { current_password: string; password: string }) {
  return api<void>('/auth/password', post(payload));
}
