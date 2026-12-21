import { useCallback } from 'react';
import { App as AntdApp } from 'antd';

export function useCopyText() {
  const { message } = AntdApp.useApp();
  return useCallback(
    async (text: string, label: string, fallbackMessage = '复制失败') => {
      try {
        await navigator.clipboard.writeText(text);
        message.success(`已复制${label}`);
      } catch {
        message.warning(fallbackMessage);
      }
    },
    [message],
  );
}
