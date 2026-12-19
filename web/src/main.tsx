import React from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntdApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { App } from './App';
import './studio.css';
import './overview.css';

const themeConfig = {
  token: {
    colorPrimary: '#2563eb',
    colorSuccess: '#0d9488',
    colorWarning: '#d97706',
    colorError: '#dc2626',
    colorInfo: '#2563eb',
    colorBgLayout: '#f5f7fa',
    colorBgContainer: '#ffffff',
    colorBorderSecondary: '#e2e8f0',
    colorText: '#0f172a',
    colorTextSecondary: '#475569',
    borderRadius: 8,
    borderRadiusLG: 12,
    fontFamily:
      '"HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", "Inter", system-ui, -apple-system, sans-serif',
    fontFamilyCode: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
  },
  components: {
    Card: {
      borderRadiusLG: 12,
      paddingLG: 20,
    },
    Table: {
      headerBg: '#f8fafc',
      headerColor: '#334155',
      borderColor: '#e2e8f0',
    },
    Tabs: {
      itemSelectedColor: '#2563eb',
      inkBarColor: '#2563eb',
    },
    Button: {
      fontWeight: 550,
    },
  },
};

createRoot(document.getElementById('root')!).render(
  <ConfigProvider locale={zhCN} theme={themeConfig}>
    <AntdApp>
      <App />
    </AntdApp>
  </ConfigProvider>,
);
