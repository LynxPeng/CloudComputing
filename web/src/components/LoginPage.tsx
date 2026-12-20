import React, { useState } from 'react';
import { Alert, Button, Form, Input } from 'antd';
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { api, ApiError, post } from '../api';
import type { Account } from '../types';

type LoginValues = {
  username: string;
  password: string;
};

export function LoginPage({
  notice,
  onSignedIn,
}: {
  notice?: string;
  onSignedIn: (account: Account) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const message = error ?? notice;

  async function handleFinish(values: LoginValues) {
    const trimmed = values.username.trim();
    if (!trimmed || !values.password) {
      setError('请输入用户名和密码。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const account = await api<Account>(
        '/auth/login',
        post({ username: trimmed, password: values.password }),
      );
      onSignedIn(account);
    } catch (cause) {
      if (cause instanceof ApiError) {
        if (cause.status === 401) {
          setError('用户名或密码不正确，请核对后重试。');
        } else if (cause.status === 429) {
          setError('登录尝试过于频繁，请稍后再试。');
        } else if (cause.status === 422) {
          setError('用户名或密码格式不正确，请检查输入。');
        } else {
          setError(cause.message);
        }
      } else {
        setError('无法连接到服务，请稍后重试。');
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
          <p>大模型训练云工作台</p>
        </header>
        {message && (
          <Alert
            type={error ? 'error' : 'info'}
            showIcon
            title={message}
            style={{ marginBottom: 20 }}
          />
        )}
        <Form<LoginValues>
          layout="vertical"
          size="large"
          requiredMark={false}
          onFinish={handleFinish}
          autoComplete="on"
        >
          <Form.Item
            label="用户名"
            name="username"
            validateFirst
            rules={[
              { required: true, whitespace: true, message: '请输入用户名' },
              {
                transform: (value: string) => value.trim(),
                min: 3, max: 64, message: '用户名长度为 3 至 64 个字符',
              },
            ]}
          >
            <Input
              prefix={<UserOutlined aria-hidden="true" />}
              placeholder="请输入用户名"
              autoComplete="username"
              autoFocus={window.matchMedia('(pointer: fine)').matches}
              disabled={busy}
            />
          </Form.Item>

          <Form.Item
            label="密码"
            name="password"
            rules={[{ required: true, message: '请输入密码' }]}
            style={{ marginBottom: 32 }}
          >
            <Input.Password
              prefix={<LockOutlined aria-hidden="true" />}
              placeholder="请输入密码"
              autoComplete="current-password"
              maxLength={128}
              disabled={busy}
            />
          </Form.Item>

          <Form.Item style={{ marginBottom: 0 }}>
            <Button type="primary" htmlType="submit" loading={busy} block>
              {busy ? '正在登录…' : '登录'}
            </Button>
          </Form.Item>
        </Form>
      </section>
    </main>
  );
}
