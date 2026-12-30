import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input } from 'antd';
import { LockOutlined } from '@ant-design/icons';
import { ApiError } from '@/shared/api/client';
import { useLoginMotion } from '@/shared/lib/motion';
import { broadcastSessionEvent } from '@/shared/lib/sessionChannel';
import type { Account, Role } from '@/shared/domain/types';
import { accountError, EmailField, NewPasswordFields, UsernameField } from '@/shared/ui/AccountFields';
import { activateAccount, confirmEmailChange, loginAccount, registerAccount } from '../api/authApi';
import { readPendingRegistration, savePendingRegistration } from '../model/pendingRegistration';
import { ActivationSent } from './ActivationSent';
import { LoginGridCanvas } from './LoginGridCanvas';

const RegistrationCaptcha = lazy(() =>
  import('./RegistrationCaptcha').then((module) => ({ default: module.RegistrationCaptcha })),
);

type Mode = 'login' | 'register' | 'activate' | 'confirm-email' | 'sent';
type Values = { email: string; username?: string; password: string };

function RegistrationButton({ verified, busy }: { verified: boolean; busy: boolean }) {
  const form = Form.useFormInstance();
  const values = Form.useWatch([], form);
  const [validated, setValidated] = useState<unknown>(null);

  useEffect(() => {
    if (!values || !verified) return;
    let current = true;
    form.validateFields({ validateOnly: true }).then(
      () => {
        if (current) setValidated(values);
      },
      () => {
        if (current) setValidated(null);
      },
    );
    return () => {
      current = false;
    };
  }, [form, values, verified]);

  return (
    <Button
      type="primary"
      htmlType="submit"
      autoInsertSpace={false}
      loading={busy}
      disabled={busy || !verified || !values || validated !== values}
      block
    >
      {busy ? '正在注册…' : '注册'}
    </Button>
  );
}

export function LoginPage({
  portal,
  notice,
  onSignedIn,
  link,
}: {
  portal: Role;
  notice?: string;
  onSignedIn: (account: Account) => void;
  link?: { mode: 'activate' | 'confirm-email'; token: string };
}) {
  const [pending, setPending] = useState(() => (portal === 'user' && !link && !notice ? readPendingRegistration() : null));
  const [mode, setMode] = useState<Mode>(link?.mode ?? (pending ? 'sent' : 'login'));
  const submitting = useRef(false);
  const panel = useLoginMotion();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState(notice);
  const [email, setEmail] = useState(pending?.email ?? '');
  const [captcha, setCaptcha] = useState('');
  const [attempt, setAttempt] = useState(0);

  const activationStarted = useRef(false);
  useEffect(() => {
    if (mode !== 'activate' || link?.mode !== 'activate') return;
    const token = link.token;
    function activateWhenVisible() {
      if (document.hidden || activationStarted.current) return;
      activationStarted.current = true;
      void activateAccount(token)
        .then((created) => {
          savePendingRegistration(null);
          setEmail(created.email);
          switchTo('login', '账号已激活，请使用注册时设置的密码登录。');
        })
        .catch((cause) => {
          setError(
            cause instanceof ApiError && [410, 422].includes(cause.status)
              ? '激活链接无效、已过期或已使用。已激活的账号可直接登录。'
              : '未能确认激活结果，请重新打开邮件链接或尝试登录。',
          );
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
  useEffect(() => {
    document.title = title + ' · TrainCloud';
  }, [title]);

  function switchTo(next: Mode, message = '') {
    setError('');
    setInfo(message);
    setCaptcha('');
    setMode(next);
  }

  async function submit(values: Values) {
    if (submitting.current || (mode === 'register' && !captcha)) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    setInfo('');
    try {
      if (mode === 'register') {
        const response = await registerAccount({
          email: values.email,
          username: values.username || undefined,
          password: values.password,
          captcha_token: captcha,
        });
        const expires = Date.parse(response.headers.get('X-Registration-Expires') ?? '') || Date.now() + 1800000;
        const receipt = { email: values.email, expires, retryAt: Date.now() + 60000, resent: false };
        savePendingRegistration(receipt);
        setPending(receipt);
        setEmail(values.email);
        switchTo('sent');
      } else if (mode === 'confirm-email') {
        await confirmEmailChange(link?.token ?? '');
        broadcastSessionEvent(portal, 'signed-out');
        switchTo('login', '登录邮箱已更新，请使用新邮箱登录。');
      } else {
        const account = await loginAccount({ email: values.email, password: values.password });
        if (account.role !== portal) return setError('账号与当前登录入口不匹配。');
        onSignedIn(account);
      }
    } catch (cause) {
      if (mode === 'register') {
        setCaptcha('');
        setAttempt((n) => n + 1);
      }
      if (mode === 'register' && cause instanceof ApiError && cause.status === 503) {
        setError('注册服务暂不可用，请稍后重试。');
      } else if (cause instanceof ApiError && cause.status === 401) {
        setError('邮箱或密码不正确，请核对后重试。');
      } else if (cause instanceof ApiError && cause.status === 403) {
        setError(portal === 'admin' ? '请使用管理员账号登录管理端。' : '请使用普通用户账号登录工作台。');
      } else {
        setError(accountError(cause));
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <main className="login-stage">
      <LoginGridCanvas />
      <section ref={panel} className="login-surface" aria-labelledby="login-title">
        <div className="login-backdrop" aria-hidden="true" />
        <header className="login-header">
          <h1 id="login-title">
            <img src="/assets/traincloud.svg" alt="TrainCloud" width="247" height="46" />
          </h1>
          <p key={mode}>{title}</p>
        </header>
        {mode !== 'register' && (error || info) && (
          <Alert type={error ? 'error' : 'info'} showIcon title={error || info} style={{ marginBottom: 20 }} />
        )}
        {mode === 'activate' ? null : mode === 'sent' ? (
          pending && (
            <ActivationSent
              initial={pending}
              onLeave={(next) => {
                savePendingRegistration(null);
                if (next === 'register') setEmail('');
                switchTo(next);
              }}
            />
          )
        ) : (
          <Form<Values>
            key={mode}
            layout="vertical"
            size="large"
            requiredMark={false}
            disabled={busy}
            onFinish={submit}
            scrollToFirstError={{ block: 'center', focus: true }}
            initialValues={{ email }}
            autoComplete="on"
          >
            {(mode === 'login' || mode === 'register') && <EmailField login={mode === 'login'} />}
            {mode === 'login' && (
              <Form.Item label="密码" name="password" rules={[{ required: true, message: '请输入密码' }]}>
                <Input.Password
                  prefix={<LockOutlined />}
                  placeholder="请输入密码"
                  autoComplete="current-password"
                  maxLength={128}
                />
              </Form.Item>
            )}
            {mode === 'register' && (
              <>
                <UsernameField optional />
                <NewPasswordFields label="密码" />
                <Suspense fallback={<div className="registration-captcha muted">正在加载人机验证…</div>}>
                  <RegistrationCaptcha key={attempt} onToken={setCaptcha} />
                </Suspense>
                {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
              </>
            )}
            {mode === 'confirm-email' && (
              <p className="auth-instruction">确认后所有设备会退出登录。若非本人操作，请直接关闭本页。</p>
            )}
            {mode === 'register' ? (
              <RegistrationButton verified={!!captcha} busy={busy} />
            ) : (
              <Button type="primary" htmlType="submit" autoInsertSpace={false} loading={busy} disabled={busy} block>
                {mode === 'login' ? '登录' : '确认更换'}
              </Button>
            )}
          </Form>
        )}
        {mode !== 'sent' && (mode !== 'activate' || error) && (portal === 'user' || mode !== 'login') && (
          <div className="auth-links">
            {mode === 'login' ? (
              <>
                还没有账号？
                <Button type="link" disabled={busy} onClick={() => switchTo('register')}>
                  注册账号
                </Button>
              </>
            ) : (
              <Button type="link" disabled={busy} onClick={() => switchTo('login')}>
                返回登录
              </Button>
            )}
            {mode === 'activate' && (
              <Button type="link" disabled={busy} onClick={() => switchTo('register')}>
                重新注册
              </Button>
            )}
          </div>
        )}
      </section>
    </main>
  );
}
