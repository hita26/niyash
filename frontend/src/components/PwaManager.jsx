import React, { useEffect, useState } from 'react';
import { registerSW } from 'virtual:pwa-register';
import { WifiOff, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

/**
 * Manages Workbox PWA Service Worker registration, instant cache updates,
 * and a native app-style network offline/online banner on mobile & desktop.
 */
export default function PwaManager() {
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleOnline = () => {
      setIsOffline(false);
      toast.success('Back online', {
        description: 'Live catalog & wholesale sync restored',
        duration: 2400
      });
    };

    const handleOffline = () => {
      setIsOffline(true);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    let updateTimerId = null;
    if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
      const updateSW = registerSW({
        immediate: true,
        onRegisteredSW(_swUrl, registration) {
          if (registration) {
            updateTimerId = window.setInterval(() => {
              if (navigator.onLine) {
                registration.update().catch(() => {});
              }
            }, 30 * 60 * 1000);
          }
        },
        onNeedRefresh() {
          toast('New app version ready', {
            description: 'Tap Reload for the latest medicines & features',
            duration: 12000,
            action: {
              label: 'Reload',
              onClick: () => updateSW(true)
            }
          });
        }
      });
    }

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (updateTimerId) window.clearInterval(updateTimerId);
    };
  }, []);

  if (!isOffline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="np-offline-banner"
    >
      <WifiOff size={14} />
      <span>Offline Mode — Showing cached screens</span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="np-offline-retry-btn"
      >
        <RefreshCw size={12} /> Retry
      </button>
    </div>
  );
}
