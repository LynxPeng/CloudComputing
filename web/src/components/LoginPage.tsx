import React, { useState } from 'react';
import { Alert, Button, Card, Form, Input, Typography } from 'antd';
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { api, ApiError, post } from '../api';
import type { Account } from '../types';

const { Title, Text } = Typography;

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
  const [error, setError] = useState('');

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
    <div className="login-stage">
      <div className="login-backdrop" aria-hidden="true" />
      <Card className="login-surface" variant="borderless">
        <div className="login-header">
          <div className="login-logo-badge" aria-hidden="true">
            <span className="brand-mark">
              <i />
              <i />
              <i />
            </span>
          </div>
          <Title level={3} style={{ margin: '14px 0 4px', letterSpacing: '-0.025em' }}>
            TrainCloud
          </Title>
          <Text type="secondary">大模型训练云工作台</Text>
        </div>

        {notice && (
          <Alert
            type="info"
            showIcon
            title={notice}
            style={{ marginBottom: 18 }}
          />
        )}

        {error && (
          <Alert
            type="error"
            showIcon
            title={error}
            style={{ marginBottom: 18 }}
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
            rules={[
              { required: true, message: '请输入用户名' },
              { min: 3, max: 64, message: '用户名长度为 3 至 64 个字符' },
            ]}
          >
            <Input
              prefix={<UserOutlined style={{ color: '#94a3b8' }} />}
              placeholder="请输入用户名"
              autoComplete="username"
              autoFocus
              disabled={busy}
            />
          </Form.Item>

          <Form.Item
            label="密码"
            name="password"
            rules={[{ required: true, message: '请输入密码' }]}
            style={{ marginBottom: 24 }}
          >
            <Input.Password
              prefix={<LockOutlined style={{ color: '#94a3b8' }} />}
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
      </Card>
    </div>
  );
}
