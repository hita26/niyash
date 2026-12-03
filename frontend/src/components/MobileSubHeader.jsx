import React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChevronLeft, Search, ShoppingBag } from 'lucide-react';

function resolveRouteMeta(pathname) {
  if (pathname.startsWith('/products/')) return { title: 'Medicine Details', fallback: '/products' };
  if (pathname.startsWith('/products')) return { title: 'All Medicines Catalog', fallback: '/' };
  if (pathname.startsWith('/our-products')) return { title: 'Our Exclusive Brands', fallback: '/' };
  if (pathname.startsWith('/companies/')) return { title: 'Manufacturer Catalog', fallback: '/companies' };
  if (pathname.startsWith('/companies')) return { title: 'Pharma Companies', fallback: '/' };
  if (pathname.startsWith('/quick-order') || pathname.startsWith('/order')) return { title: 'Quick Order Pad', fallback: '/dashboard' };
  if (pathname.startsWith('/cart')) return { title: 'Wholesale Cart', fallback: '/products' };
  if (pathname.startsWith('/checkout')) return { title: 'Checkout & Dispatch', fallback: '/cart' };
  if (pathname.startsWith('/order-confirmation')) return { title: 'Order Tracking', fallback: '/dashboard' };
  if (pathname.startsWith('/outstanding') || pathname.startsWith('/ledger')) return { title: 'Outstanding Ledger', fallback: '/dashboard' };
  if (pathname.startsWith('/news') || pathname.startsWith('/schemes')) return { title: 'Trade Schemes & News', fallback: '/' };
  if (pathname.startsWith('/about')) return { title: 'About Niyansh Pharma', fallback: '/' };
  if (pathname.startsWith('/manufacturing')) return { title: 'Manufacturing Services', fallback: '/' };
  if (pathname.startsWith('/partner')) return { title: 'Partner With Us', fallback: '/' };
  if (pathname.startsWith('/supplier')) return { title: 'Supplier Registration', fallback: '/' };
  if (pathname.startsWith('/career')) return { title: 'Careers', fallback: '/' };
  if (pathname.startsWith('/contact')) return { title: 'Contact & Support', fallback: '/' };
  return null;
}

/**
 * Native app-style sub-page top bar shown strictly in installed PWA standalone mode
 * on secondary screens where iOS/Android standalone windows have no browser Back button.
 */
export default function MobileSubHeader({ isStandalone, cartCount = 0, onOpenCart }) {
  const location = useLocation();
  const navigate = useNavigate();

  if (!isStandalone) return null;
  if (location.pathname === '/' || location.pathname === '/dashboard' || location.pathname.startsWith('/admin')) {
    return null;
  }

  const meta = resolveRouteMeta(location.pathname);
  if (!meta) return null;

  const handleBack = () => {
    if (typeof window !== 'undefined' && window.triggerHaptic) {
      window.triggerHaptic('selection');
    }
    if (window.history.length > 2) {
      navigate(-1);
    } else {
      navigate(meta.fallback);
    }
  };

  const openSearch = () => {
    if (typeof window !== 'undefined' && window.triggerHaptic) {
      window.triggerHaptic('light');
    }
    window.dispatchEvent(new CustomEvent('niyansh:open-command-palette'));
  };

  return (
    <div className="np-pwa-subbar hide-desktop" role="navigation" aria-label="App Sub-page Navigation">
      <button type="button" onClick={handleBack} className="np-pwa-back-btn" aria-label="Go back">
        <ChevronLeft size={20} strokeWidth={2.5} />
        <span>Back</span>
      </button>

      <div className="np-pwa-subbar-title" title={meta.title}>
        {meta.title}
      </div>

      <div className="np-pwa-subbar-actions">
        <button
          type="button"
          onClick={openSearch}
          className="np-pwa-icon-btn"
          aria-label="Quick Search"
        >
          <Search size={17} />
        </button>
        {onOpenCart && (
          <button
            type="button"
            onClick={onOpenCart}
            className="np-pwa-icon-btn"
            aria-label={`Open Cart (${cartCount})`}
            style={{ position: 'relative' }}
          >
            <ShoppingBag size={17} />
            {cartCount > 0 && <span className="np-pwa-subbar-badge">{cartCount > 99 ? '99+' : cartCount}</span>}
          </button>
        )}
      </div>
    </div>
  );
}
