// Shared chart helpers - used by the Owner Dashboard and the Payables &
// Receivables Overview so both pages' axes and series colors agree.

// Rounds a chart's own max value up to a "clean" axis ceiling (1/2/5 x
// 10^n) and returns the evenly-spaced ticks from 0 to that ceiling - the
// standard "nice numbers" approach so a Y-axis reads e.g. 0/2,000/4,000/
// 6,000/8,000 instead of raw fractions of an ugly max like 6,972.50. Runs
// fresh against each chart's own data, so the axis genuinely differs week
// to week rather than assuming a fixed domain.
export function getNiceTicks(maxValue, targetCount = 4) {
  if (maxValue <= 0) return { ticks: [0], niceMax: 1 };
  const rawStep = maxValue / targetCount;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const residual = rawStep / magnitude;
  const niceStep = residual > 5 ? 10 * magnitude : residual > 2 ? 5 * magnitude : residual > 1 ? 2 * magnitude : magnitude;
  const niceMax = Math.ceil(maxValue / niceStep) * niceStep;
  const ticks = [];
  for (let t = 0; t <= niceMax + niceStep * 0.001; t += niceStep) ticks.push(Math.round(t * 100) / 100);
  return { ticks, niceMax };
}

// Validated categorical palette (dataviz skill reference instance) - fixed
// hue order, only ever assigned slots 1..N in sequence so adjacent slices
// clear the CVD-separation gate. "Other" isn't an identity, so it takes a
// muted gray outside the ramp instead of a 6th hue slot.
export const CATEGORICAL_PALETTE = [
  { light: "#2a78d6", dark: "#3987e5" }, // blue
  { light: "#eb6834", dark: "#d95926" }, // orange
  { light: "#1baf7a", dark: "#199e70" }, // aqua
  { light: "#eda100", dark: "#c98500" }, // yellow
  { light: "#e87ba4", dark: "#d55181" }, // magenta
];
