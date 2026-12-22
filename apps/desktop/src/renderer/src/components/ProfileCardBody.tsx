import { useLayoutEffect, useRef, type ReactNode } from 'react';

import { stabilizeProfile } from '../lib/profileRows';

export function ProfileCardBody({ children }: { children: ReactNode }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    if (body && content) return stabilizeProfile(body, content, true);
  }, []);

  return (
    <div className="weq-contact-card-body" ref={bodyRef}>
      <div className="weq-contact-card-content" ref={contentRef}>
        {children}
      </div>
    </div>
  );
}
