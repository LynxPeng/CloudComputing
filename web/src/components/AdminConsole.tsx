import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Col,
  Form,
  Input,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  CopyOutlined,
  KeyOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  TeamOutlined,
  UserAddOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { api, ApiError, post } from '../api';
import { formatDateTime, shortId, type Account, type AdminUserRow } from '../types';

const { Title, Text } = Typography;
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,63}$/;

function generateStrongPassword(length = 20): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%^&*-_';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}

export function AdminConsole({
  currentUser,
  onOpenWorkbench,
  onUnauthorized,
}: {
  currentUser: Account;
  onOpenWorkbench: () => void;
  onUnauthorized: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<{ username: string; password: string }>();
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');

  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [createdNotice, setCreatedNotice] = useState<{ username: string; password: string } | null>(null);

  async function loadUsers() {
    setLoading(true);
    setLoadError('');
    try {
      const list = await api<AdminUserRow[]>('/admin/users');
      setUsers(list);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        onUnauthorized();
        return;
      }
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadUsers();
  }, []);

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      u => u.username.toLowerCase().includes(q) || u.id.toLowerCase().includes(q) || u.role.includes(q),
    );
  }, [users, search]);

  const adminCount = users.filter(u => u.role === 'admin').length;
  const userCount = users.filter(u => u.role === 'user').length;

  async function handleCreateUser(values: { username: string; password: string }) {
    const normalized = values.username.trim().toLowerCase();
    setCreating(true);
    setCreateError('');
    setCreatedNotice(null);
    try {
      const created = await api<Account>('/admin/users', post({ username: normalized, password: values.password }));
      setCreatedNotice({ username: created.username, password: values.password });
      form.resetFields();
      message.success(`账号 ${created.username} 已创建`);
      await loadUsers();
    } catch (cause) {
      if (cause instanceof ApiError) {
        if (cause.status === 401) {
          onUnauthorized();
          return;
        }
        if (cause.status === 409) {
          setCreateError(`用户名「${normalized}」已被占用，请更换其他用户名。`);
        } else {
          setCreateError(cause.message);
        }
      } else {
        setCreateError(String(cause));
      }
    } finally {
      setCreating(false);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      message.success(`已复制${label}`);
    } catch {
      message.warning('复制失败，请手动复制');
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
      title: '角色',
      dataIndex: 'role',
      key: 'role',
      width: 110,
      render: (role: string) =>
        role === 'admin' ? <Tag color="blue">管理员</Tag> : <Tag color="cyan">普通用户</Tag>,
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
            onClick={() => copyText(id, '账号 ID')}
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
          <Text type="secondary">管理平台账号与普通用户开通，也可随时切换至工作台查看全平台资产与任务。</Text>
        </div>
        <Button onClick={onOpenWorkbench}>前往资产工作台</Button>
      </div>

      <Row gutter={[16, 16]}>
        <Col xs={24} sm={8}>
          <Card>
            <Statistic title="平台账号总数" value={users.length} prefix={<TeamOutlined />} />
          </Card>
        </Col>
        <Col xs={24} sm={8}>
          <Card>
            <Statistic title="管理员账号" value={adminCount} prefix={<SafetyCertificateOutlined />} />
          </Card>
        </Col>
        <Col xs={24} sm={8}>
          <Card>
            <Statistic title="普通用户账号" value={userCount} prefix={<UserOutlined />} />
          </Card>
        </Col>
      </Row>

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
                      copyText(
                        `用户名: ${createdNotice.username}\n密码: ${createdNotice.password}`,
                        '账号与密码',
                      )
                    }
                  >
                    复制凭据
                  </Button>
                }
                style={{ marginBottom: 16 }}
              />
            )}

            <Form
              form={form}
              layout="vertical"
              requiredMark={false}
              onFinish={handleCreateUser}
            >
              <Form.Item
                label="用户名"
                name="username"
                extra="3–64 位，小写字母或数字开头，支持字母、数字及 . _ -"
                rules={[
                  { required: true, message: '请输入用户名' },
                  {
                    validator: (_, val) =>
                      !val || USERNAME_RE.test(String(val).trim().toLowerCase())
                        ? Promise.resolve()
                        : Promise.reject(new Error('用户名格式不符合要求')),
                  },
                ]}
              >
                <Input prefix={<UserOutlined style={{ color: '#94a3b8' }} />} placeholder="例如：researcher01" disabled={creating} />
              </Form.Item>

              <Form.Item
                label={
                  <div className="label-between" style={{ width: '100%' }}>
                    <span>初始密码（15–128 位）</span>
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
                  { min: 15, max: 128, message: '密码长度须为 15 至 128 个字符' },
                ]}
              >
                <Input.Password placeholder="至少 15 个字符" disabled={creating} />
              </Form.Item>

              <Button type="primary" htmlType="submit" icon={<UserAddOutlined />} loading={creating} block>
                创建普通用户
              </Button>
            </Form>
          </Card>
        </Col>

        <Col xs={24} lg={15}>
          <Card
            title={`已开通账号列表（${users.length}）`}
            extra={
              <Space>
                <Input.Search
                  allowClear
                  placeholder="搜索用户名或 ID"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  style={{ width: 200 }}
                />
                <Button icon={<ReloadOutlined />} onClick={() => void loadUsers()} loading={loading}>
                  刷新
                </Button>
              </Space>
            }
          >
            {loadError && <Alert type="error" showIcon title={loadError} style={{ marginBottom: 12 }} />}
            <Table<AdminUserRow>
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
