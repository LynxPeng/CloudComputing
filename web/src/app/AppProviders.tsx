import { type ReactNode } from 'react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { App as AntdApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { queryClient as defaultQueryClient } from './queryClient';

const themeConfig = {
  token: {
    colorPrimary: '#086AC1',
    colorPrimaryHover: '#05589F',
    colorPrimaryBg: '#E5F4FF',
    colorSuccess: '#08765E',
    colorWarning: '#875204',
    colorError: '#B62F40',
    colorInfo: '#086AC1',
    colorLink: '#086AC1',
    colorBgLayout: '#F4F8FB',
    colorBgContainer: '#FFFFFF',
    colorBorder: '#758B9E',
    colorBorderSecondary: '#DFE9EF',
    colorTextHeading: '#142D46',
    colorText: '#364F65',
    colorTextSecondary: '#596F82',
    colorTextPlaceholder: '#596F82',
    lineHeight: 1.55,
    fontSizeHeading3: 24,
    fontSizeHeading4: 18,
    fontSizeHeading5: 16,
    borderRadiusXS: 0,
    borderRadiusSM: 0,
    borderRadius: 0,
    borderRadiusLG: 0,
    controlHeight: 36,
    fontFamily: 'var(--font-sans)',
    fontFamilyCode: 'var(--font-sans)',
  },
  components: {
    Card: {
      paddingLG: 20,
    },
    Table: {
      headerBg: '#F4F8FB',
      headerColor: '#364F65',
      borderColor: '#DFE9EF',
    },
    Tabs: {
      itemSelectedColor: '#086AC1',
      inkBarColor: '#29A2FF',
    },
    Segmented: { itemSelectedBg: '#FFFFFF' },
    Input: { activeShadow: 'none' },
    Button: {
      fontWeight: 550,
      primaryShadow: 'none',
      defaultShadow: 'none',
      dangerShadow: 'none',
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
        <AntdApp>{children}</AntdApp>
      </ConfigProvider>
    </QueryClientProvider>
  );
}
