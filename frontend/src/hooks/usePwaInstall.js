import { useState, useEffect, useCallback } from 'react';

let deferredPromptEvent = null;
const listeners = new Set();

function notifyListeners() {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch (_) {}
  });
}

// Capture beforeinstallprompt early at module evaluation so it is never missed
if (typeof window !== 'undefined' && !window.__npInstallHookAttached) {
  window.__npInstallHookAttached = true;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPromptEvent = e;
    notifyListeners();
  });

  window.addEventListener('appinstalled', () => {
    deferredPromptEvent = null;
    try {
      localStorage.setItem('niyansh_pwa_installed', 'true');
    } catch (_) {}
    notifyListeners();
  });
}

export function checkIsStandalone() {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    const pwaParam = params.get('pwa');
    if (pwaParam === '1') {
      sessionStorage.setItem('np_pwa_preview', '1');
      return true;
    }
    if (pwaParam === '0') {
      sessionStorage.removeItem('np_pwa_preview');
    } else if (sessionStorage.getItem('np_pwa_preview') === '1') {
      return true;
    }
  } catch (_) {}

  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: window-controls-overlay)').matches ||
    window.navigator.standalone === true ||
    document.referrer.includes('android-app://')
  );
}

export function checkIsIOS() {
  if (typeof window === 'undefined') return false;
  const ua = (window.navigator.userAgent || '').toLowerCase();
  const isTouchMac = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  return (/iphone|ipad|ipod/.test(ua) || isTouchMac) && !window.MSStream;
}

/**
 * Shared PWA installation hook for Android (beforeinstallprompt) and iOS (Add to Home Screen guide).
 */
export function usePwaInstall() {
  const [isStandalone, setIsStandalone] = useState(checkIsStandalone);
  const [isIOS] = useState(checkIsIOS);
  const [canPromptAndroid, setCanPromptAndroid] = useState(() => Boolean(deferredPromptEvent));
  const [showIOSPrompt, setShowIOSPrompt] = useState(false);

  useEffect(() => {
    const update = () => {
      setCanPromptAndroid(Boolean(deferredPromptEvent));
      setIsStandalone(checkIsStandalone());
    };
    listeners.add(update);

    const mq = window.matchMedia?.('(display-mode: standalone)');
    const onMqChange = () => update();
    if (mq?.addEventListener) {
      mq.addEventListener('change', onMqChange);
    }

    return () => {
      listeners.delete(update);
      if (mq?.removeEventListener) {
        mq.removeEventListener('change', onMqChange);
      }
    };
  }, []);

  const triggerInstall = useCallback(async () => {
    if (typeof window !== 'undefined' && window.triggerHaptic) {
      window.triggerHaptic('medium');
    }

    if (isIOS) {
      setShowIOSPrompt(true);
      return 'ios-guide';
    }

    if (!deferredPromptEvent) {
      return 'unavailable';
    }

    deferredPromptEvent.prompt();
    const { outcome } = await deferredPromptEvent.userChoice;
    deferredPromptEvent = null;
    notifyListeners();
    if (outcome === 'accepted') {
      setIsStandalone(true);
      return 'accepted';
    }
    return 'dismissed';
  }, [isIOS]);

  return {
    isStandalone,
    isIOS,
    canInstall: !isStandalone && (canPromptAndroid || isIOS),
    canPromptAndroid,
    showIOSPrompt,
    setShowIOSPrompt,
    triggerInstall
  };
}
