// Shared by the browser and the server so both always calculate the same amount.
// All money values are integer cents.

// 077 123 4567, 0771234567 and +94771234567 are the same phone: compare the last 9 digits.
export function phoneKey(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-9);
}

export function area(item) {
  if (item.pricing !== 'sqft') return 1;
  return (item.width * item.height) / (item.size_unit === 'in' ? 144 : 1);
}

// Quantity that prices and stock are based on: pieces, or total square feet.
export function billableQty(item) {
  return item.qty * area(item);
}

export function tierPrice(product, quantity) {
  let price = product.price;
  let best = 0;
  for (const t of product.tiers || []) {
    if (quantity >= t.min_qty && t.min_qty > best) {
      best = t.min_qty;
      price = t.price;
    }
  }
  return price;
}

export function lineGross(item) {
  return Math.max(Math.round(item.unit_price * billableQty(item)), item.min_charge || 0);
}

// Discount on one line: a percentage, or else a fixed amount for the whole line.
export function lineDiscount(item) {
  return item.discount_pct ? Math.round((lineGross(item) * item.discount_pct) / 100) : item.discount || 0;
}

export function lineAmount(item) {
  return lineGross(item) - lineDiscount(item);
}
