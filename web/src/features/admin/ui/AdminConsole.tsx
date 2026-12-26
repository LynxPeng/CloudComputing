import { useMemo, useState } from 'react';
import { Alert, App as AntdApp, Button, Card, Col, Form, Input, Row, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { CopyOutlined, KeyOutlined, ReloadOutlined, UserAddOutlined, UserOutlined } from '@ant-design/icons';
import { ApiError } from '@/shared/api/client';
import { formatDateTime, shortId, type Account, type AdminUserRow } from '@/shared/domain/types';
import { USERNAME_PATTERN } from '@/shared/domain/validation';
import { useCopyText } from '@/shared/hooks/useCopyText';
import { EmailField } from '@/shared/ui/AccountFields';
import { useAdminUsers, useCreateAdminUser } from '@/shared/api/adminApi';

const { Title, Text } = Typography;

function generateStrongPassword(length = 20): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%^&*-_';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function AdminConsole({
  currentUser,
  onOpenWorkbench,
}: {
  currentUser: Account;
  onOpenWorkbench: () => void;
}) {
  const { message } = AntdApp.useApp();
  const copyText = useCopyText();
  const [form] = Form.useForm<{ username: string; email: string; password: string }>();
  const [search, setSearch] = useState('');
  const [createError, setCreateError] = useState('');
  const [createdNotice, setCreatedNotice] = useState<{ username: string; email: string; password: string } | null>(null);

  const { data: users = [], isLoading, isFetching, error: loadErrObj, refetch } = useAdminUsers();
  const createUser = useCreateAdminUser();

  const loadError = loadErrObj ? (loadErrObj instanceof Error ? loadErrObj.message : String(loadErrObj)) : '';
  const loading = isLoading || isFetching;

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) =>
        u.username.toLowerCase().includes(q) ||
        u.email?.toLowerCase().includes(q) ||
        u.id.toLowerCase().includes(q) ||
        u.role.includes(q),
    );
  }, [users, search]);

  const adminCount = users.filter((u) => u.role === 'admin').length;
  const userCount = users.filter((u) => u.role === 'user').length;

  async function handleCreateUser(values: { username: string; email: string; password: string }) {
    const normalized = values.username.trim().toLowerCase();
    setCreateError('');
    setCreatedNotice(null);
    try {
      const created = await createUser.mutateAsync({
        username: normalized,
        email: values.email,
        password: values.password,
      });
      setCreatedNotice({ username: created.username, email: values.email, password: values.password });
      form.resetFields();
      message.success(`账号 ${created.username} 已创建`);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setCreateError('邮箱或用户名已被使用或正在等待激活。');
      } else {
        setCreateError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }

  const columns: ColumnsType<AdminUserRow> = [
    {
      title: '用户名',
      dataIndex: 'username',
      key: 'username',
      render: (username: string, row) => (
        <Space size={8}>
          <Text strong>{username}</Text>
          {row.id === currentUser.id && <Tag color="default">当前登录</Tag>}
        </Space>
      ),
    },
    {
      title: '登录邮箱',
      dataIndex: 'email',
      render: (email: string | null) => email ?? '待绑定',
    },
    {
      title: '角色',
      dataIndex: 'role',
      key: 'role',
      width: 110,
      render: (role: string) => (role === 'admin' ? <Tag color="blue">管理员</Tag> : <Tag color="default">普通用户</Tag>),
    },
    {
      title: '账号 ID',
      dataIndex: 'id',
      key: 'id',
      render: (id: string) => (
        <Space size={4}>
          <Text code>{shortId(id, 8)}</Text>
          <Button
            type="text"
            size="small"
            icon={<CopyOutlined />}
            aria-label="复制账号 ID"
            onClick={() => void copyText(id, '账号 ID', '复制失败，请手动复制')}
          />
        </Space>
      ),
    },
    {
      title: '创建时间',
      dataIndex: 'created_at',
      key: 'created_at',
      width: 160,
      render: (v: string) => <Text type="secondary">{formatDateTime(v)}</Text>,
    },
  ];

  return (
    <div className="admin-page">
      <div className="admin-header">
        <div>
          <Title level={3} style={{ margin: 0 }}>
            账号管理
          </Title>
        </div>
        <Button onClick={onOpenWorkbench}>前往工作台</Button>
      </div>

      <section className="account-summary" aria-label="账号概况">
        <span>
          全部账号 <strong>{loading || loadError ? '—' : users.length}</strong>
        </span>
        <span>
          管理员 <strong>{loading || loadError ? '—' : adminCount}</strong>
        </span>
        <span>
          普通用户 <strong>{loading || loadError ? '—' : userCount}</strong>
        </span>
      </section>

      <Row gutter={[16, 16]} align="top">
        <Col xs={24} lg={9}>
          <Card title="开通普通用户账号">
            {createError && <Alert type="error" showIcon title={createError} style={{ marginBottom: 16 }} />}

            {createdNotice && (
              <Alert
                type="success"
                showIcon
                title={`账号 ${createdNotice.username} 已开通`}
                description="请及时将初始凭据交付给用户，关闭后将不再显示明文密码。"
                action={
                  <Button
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() =>
                      void copyText(
                        `邮箱: ${createdNotice.email}\n密码: ${createdNotice.password}`,
                        '账号与密码',
                        '复制失败，请手动复制',
                      )
                    }
                  >
                    复制凭据
                  </Button>
                }
                style={{ marginBottom: 16 }}
              />
            )}

            <Form form={form} layout="vertical" requiredMark={false} onFinish={handleCreateUser}>
              <EmailField label="登录邮箱" />
              <Form.Item
                label="用户名"
                name="username"
                extra="3–64 位，小写字母或数字开头，支持字母、数字及 . _ -"
                rules={[
                  { required: true, message: '请输入用户名' },
                  {
                    validator: (_, val) =>
                      !val || USERNAME_PATTERN.test(String(val).trim())
                        ? Promise.resolve()
                        : Promise.reject(new Error('用户名格式不符合要求')),
                  },
                ]}
              >
                <Input
                  prefix={<UserOutlined aria-hidden="true" />}
                  placeholder="例如：researcher01"
                  disabled={createUser.isPending}
                />
              </Form.Item>

              <Form.Item
                label={
                  <div className="label-between" style={{ width: '100%' }}>
                    <span>初始密码（9–128 位）</span>
                    <Button
                      type="link"
                      size="small"
                      icon={<KeyOutlined />}
                      style={{ padding: 0, height: 'auto' }}
                      onClick={() => form.setFieldValue('password', generateStrongPassword(20))}
                    >
                      生成强密码
                    </Button>
                  </div>
                }
                name="password"
                rules={[
                  { required: true, message: '请输入初始密码' },
                  { min: 9, max: 128, message: '密码长度须为 9 至 128 个字符' },
                ]}
              >
                <Input.Password placeholder="至少 9 个字符" disabled={createUser.isPending} />
              </Form.Item>

              <Button type="primary" htmlType="submit" icon={<UserAddOutlined />} loading={createUser.isPending} block>
                创建普通用户
              </Button>
            </Form>
          </Card>
        </Col>

        <Col xs={24} lg={15}>
          <Card
            title="账号列表"
            className="users-panel"
            extra={
              <Space>
                <Input.Search
                  allowClear
                  placeholder="搜索用户名、邮箱或 ID"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label="搜索用户名、邮箱或 ID"
                />
                <Button icon={<ReloadOutlined />} onClick={() => void refetch()} loading={loading}>
                  刷新
                </Button>
              </Space>
            }
          >
            {loadError && <Alert type="error" showIcon title={loadError} style={{ marginBottom: 12 }} />}
            <Table<AdminUserRow>
              scroll={{ x: 780 }}
              rowKey="id"
              columns={columns}
              dataSource={filteredUsers}
              loading={loading}
              size="middle"
              pagination={{ pageSize: 10, hideOnSinglePage: true }}
            />
          </Card>
        </Col>
      </Row>
    </div>
  );
}
