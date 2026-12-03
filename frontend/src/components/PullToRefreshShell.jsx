import React, { useState, useRef } from 'react';
import { RefreshCw } from 'lucide-react';
import { queryClient } from '../utils/queryClient';
import { broadcastLiveEvent } from '../utils/liveSync';

const THRESHOLD_PX = 68;
const MAX_PULL_PX = 96;

function hasOpenOverlayOrDrawer() {
  if (typeof document === 'undefined') return false;
  if (document.body?.dataset?.scrollLocked) return true;
  if (document.body?.style?.position === 'fixed') return true;
  return Boolean(
    document.querySelector('[data-vaul-drawer], [role="dialog"]:not(.ai-smart-trigger-btn)')
  );
}

function isInsideNestedScroller(target) {
  let node = target;
  while (node && node !== document.body) {
    if (node instanceof Element) {
      if (node.closest('.np-vaul-drawer, [data-vaul-drawer], .np-embla-viewport, .ai-chat-window')) {
        return true;
      }
      const style = window.getComputedStyle(node);
      const overflowY = style.overflowY;
      if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollTop > 0) {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * Native mobile / PWA Pull-to-Refresh wrapper.
 * Activates only on touch devices when scrolled cleanly to the top.
 */
export default function PullToRefreshShell({ children, disabled = false }) {
  const [pullPx, setPullPx] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const startYRef = useRef(0);
  const startXRef = useRef(0);
  const trackingRef = useRef(false);
  const crossedThresholdRef = useRef(false);

  const handleTouchStart = (e) => {
    if (disabled || isRefreshing) return;
    if (e.touches.length !== 1) return;
    if (typeof window === 'undefined' || window.scrollY > 2) return;
    if (hasOpenOverlayOrDrawer() || isInsideNestedScroller(e.target)) return;

    startYRef.current = e.touches[0].clientY;
    startXRef.current = e.touches[0].clientX;
    trackingRef.current = true;
    crossedThresholdRef.current = false;
  };

  const handleTouchMove = (e) => {
    if (!trackingRef.current || disabled || isRefreshing) return;
    if (e.touches.length !== 1) {
      trackingRef.current = false;
      setPullPx(0);
      return;
    }

    const deltaY = e.touches[0].clientY - startYRef.current;
    const deltaX = e.touches[0].clientX - startXRef.current;

    // Cancel if scrolling up or horizontal swipe (e.g. carousel or table scroll)
    if (deltaY <= 0 || Math.abs(deltaX) > Math.abs(deltaY) * 0.85 || window.scrollY > 2) {
      trackingRef.current = false;
      setPullPx(0);
      return;
    }

    const damped = Math.min(MAX_PULL_PX, Math.round(deltaY * 0.45));
    setPullPx(damped);

    if (damped >= THRESHOLD_PX && !crossedThresholdRef.current) {
      crossedThresholdRef.current = true;
      if (window.triggerHaptic) {
        window.triggerHaptic('selection');
      }
    } else if (damped < THRESHOLD_PX) {
      crossedThresholdRef.current = false;
    }
  };

  const handleTouchEnd = () => {
    if (!trackingRef.current) return;
    trackingRef.current = false;

    if (pullPx >= THRESHOLD_PX && !isRefreshing) {
      setIsRefreshing(true);
      setPullPx(54);
      if (window.triggerHaptic) {
        window.triggerHaptic('medium');
      }

      try {
        queryClient.invalidateQueries();
        broadcastLiveEvent('TAB_FOCUSED_REVALIDATE', { source: 'pull-to-refresh' });
        window.dispatchEvent(new CustomEvent('niyansh:pull-refresh'));
      } catch (_) {}

      window.setTimeout(() => {
        setIsRefreshing(false);
        setPullPx(0);
      }, 720);
    } else {
      setPullPx(0);
    }
  };

  const progress = Math.min(1, pullPx / THRESHOLD_PX);

  return (
    <div
      className="np-ptr-shell"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
    >
      {(pullPx > 8 || isRefreshing) && (
        <div
          className="np-ptr-indicator-wrap"
          style={{
            height: `${Math.max(pullPx, isRefreshing ? 52 : 0)}px`,
            opacity: isRefreshing ? 1 : Math.min(1, progress * 1.15)
          }}
          aria-live="polite"
        >
          <div className="np-ptr-pill">
            <RefreshCw
              size={15}
              className={isRefreshing ? 'animate-spin' : ''}
              style={!isRefreshing ? { transform: `rotate(${Math.round(progress * 260)}deg)` } : undefined}
            />
            <span>
              {isRefreshing
                ? 'Refreshing...'
                : pullPx >= THRESHOLD_PX
                  ? 'Release to refresh'
                  : 'Pull to refresh'}
            </span>
          </div>
        </div>
      )}
      {children}
    </div>
  );
}
