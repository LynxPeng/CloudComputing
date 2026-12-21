import type { Role } from '@/shared/domain/types';

type SessionEvent = 'signed-in' | 'signed-out' | 'updated';

function sessionChannelName(portal: Role): string {
  return `traincloud-session-${portal}`;
}

export function broadcastSessionEvent(portal: Role, event: SessionEvent): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(sessionChannelName(portal));
  channel.postMessage(event);
  channel.close();
}

export function subscribeSessionEvents(portal: Role, onEvent: (event: SessionEvent) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(sessionChannelName(portal));
  const listener = (message: MessageEvent) => {
    onEvent(message.data as SessionEvent);
  };
  channel.addEventListener('message', listener);
  return () => {
    channel.removeEventListener('message', listener);
    channel.close();
  };
}
