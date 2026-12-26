interface Position {
  x: number;
  y: number;
}

// Fold the native insertion order into alternating rows. Never infer an edge
// from the layout. Keep a last singleton (END) on its predecessor's row.
export function positions(nodes: string[]) {
  // Leave a 52px gutter between 92px-wide boxes on compact maps.
  const pitch = 144;
  const result = new Map<string, Position>();
  let row = 0;
  for (let offset = 0; offset < nodes.length; row++) {
    const remaining = nodes.length - offset;
    const count = remaining <= 5 ? remaining : 4;
    for (let index = 0; index < count; index++) {
      const fraction = index / Math.max(3, count - 1);
      const x = 88 + (row % 2 ? 1 - fraction : fraction) * 600;
      result.set(nodes[offset + index]!, { x, y: 50 + row * pitch });
    }
    offset += count;
  }
  return { result, height: Math.max(0, row - 1) * pitch + 124 };
}

export const compactScale = 0.7;

export function project(point: Position, compact: boolean) {
  return compact ? { x: point.y, y: point.x * compactScale } : point;
}

// Use the last gap on a long detour. The first may contain a self-loop,
// and the midpoint can line up with another node.
function compactGap(from: Position, to: Position) {
  const delta = (to.x - from.x) * compactScale;
  return to.x * compactScale - Math.sign(delta) * Math.min(60, Math.abs(delta) / 2) + 4;
}

// Paths use native row coordinates. Transpose only the caption anchor so
// text stays upright, with room for its full width even on a short edge.
export function connector(from: Position, to: Position, compact: boolean, backwards: boolean) {
  const { x, y } = from;
  const width = compact ? 40 : 55;
  const height = compact ? 46 : 28;
  const middle = project({ x: (x + to.x) / 2, y: (y + to.y) / 2 }, compact);
  if (from === to) {
    // Turn around the lower right corner, clear of a vertical next edge.
    if (compact) {
      return {
        path: `M${x + width} ${y + 23} c31 -3 27 47 -24 25`,
        caption: { x: middle.x + 48, y: middle.y + 53 },
      };
    }
    return {
      path: `M${x + width} ${y + 12} c44 12 44 -57 1 -27`,
      caption: { x: x + 82, y: y - 36 },
    };
  }
  if (y === to.y) {
    const sign = Math.sign(to.x - x);
    const span = Math.abs(to.x - x);
    if (!backwards && span <= 201) {
      // A five-node row has only 40px between boxes in landscape.
      const offset = compact ? 4 : span < 200 ? 48 : -8;
      return {
        path: `M${x + sign * width} ${y} H${to.x - sign * (width + 2)}`,
        caption: { x: middle.x, y: middle.y + offset },
      };
    }
    const side = backwards && y > 50 ? -1 : 1;
    const start = x + sign * 20;
    const end = to.x - sign * 20;
    const path = [
      `M${start} ${y + side * height} v${side * 8}`,
      `q0 ${side * 16} ${sign * 16} ${side * 16} H${end - sign * 16}`,
      `q${sign * 16} 0 ${sign * 16} ${-side * 16} v${-side * 6}`,
    ].join(' ');
    const lane = y + side * (height + 24);
    const caption = compact
      ? { x: y + side * 48, y: compactGap(from, to) }
      : { x: middle.x, y: lane + 4 };
    return { path, caption };
  }
  const direction = Math.sign(to.y - y);
  const start = y + direction * height;
  const end = to.y - direction * (height + 2);
  if (x === to.x) {
    return {
      path: `M${x} ${start} V${end}`,
      caption: compact ? { x: middle.x, y: middle.y + 20 } : { x: middle.x + 35, y: middle.y + 5 },
    };
  }
  const lane = (y + to.y) / 2 + direction * 6;
  const finish = to.x + Math.sign(x - to.x) * 16;
  const path = `M${x} ${start} C${x} ${lane} ${x} ${lane} ${(x + finish) / 2} ${lane} S${finish} ${lane} ${finish} ${end}`;
  const caption = compact ? { x: middle.x, y: middle.y + 4 } : { x: middle.x, y: lane };
  return { path, caption };
}
