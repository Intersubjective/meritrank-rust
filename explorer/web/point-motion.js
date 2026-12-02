const MOTION_MS = 300;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

function interpolatePoint({ from, to, start }, now) {
  const progress = reducedMotion.matches ? 1 : Math.max(0, Math.min(1, (now - start) / MOTION_MS));
  if (progress === 1) return to;
  const eased = 1 - (1 - progress) ** 3;
  const lerp = key => from[key] + (to[key] - from[key]) * eased;
  return { ...to, x: lerp("x"), y: lerp("y"), radius: lerp("radius"), opacity: lerp("opacity") };
}

class PointMotion {
  constructor() {
    this.entries = new Map();
  }

  update(points, originId) {
    const at = performance.now();
    const previous = this.entries;
    const entries = new Map();
    const instant = previous.size === 0 || reducedMotion.matches;

    for (const point of points) {
      const to = { ...point, opacity: 1 };
      const entry = previous.get(point.id);
      if (instant) {
        entries.set(point.id, { from: to, to, start: at - MOTION_MS });
      } else if (entry?.to.opacity === 1 && entry.to.x === to.x &&
          entry.to.y === to.y && entry.to.radius === to.radius) {
        entries.set(point.id, { ...entry, to });
      } else {
        const origin = previous.get(originId?.(point));
        const startPoint = origin ? interpolatePoint(origin, at) : to;
        const from = entry ? interpolatePoint(entry, at) :
          { ...to, x: startPoint.x, y: startPoint.y, opacity: 0 };
        entries.set(point.id, { from, to, start: at });
      }
    }

    if (!instant) {
      for (const [id, entry] of previous) {
        if (entries.has(id)) continue;
        if (entry.to.opacity === 0) {
          entries.set(id, entry);
        } else {
          const from = interpolatePoint(entry, at);
          entries.set(id, { from, to: { ...from, opacity: 0, leaving: true }, start: at });
        }
      }
    }
    this.entries = entries;
  }

  sample(now = performance.now()) {
    const points = [];
    let moving = false;
    for (const [id, entry] of this.entries) {
      const point = interpolatePoint(entry, now);
      if (point === entry.to && point.leaving) {
        this.entries.delete(id);
      } else {
        points.push(point);
        moving ||= point !== entry.to;
      }
    }
    return { points, moving };
  }
}
