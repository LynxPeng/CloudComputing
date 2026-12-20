import React, { useEffect, useRef, useState } from 'react';
import { Alert, Button } from 'antd';
import { CheckCircleFilled } from '@ant-design/icons';
import { api, ApiError, post } from '../api';
import { accountError } from './AccountFields';

type Pending = { email: string; expires: number; retryAt: number; resent: boolean };
const storageKey = 'traincloud.pendingRegistration';

// Only presentation state lives here. The resend credential is an HttpOnly cookie.
export function readPending(): Pending | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (typeof value?.email === 'string' && Number.isFinite(value.retryAt)
        && Number.isFinite(value.expires) && value.expires > Date.now()) return value;
  } catch { /* Storage may be disabled. */ }
  return null;
}

export function savePending(pending: Pending | null) {
  try {
    if (pending) sessionStorage.setItem(storageKey, JSON.stringify(pending));
    else sessionStorage.removeItem(storageKey);
  } catch { /* The current page still works without storage. */ }
}

export function ActivationSent({ initial, onLeave }: {
  initial: Pending;
  onLeave: (mode: 'login' | 'register') => void;
}) {
  const [pending, setPending] = useState(initial);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const { email, expires, retryAt, resent } = pending;
  const expired = now >= expires;
  const remaining = Math.max(0, Math.ceil((retryAt - now) / 1000));

  useEffect(() => {
    if (expired || invalid) {
      savePending(null);
      return;
    }
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [expired, invalid]);

  function cooldown(seconds: number, success: boolean) {
    const time = Date.now();
    const next = { ...pending, retryAt: time + seconds * 1000, resent: success || resent };
    savePending(next);
    setPending(next);
    setNow(time);
  }

  async function resend() {
    if (inFlight.current || invalid || Date.now() < retryAt || Date.now() >= expires) return;
    inFlight.current = true;
    setSending(true);
    setError('');
    try {
      await api('/auth/resend', post({ email }));
      cooldown(60, true);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 410) {
        setInvalid(true);
        setError('注册申请或重发凭据已失效。已激活的账号可直接登录。');
      } else if (cause instanceof ApiError && cause.status === 429) {
        cooldown(cause.retryAfter || 60, false);
        setError('发送次数过多，请等倒计时结束后再试。');
      } else {
        setError(cause instanceof ApiError && cause.status === 503
          ? '重新发送失败，原链接仍然有效，请稍后重试。' : accountError(cause));
      }
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  return (
    <div className="activation-sent">
      {!expired && !invalid && <>
        <div role="status" className="auth-instruction" style={{ textAlign: 'center' }}>
          <CheckCircleFilled style={{ color: 'var(--teal)', fontSize: 36, marginBottom: 12 }} />
          <div>{resent ? '已重新发送至' : '激活邮件已发送至'}</div>
          <strong>{email}</strong>
        </div>
        <p className="auth-instruction" style={{ marginBottom: 20 }}>
          请在 {new Date(expires).toLocaleTimeString('zh-CN', { hour12: false })} 前点击{resent ? '最新邮件中的' : '邮件中的'}链接激活账号。
          {resent && '旧链接已失效。'}未收到邮件？请检查垃圾邮件。
        </p>
      </>}
      {(expired || error) && <Alert type="error" showIcon style={{ marginBottom: 16 }}
        title={expired ? '注册已超过 30 分钟，请重新注册。' : error} />}
      {!expired && !invalid && <Button block size="large" type="primary" onClick={resend}
        disabled={sending || remaining > 0} loading={sending}
        style={remaining > 0 ? { color: 'var(--ink-secondary)' } : undefined}>
        {sending ? '正在重新发送，请稍候…' : remaining ? `重新发送（${remaining} 秒）` : '重新发送激活邮件'}
      </Button>}
      <div className="auth-links">
        <Button type="link" disabled={sending} onClick={() => onLeave('login')}>返回登录</Button>
        <Button type="link" disabled={sending} onClick={() => onLeave('register')}>
          {expired || invalid ? '重新注册' : '更换邮箱'}
        </Button>
      </div>
    </div>
  );
}
