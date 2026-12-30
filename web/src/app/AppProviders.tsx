import { type ReactNode } from 'react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { ConfigProvider } from 'antd';
import zhCN from 'antd/es/locale/zh_CN';
import { queryClient as defaultQueryClient } from './queryClient';

const themeConfig = {
  token: {
    colorPrimary: '#086AC1',
    colorPrimaryHover: '#0659A3',
    colorPrimaryActive: '#044884',
    colorPrimaryBg: '#E8F4FF',
    colorSuccess: '#08765E',
    colorWarning: '#9A5B06',
    colorError: '#C03244',
    colorInfo: '#086AC1',
    colorLink: '#086AC1',
    colorBgLayout: '#F3F7FB',
    colorBgContainer: '#FFFFFF',
    colorBorder: '#C6D4E1',
    colorBorderSecondary: '#DCE6F0',
    colorTextHeading: '#142D46',
    colorText: '#314A60',
    colorTextSecondary: '#586E82',
    colorTextPlaceholder: '#728799',
    lineHeight: 1.55,
    fontSizeHeading3: 24,
    fontSizeHeading4: 18,
    fontSizeHeading5: 16,
    borderRadiusXS: 4,
    borderRadiusSM: 6,
    borderRadius: 8,
    borderRadiusLG: 12,
    controlHeight: 36,
    motionDurationFast: '0.16s',
    motionDurationMid: '0.22s',
    motionDurationSlow: '0.28s',
    fontFamily: 'var(--font-sans)',
    fontFamilyCode: 'var(--font-sans)',
  },
  components: {
    Card: {
      paddingLG: 22,
      borderRadiusLG: 12,
    },
    Table: {
      headerBg: '#F5F8FC',
      headerColor: '#314A60',
      borderColor: '#E2EBF3',
      rowHoverBg: '#F2F7FC',
    },
    Tabs: {
      itemSelectedColor: '#086AC1',
      inkBarColor: '#29A2FF',
    },
    Segmented: {
      itemSelectedBg: '#FFFFFF',
      trackBg: '#EAF1F8',
      borderRadius: 8,
      borderRadiusSM: 6,
    },
    Input: {
      activeShadow: '0 0 0 3px rgba(8, 106, 193, 0.12)',
      hoverBorderColor: '#6AA7DF',
    },
    Select: {
      optionSelectedBg: '#E8F4FF',
      hoverBorderColor: '#6AA7DF',
    },
    Button: {
      fontWeight: 560,
      primaryShadow: '0 2px 8px rgba(8, 106, 193, 0.22)',
      defaultShadow: '0 1px 2px rgba(20, 45, 70, 0.04)',
      dangerShadow: '0 2px 6px rgba(192, 50, 68, 0.18)',
      defaultHoverBorderColor: '#6AA7DF',
      defaultHoverColor: '#086AC1',
    },
    Modal: {
      borderRadiusLG: 14,
    },
    Dropdown: {
      borderRadiusLG: 10,
    },
  },
};

export function AppProviders({
  children,
  client = defaultQueryClient,
}: {
  children: ReactNode;
  client?: QueryClient;
}) {
  return (
    <QueryClientProvider client={client}>
      <ConfigProvider locale={zhCN} theme={themeConfig}>
        {children}
      </ConfigProvider>
    </QueryClientProvider>
  );
}
