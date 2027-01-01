import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FREE_SHIPPING_FROM, SHIPPING, lineTotal, parseQuantity, shipping, subtotal } from '../src/cart.js';

test('a line costs its price times its quantity', () => {
  assert.equal(lineTotal({ price: 250, quantity: 3 }), 750);
});

test('an empty cart has a subtotal of 0', () => {
  assert.equal(subtotal([]), 0);
});

test('the subtotal adds every line', () => {
  assert.equal(subtotal([{ price: 250, quantity: 3 }, { price: 100, quantity: 1 }]), 850);
});

test('a small order pays for shipping', () => {
  assert.equal(shipping(FREE_SHIPPING_FROM - 1), SHIPPING);
});

test('an order ships free at exactly the limit', () => {
  assert.equal(shipping(FREE_SHIPPING_FROM), 0);
});

test('a large order ships free', () => {
  assert.equal(shipping(FREE_SHIPPING_FROM + 1), 0);
});

test('a whole number of 1 or more is a quantity', () => {
  assert.equal(parseQuantity('3'), 3);
  assert.equal(parseQuantity('1'), 1);
});

test('0 and a fraction are no quantity', () => {
  assert.equal(parseQuantity('0'), null);
  assert.equal(parseQuantity('1.5'), null);
});
