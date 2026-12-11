// Pure price-split math for the Register's Review & Adjust Prices step,
// kept out of the component so it can be unit tested (tests/priceSplit.test.mjs).

const toPaise = (rupees) => Math.round(Number(rupees || 0) * 100);

// Scales each line of `baseline` ({ [lineId]: rupees }) by the same ratio
// so the lines add up to exactly `newTotal` - every item moves by the same
// percentage of its own price. Works in whole paise, so the sum is exact.
// Rounding leftovers go on the largest lines first, never pushing a line
// below 0. With every line at 0 there's no ratio, so it splits evenly.
export function scaleLinesToTotal(baseline, newTotal) {
  const ids = Object.keys(baseline);
  if (ids.length === 0) return {};
  const target = Math.max(0, toPaise(newTotal));
  const basePaise = Object.fromEntries(ids.map((id) => [id, Math.max(0, toPaise(baseline[id]))]));
  const baseSum = ids.reduce((sum, id) => sum + basePaise[id], 0);

  const result = {};
  for (const id of ids) {
    result[id] = baseSum > 0 ? Math.round((basePaise[id] * target) / baseSum) : Math.floor(target / ids.length);
  }

  let remainder = target - ids.reduce((sum, id) => sum + result[id], 0);
  const largestFirst = [...ids].sort((a, b) => result[b] - result[a]);
  for (let i = 0; remainder !== 0; i = (i + 1) % largestFirst.length) {
    const id = largestFirst[i];
    if (remainder > 0) {
      result[id] += 1;
      remainder -= 1;
    } else if (result[id] > 0) {
      result[id] -= 1;
      remainder += 1;
    }
  }

  return Object.fromEntries(ids.map((id) => [id, result[id] / 100]));
}
