import { Form, Input } from 'antd';
import { LockOutlined, MailOutlined, UserOutlined } from '@ant-design/icons';
import { ApiError } from '@/shared/api/client';
import { USERNAME_PATTERN, USERNAME_RULE_MESSAGE } from '@/shared/domain/validation';

export function EmailField({ label = '邮箱', login = false }: { label?: string; login?: boolean }) {
  return (
    <Form.Item
      label={label}
      name="email"
      validateFirst
      normalize={(v: string) => v.trim()}
      rules={[
        { required: true, message: '请输入邮箱' },
        { type: 'email', max: 254, message: '请输入有效的邮箱地址' },
      ]}
    >
      <Input
        prefix={<MailOutlined />}
        type="email"
        autoComplete={login ? 'username' : 'email'}
        placeholder="请输入邮箱地址"
        maxLength={254}
      />
    </Form.Item>
  );
}

export function UsernameField({ optional = false }: { optional?: boolean }) {
  return (
    <Form.Item
      label={optional ? '用户名（选填）' : '用户名'}
      name="username"
      validateFirst
      normalize={(v: string) => v.trim()}
      rules={[
        { required: !optional, message: '请输入用户名' },
        { pattern: USERNAME_PATTERN, message: USERNAME_RULE_MESSAGE },
      ]}
    >
      <Input
        prefix={<UserOutlined />}
        autoComplete="username"
        maxLength={64}
        placeholder={optional ? '留空将自动生成' : '请输入用户名'}
      />
    </Form.Item>
  );
}

export function NewPasswordFields({ label = '新密码' }: { label?: string }) {
  return (
    <>
      <Form.Item
        name="password"
        label={label}
        validateFirst
        rules={[
          { required: true, message: '请输入' + label },
          { min: 9, max: 128, message: '密码长度须为 9 至 128 个字符' },
        ]}
      >
        <Input.Password prefix={<LockOutlined />} autoComplete="new-password" placeholder="9 至 128 个字符" maxLength={128} />
      </Form.Item>
      <Form.Item
        name="confirm"
        label="确认密码"
        dependencies={['password']}
        validateFirst
        rules={[
          { required: true, message: '请再次输入' + label },
          ({ getFieldValue }) => ({
            validator: (_, value) =>
              value === getFieldValue('password')
                ? Promise.resolve()
                : Promise.reject(new Error('两次输入的密码不一致')),
          }),
        ]}
      >
        <Input.Password
          prefix={<LockOutlined />}
          autoComplete="new-password"
          placeholder={'再次输入' + label}
          maxLength={128}
        />
      </Form.Item>
    </>
  );
}

export function accountError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 400) return '人机验证未通过，请重新验证。';
    if (error.status === 409) return '邮箱或用户名已被使用或正在等待激活，请检查邮箱或换一个再试。';
    if (error.status === 410) return '链接已过期或已使用，请重新申请。';
    if (error.status === 422) {
      return error.message === 'Incorrect current password' ? '当前密码不正确。' : '请检查输入的格式和长度。';
    }
    if (error.status === 429) return '操作过于频繁，请稍后再试。';
    if (error.status === 503) return '邮件或验证服务暂不可用，请稍后再试。';
  }
  return '暂时无法完成操作，请稍后重试。';
}
