import { useEffect, useRef } from 'react';
import 'altcha';
import 'altcha/i18n/zh-cn';
import type {} from 'altcha/types/react';

export function RegistrationCaptcha({ onToken }: { onToken: (token: string) => void }) {
  const widget = useRef<HTMLElement>(null);

  useEffect(() => {
    const element = widget.current!;
    function changed(event: Event) {
      const { state, payload } = (event as CustomEvent<{ state: string; payload?: string }>).detail;
      onToken(state === 'verified' && payload ? payload : '');
    }
    element.addEventListener('statechange', changed);
    return () => element.removeEventListener('statechange', changed);
  }, [onToken]);

  return (
    <div className="registration-captcha">
      <altcha-widget
        ref={widget}
        language="zh-cn"
        challenge="/api/auth/registration-challenge"
        configuration={JSON.stringify({ humanInteractionSignature: false, hideFooter: true })}
      />
    </div>
  );
}
