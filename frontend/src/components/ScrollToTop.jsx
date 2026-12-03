import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

/**
 * Automatically scrolls window (and Lenis smooth scroll if active) to top on route navigation
 */
function ScrollToTop() {
  const { pathname, search } = useLocation();

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.__npLenis && typeof window.__npLenis.scrollTo === 'function') {
      window.__npLenis.scrollTo(0, { immediate: true });
    } else {
      window.scrollTo({
        top: 0,
        left: 0,
        behavior: 'auto'
      });
    }
  }, [pathname, search]);

  return null;
}

export default ScrollToTop;
