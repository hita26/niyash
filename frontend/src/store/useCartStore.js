import { create } from 'zustand';

function buildQtyMap(items) {
  const map = {};
  if (Array.isArray(items)) {
    for (const item of items) {
      const id = item?.product?._id;
      if (id) {
        map[id] = Math.max(0, Number(item.quantity) || 0);
      }
    }
  }
  return map;
}

function readInitialQtyMap() {
  if (typeof window === 'undefined') return {};
  try {
    const user = localStorage.getItem('niyansh_user');
    if (!user) return {};
    const raw = localStorage.getItem('niyansh_enquiry_cart');
    if (!raw) return {};
    return buildQtyMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export const useCartStore = create((set) => ({
  qtyById: readInitialQtyMap(),
  syncFromItems: (items) => set({ qtyById: buildQtyMap(items) }),
  clearMap: () => set({ qtyById: {} })
}));
