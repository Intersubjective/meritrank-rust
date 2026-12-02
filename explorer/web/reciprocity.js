const QUADRANT_CUTOFF = 50;
const PERCENTILE_TICKS = [0, 25, 50, 75, 100];

function relationship(peer) {
  const ratesHighly = peer.percentile >= QUADRANT_CUTOFF;
  const ratedHighly = peer.reversePercentile >= QUADRANT_CUTOFF;
  if (ratedHighly) return ratesHighly ? "My friends" : "My fans";
  return ratesHighly ? "My idols" : "My acquaintances";
}

class ReciprocityPlot {
  constructor(canvas, tooltip, chooseAccount) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
    this.tooltip = tooltip;
    this.resolved = new Map();
    this.motion = new PointMotion();
    this.points = [];
    this.width = 0;
    this.height = 0;

    new ResizeObserver(([entry]) => {
      ({ width: this.width, height: this.height } = entry.contentRect);
      this.schedule();
    }).observe(canvas);

    canvas.addEventListener("pointermove", event => {
      this.hoverCursor = this.position(event);
      this.updateTooltip();
    });
    canvas.addEventListener("pointerleave", () => {
      this.hoverCursor = undefined;
      this.updateTooltip();
    });
    canvas.addEventListener("click", event => {
      const point = this.hit(this.position(event));
      if (point) chooseAccount(point.peer.id);
    });
  }

  clear() {
    this.resolved.clear();
    this.motion.entries.clear();
    this.points = [];
    this.hoverCursor = undefined;
    this.updateTooltip();
    this.schedule();
  }

  update(peers, reversePercentiles) {
    // A surviving peer keeps its last complete position until its new reverse rank arrives.
    const resolved = new Map();
    for (const peer of peers) {
      const reverse = reversePercentiles.get(peer.id);
      if (reverse !== undefined) resolved.set(peer.id, { ...peer, reversePercentile: reverse });
      else if (this.resolved.has(peer.id)) resolved.set(peer.id, this.resolved.get(peer.id));
    }
    this.resolved = resolved;
    this.motion.update([...resolved.values()].map(peer => ({
      id: peer.id, x: peer.reversePercentile, y: peer.percentile, radius: 8, peer,
    })));
    this.schedule();
  }

  updateTooltip() {
    const cursor = this.hoverCursor;
    const point = cursor && this.hit(cursor);
    this.canvas.classList.toggle("over-node", Boolean(point));
    if (!point) {
      this.tooltip.hidden = true;
      return;
    }
    const { name, percentile, reversePercentile } = point.peer;
    const coincident = this.points.filter(other => !other.leaving && other.x === point.x && other.y === point.y).length;
    const overlap = coincident > 1 ? `\n${coincident} peers share this position` : "";
    const contact = point.peer.direct ? "\nDirect mutual follow" : "";
    const simulated = point.peer.sybil ? "\nSimulated sybil" : "";
    this.tooltip.textContent = `Account ${name}\n${relationship(point.peer)}\nTheir percentile for you P${reversePercentile}\nMy ranking of them P${percentile}${contact}${simulated}${overlap}`;
    positionTooltip(this.tooltip, cursor.x, cursor.y, this.width, this.height);
  }

  position(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  hit(cursor) {
    let nearest;
    let limit = 12;
    for (const point of this.points) {
      if (point.leaving || point.opacity < 0.15) continue;
      const distance = Math.hypot(point.x - cursor.x, point.y - cursor.y);
      if (distance <= limit) {
        nearest = point;
        limit = distance;
      }
    }
    return nearest;
  }

  schedule() {
    if (this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.draw();
    });
  }

  draw() {
    const { width, height, context, canvas } = this;
    if (!width || !height) return;
    const density = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(width * density);
    const pixelHeight = Math.round(height * density);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    context.setTransform(density, 0, 0, density, 0, 0);
    context.clearRect(0, 0, width, height);

    const left = 66;
    const right = width - 18;
    const top = 24;
    const bottom = height - 58;
    const x = percentile => left + percentile / 100 * (right - left);
    const y = percentile => bottom - percentile / 100 * (bottom - top);
    const splitX = x(QUADRANT_CUTOFF);
    const splitY = y(QUADRANT_CUTOFF);

    this.quadrant(left, top, splitX, splitY, "My idols", "#ae75d628", false, false);
    this.quadrant(splitX, top, right, splitY, "My friends", "#4ba88c29", true, false);
    this.quadrant(left, splitY, splitX, bottom, "My acquaintances", "#899aab13", false, true);
    this.quadrant(splitX, splitY, right, bottom, "My fans", "#3a72d127", true, true);
    context.strokeStyle = "#8195ad";
    context.setLineDash([5, 5]);
    context.beginPath();
    context.moveTo(splitX, top);
    context.lineTo(splitX, bottom);
    context.moveTo(left, splitY);
    context.lineTo(right, splitY);
    context.stroke();
    context.setLineDash([]);

    context.strokeStyle = "#6d849a";
    context.beginPath();
    context.moveTo(left, top);
    context.lineTo(left, bottom);
    context.lineTo(right, bottom);
    context.stroke();

    context.fillStyle = "#a4b7c8";
    context.font = "12px system-ui";
    context.textAlign = "center";
    for (const percentile of PERCENTILE_TICKS) {
      context.fillText(String(percentile), x(percentile), bottom + 19);
    }
    context.textAlign = "right";
    for (const percentile of PERCENTILE_TICKS) {
      context.fillText(String(percentile), left - 6, y(percentile) + 4);
    }
    context.fillStyle = "#e8f0f7";
    context.font = "14px system-ui";
    context.textAlign = "center";
    context.fillText("Their percentile for you", (left + right) / 2, height - 13);
    context.save();
    context.translate(16, (bottom + top) / 2);
    context.rotate(-Math.PI / 2);
    context.fillText("My ranking of them", 0, 0);
    context.restore();

    const { points, moving } = this.motion.sample();
    // Put direct contacts on top when percentile positions coincide.
    this.points = points
      .map(point => ({ ...point, x: x(point.x), y: y(point.y) }))
      .sort((a, b) => Number(a.peer.direct) - Number(b.peer.direct));
    for (const point of this.points) {
      const { avatarId, direct, sybil } = point.peer;
      context.globalAlpha = point.opacity;
      drawAvatar(context, avatarId, point.x, point.y, point.radius, { direct, sybil });
    }
    context.globalAlpha = 1;
    this.updateTooltip();
    if (moving) this.schedule();
  }

  quadrant(left, top, right, bottom, label, tint, alignRight, alignBottom) {
    const context = this.context;
    context.fillStyle = tint;
    context.fillRect(left, top, right - left, bottom - top);
    context.fillStyle = "#d6e5f2";
    context.font = "600 13px system-ui";
    context.textAlign = alignRight ? "right" : "left";
    context.fillText(label, alignRight ? right - 7 : left + 7, alignBottom ? bottom - 11 : top + 18, Math.max(1, right - left - 14));
  }
}
