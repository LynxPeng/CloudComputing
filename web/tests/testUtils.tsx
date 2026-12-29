import { App as AntdApp } from 'antd';
import { type ReactElement } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { render, type RenderOptions } from '@testing-library/react';
import { AppProviders } from '@/app/AppProviders';

export function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

export function renderWithProviders(ui: ReactElement, options?: Omit<RenderOptions, 'wrapper'>) {
  const client = createTestQueryClient();
  const result = render(ui, {
    wrapper: ({ children }) => (
      <AppProviders client={client}>
        <AntdApp>{children}</AntdApp>
      </AppProviders>
    ),
    ...options,
  });
  return { ...result, queryClient: client };
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
