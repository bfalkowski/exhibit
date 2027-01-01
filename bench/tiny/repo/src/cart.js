// A tiny shop cart. Prices are in cents.
export const FREE_SHIPPING_FROM = 5000;
export const SHIPPING = 499;

// The price of one line: the price of one unit times the quantity.
export function lineTotal(item) {
  return item.price * item.quantity;
}

// The price of every line together.
export function subtotal(items) {
  let sum = 0;
  for (const item of items) sum += lineTotal(item);
  return sum;
}

// The cost of shipping for an order with this subtotal.
export function shipping(total) {
  if (total >= FREE_SHIPPING_FROM) return 0;
  return SHIPPING;
}

// The quantity that a person typed, or null when it is not a whole number of 1 or more.
export function parseQuantity(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Number.isInteger(value) || value < 1) return null;
  return value;
}
