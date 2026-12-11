// Unit tests for the Review & Adjust Prices total split - `npm run test:unit`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scaleLinesToTotal } from "../src/lib/priceSplit.mjs";

const sumPaise = (lines) => Object.values(lines).reduce((s, v) => s + Math.round(v * 100), 0);

test("scales every line by the same ratio (the reported 2135 -> 2100 cart)", () => {
  assert.deepEqual(scaleLinesToTotal({ amla: 300, kishmish: 435, blueberry: 1400 }, 2100), {
    amla: 295.08,
    kishmish: 427.87,
    blueberry: 1377.05,
  });
});

test("typing the original total back restores the original lines", () => {
  assert.deepEqual(scaleLinesToTotal({ a: 300, b: 435, c: 1400 }, 2135), { a: 300, b: 435, c: 1400 });
});

test("all-zero lines split evenly", () => {
  assert.deepEqual(scaleLinesToTotal({ a: 0, b: 0, c: 0 }, 100), { a: 33.34, b: 33.33, c: 33.33 });
});

test("a tiny total across many large lines still sums exactly, never negative", () => {
  const baseline = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`l${i}`, 2000 + i]));
  const result = scaleLinesToTotal(baseline, 0.05);
  assert.equal(sumPaise(result), 5);
  assert.ok(Object.values(result).every((v) => v >= 0));
});

test("lines always add up to the typed total (randomized)", () => {
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let n = 0; n < 20000; n++) {
    const count = 1 + Math.floor(rand() * 12);
    const baseline = {};
    for (let i = 0; i < count; i++) baseline[`l${i}`] = rand() < 0.15 ? 0 : Math.round(rand() * 500000) / 100;
    const total = Math.round(rand() * 1000000) / 100;
    const result = scaleLinesToTotal(baseline, total);
    assert.equal(sumPaise(result), Math.round(total * 100), JSON.stringify({ baseline, total }));
    assert.ok(Object.values(result).every((v) => v >= 0));
  }
});
