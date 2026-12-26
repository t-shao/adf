import { number } from './language.js';

/** Increase precision only when rounding would give two different gridlines the same label. */
export function tickLabels(values: number[]) {
  let labels = values.map(value => {
    const text = number(value);
    return text.length < 8 ? text : value.toExponential(1);
  });
  for (let digits = 3; digits <= 17 && new Set(labels).size < values.length; digits++) {
    labels = values.map(value => value.toPrecision(digits));
  }
  return labels;
}

/** Keep every round on screen. Only thin the axis labels, never the data. */
export function tickIndexes(count: number) {
  if (!count) return [];
  const intervals = Math.min(5, count - 1);
  if (intervals <= 0) return [0];
  return Array.from({ length: intervals + 1 }, (_, index) =>
    Math.round((index * (count - 1)) / intervals),
  );
}

export function bindPoint(
  node: SVGGElement,
  controls: SVGGElement[],
  index: number,
  activate: () => void,
) {
  node.onclick = activate;
  node.onkeydown = event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate();
      return;
    }
    const move = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: controls.length - 1 };
    if (!Object.hasOwn(move, event.key)) return;
    event.preventDefault();
    controls[move[event.key as keyof typeof move]]?.focus();
  };
}
