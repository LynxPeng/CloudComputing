import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input } from 'antd';
import { LockOutlined } from '@ant-design/icons';
import { api, ApiError, post } from '../api';
import type { Account, Role } from '../types';
import { accountError, EmailField, NewPasswordFields, UsernameField } from './AccountFields';
const RegistrationCaptcha = lazy(() =>
  import('./RegistrationCaptcha').then(module => ({ default: module.RegistrationCaptcha })),
);

type Mode = 'login' | 'register' | 'activate' | 'confirm-email' | 'sent';
type Values = { email: string; username?: string; password: string };

export function LoginPage({
  portal, notice, onSignedIn, link,
}: {
  portal: Role;
  notice?: string;
  onSignedIn: (account: Account) => void;
  link?: { mode: 'activate' | 'confirm-email'; token: string };
}) {
  const [mode, setMode] = useState<Mode>(link?.mode ?? 'login');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState(notice);
  const [email, setEmail] = useState('');
  const [captcha, setCaptcha] = useState('');
  const [attempt, setAttempt] = useState(0);

  // A mail link can be consumed only once, including under StrictMode effect re-runs.
  const activationStarted = useRef(false);
  useEffect(() => {
    if (mode !== 'activate' || link?.mode !== 'activate') return;
    const token = link.token;
    function activateWhenVisible() {
      if (document.hidden || activationStarted.current) return;
      activationStarted.current = true;
      void api<Account>('/auth/activate', post({ token })).then(created => {
        setEmail(created.email ?? '');
        switchTo('login', '账号已激活，请使用注册时设置的密码登录。');
      }).catch(cause => {
        setError(cause instanceof ApiError && [410, 422].includes(cause.status)
          ? '激活链接无效、已过期或已使用。已激活的账号可直接登录。'
          : '未能确认激活结果，请重新打开邮件链接或尝试登录。');
      });
    }
    document.addEventListener('visibilitychange', activateWhenVisible);
    activateWhenVisible();
    return () => document.removeEventListener('visibilitychange', activateWhenVisible);
  }, [link, mode]);

  const title = {
    login: portal === 'admin' ? '管理员登录' : '大模型训练云工作台',
    register: '注册工作台账号',
    activate: error ? '无法激活账号' : '正在激活账号…',
    'confirm-email': '确认更换登录邮箱',
    sent: '请查收激活邮件',
  }[mode];
  useEffect(() => { document.title = title + ' · TrainCloud'; }, [title]);

  function switchTo(next: Mode, message = '') {
    setError('');
    setInfo(message);
    setCaptcha('');
    setMode(next);
  }

  async function submit(values: Values) {
    setBusy(true);
    setError('');
    setInfo('');
    try {
      if (mode === 'register') {
        await api('/auth/register', post({
          email: values.email, username: values.username || undefined, password: values.password, captcha_token: captcha,
        }));
        setEmail(values.email);
        switchTo('sent');
      } else if (mode === 'confirm-email') {
        await api('/auth/confirm-email', post({ token: link?.token }));
        if (typeof BroadcastChannel !== 'undefined') {
          const channel = new BroadcastChannel('traincloud-session');
          channel.postMessage('signed-out');
          channel.close();
        }
        switchTo('login', '登录邮箱已更新，请使用新邮箱登录。');
      } else {
        const account = await api<Account>('/auth/login', post({ email: values.email, password: values.password }));
        if (account.role !== portal) return setError('账号与当前登录入口不匹配。');
        onSignedIn(account);
      }
    } catch (cause) {
      if (mode === 'register') {
        setCaptcha('');
        setAttempt(n => n + 1);
      }
      if (cause instanceof ApiError && cause.status === 401) {
        setError('邮箱或密码不正确，请核对后重试。');
      } else if (cause instanceof ApiError && cause.status === 403) {
        setError(portal === 'admin' ? '请使用管理员账号登录管理端。' : '请使用普通用户账号登录工作台。');
      } else {
        setError(accountError(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login-stage">
      <section className="login-surface" aria-labelledby="login-title">
        <header className="login-header">
          <h1 id="login-title">
            <img src="/assets/traincloud.svg" alt="TrainCloud" width="247" height="46" />
          </h1>
          <p>{title}</p>
        </header>
        {(error || info) && <Alert type={error ? 'error' : 'info'} showIcon title={error || info} style={{ marginBottom: 20 }} />}
        {mode === 'activate' ? null : mode === 'sent' ? (
          <p className="auth-instruction">激活链接已发送至 <strong>{email}</strong>。请在 30 分钟内点击链接激活账号。超时后需重新注册。</p>
        ) : (
          <Form<Values> key={mode} layout="vertical" size="large" requiredMark={false} disabled={busy}
            onFinish={submit} initialValues={{ email }} autoComplete="on">
            {(mode === 'login' || mode === 'register') && <EmailField login={mode === 'login'} />}
            {mode === 'login' && (
              <Form.Item label="密码" name="password" rules={[{ required: true, message: '请输入密码' }]}>
                <Input.Password prefix={<LockOutlined />} placeholder="请输入密码" autoComplete="current-password" maxLength={128} />
              </Form.Item>
            )}
            {mode === 'register' && (
              <>
                <UsernameField optional />
                <NewPasswordFields label="密码" />
                <Suspense fallback={<p className="auth-instruction">正在加载人机验证…</p>}>
                  <RegistrationCaptcha key={attempt} onToken={setCaptcha} />
                </Suspense>
                <p className="auth-instruction">请在 30 分钟内点击邮件链接激活账号。</p>
              </>
            )}
            {mode === 'confirm-email' && <p className="auth-instruction">确认后所有设备会退出登录。若非本人操作，请直接关闭本页。</p>}
            <Button type="primary" htmlType="submit" loading={busy} disabled={mode === 'register' && !captcha} block>
              {{ login: '登录', register: '发送激活邮件', 'confirm-email': '确认更换' }[mode]}
            </Button>
          </Form>
        )}
        {(mode !== 'activate' || error) && (portal === 'user' || mode !== 'login') && (
          <div className="auth-links">
            {mode === 'login' ? <>还没有账号？<Button type="link" disabled={busy} onClick={() => switchTo('register')}>注册账号</Button></>
              : <Button type="link" disabled={busy} onClick={() => switchTo('login')}>返回登录</Button>}
            {(mode === 'sent' || mode === 'activate') &&
              <Button type="link" disabled={busy} onClick={() => switchTo('register')}>重新注册</Button>}
          </div>
        )}
      </section>
    </main>
  );
}
