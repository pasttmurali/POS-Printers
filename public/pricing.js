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

// Lines of a bill as sold, each with the quantity and amount the customer still keeps.
// A returned item is its own line: negative quantity and amount, with return_of naming the line it came from.
export function keptLines(bill) {
  return bill.items.filter((i) => i.return_of == null).map((i) => {
    const back = bill.items.filter((r) => r.return_of === i.id);
    return {
      ...i,
      left: Number((i.qty + back.reduce((s, r) => s + r.qty, 0)).toFixed(6)),
      leftAmount: i.amount + back.reduce((s, r) => s + r.amount, 0),
      leftDiscount: i.discount + back.reduce((s, r) => s + r.discount, 0),
    };
  });
}

// What a return does to a bill. picks: [{ id, qty }]. The customer gets back what was really paid for the item:
// its own discount and its share of the bill discount are taken off. Money still owed is reduced first.
export function returnEffect(bill, picks) {
  const kept = keptLines(bill);
  const lines = picks.map(({ id, qty }) => {
    const i = kept.find((x) => x.id === id);
    if (!i || !(qty > 0) || qty > i.left) throw new RangeError(`Only ${i ? i.left : 0} can be returned${i ? ` of ${i.description}` : ''}`);
    const all = qty === i.left;
    const share = (whole, left) => (all ? left : Math.min(left, Math.round((whole * qty) / i.qty)));
    return { item: i, qty, all, amount: share(i.amount, i.leftAmount), discount: share(i.discount, i.leftDiscount) };
  });
  const value = lines.reduce((s, l) => s + l.amount, 0);
  const subtotal = bill.subtotal - value;
  const discount = subtotal ? bill.discount - Math.round((bill.discount * value) / bill.subtotal) : 0;
  const total = subtotal - discount;
  return { lines, subtotal, discount, total, refund: Math.max(0, bill.paid - total), balance: Math.max(0, total - bill.paid) };
}

// Code 128 barcode as bar and space widths, starting with a bar. Digits are packed two to a symbol.
const CODE128 = ('212222222122222221121223121322131222122213122312132212221213221312231212112232122132122231113222123122123221223211221132'
  + '221231213212223112312131311222321122321221312212322112322211212123212321232121111323131123131321112313132113132311211313'
  + '231113231311112133112331132131113123113321133121313121211331231131213113213311213131311123311321331121312113312311332111'
  + '314111221411431111111224111422121124121421141122141221112214112412122114122411142112142211241211221114413111241112134111'
  + '111242121142121241114212124112124211411212421112421211212141214121412121111143111341131141114113114311411113411311113141'
  + '114131311141411131211412211214211232').match(/.{6}/g);
export function code128(text) {
  if (!/^[\x20-\x7e]+$/.test(text)) throw new Error('This barcode has letters that cannot be printed');
  const values = [];
  if (/^\d{2,}$/.test(text)) {
    values.push(105, ...text.match(/\d\d/g).map(Number));
    if (text.length % 2) values.push(100, text.charCodeAt(text.length - 1) - 32);
  } else values.push(104, ...[...text].map((c) => c.charCodeAt(0) - 32));
  values.push(values.reduce((s, v, n) => s + v * (n || 1), 0) % 103);
  return [...`${values.map((v) => CODE128[v]).join('')}2331112`].map(Number);
}
