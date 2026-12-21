import { useState } from 'react';
import { Alert, Button, Form, Input, Tabs } from 'antd';
import { LockOutlined } from '@ant-design/icons';
import { ApiError } from '@/shared/api/client';
import type { Account } from '@/shared/domain/types';
import { accountError, EmailField, NewPasswordFields, UsernameField } from '@/shared/ui/AccountFields';
import { requestEmailChange, updatePassword, updateUsername } from '../api/authApi';

type Section = 'username' | 'email' | 'password';
type Values = { username: string; email: string; current_password: string; password: string };

export function ProfilePage({
  account,
  onUpdate,
  onSignedOut,
}: {
  account: Account;
  onUpdate: (account: Account) => void;
  onSignedOut: (message: string) => void;
}) {
  const [section, setSection] = useState<Section>('username');
  const [form] = Form.useForm<Values>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function save({ username, email, current_password, password }: Values) {
    setBusy(true);
    setNotice('');
    setError('');
    try {
      if (section === 'username') {
        const updated = await updateUsername(username);
        form.setFieldValue('username', updated.username);
        onUpdate(updated);
        setNotice('用户名已更新。');
      } else if (section === 'email') {
        await requestEmailChange({ email, current_password });
        form.resetFields();
        setNotice('确认链接已发送至 ' + email + '，请在 30 分钟内打开。确认前仍使用原邮箱登录。');
      } else {
        await updatePassword({ current_password, password });
        onSignedOut('密码已更新，请重新登录。');
      }
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        onSignedOut('登录会话已失效，请重新登录。');
      } else {
        setError(accountError(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="profile-page">
      <h1>个人资料</h1>
      <p>
        登录邮箱{'\u3000'}
        {account.email ?? '待绑定'}
      </p>
      <Tabs
        activeKey={section}
        items={[
          { key: 'username', label: '用户名', disabled: busy },
          { key: 'email', label: '更换邮箱', disabled: busy },
          { key: 'password', label: '修改密码', disabled: busy },
        ]}
        onChange={(key) => {
          form.resetFields();
          setSection(key as Section);
          setNotice('');
          setError('');
        }}
      />
      {(notice || error) && <Alert type={error ? 'error' : 'success'} showIcon title={error || notice} />}
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        disabled={busy}
        initialValues={{ username: account.username }}
        preserve={false}
        onFinish={save}
      >
        {section === 'username' && <UsernameField />}
        {section === 'email' && <EmailField label="新邮箱" />}
        {section !== 'username' && (
          <Form.Item label="当前密码" name="current_password" rules={[{ required: true, message: '请输入当前密码' }]}>
            <Input.Password autoComplete="current-password" placeholder="验证当前登录密码" prefix={<LockOutlined />} />
          </Form.Item>
        )}
        {section === 'password' && <NewPasswordFields />}
        <Button type="primary" htmlType="submit" loading={busy}>
          {{ username: '保存用户名', email: '发送确认邮件', password: '修改密码并退出登录' }[section]}
        </Button>
      </Form>
    </main>
  );
}
