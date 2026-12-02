function mixAccountId(id) {
  let bits = id ^ 0x9e3779b9;
  bits = Math.imul(bits ^ (bits >>> 16), 0x7feb352d);
  bits = Math.imul(bits ^ (bits >>> 15), 0x846ca68b);
  return (bits ^ (bits >>> 16)) >>> 0;
}

function drawAvatar(context, id, x, y, radius, { border = "#202f40", direct, sybil } = {}) {
  const size = Math.max(5.5, Math.min(9, radius * 0.4 + 2));
  const offset = radius * 0.68;
  drawAvatarCircle(context, x, y, radius, border, border === "#202f40" ? 1 : 2, () => {
    if (sybil) drawEmojiFace(context, "🤖", x, y, radius, "#242d46", 1.65);
    else drawIdenticon(context, id, x, y, radius);
  });
  if (sybil) {
    drawAvatarCircle(context, x - offset, y + offset, size, "#b2b9ff", 0.8, () =>
      drawIdenticon(context, id, x - offset, y + offset, size));
  }
  if (direct) {
    drawAvatarCircle(context, x + offset, y + offset, size, "#75e1ce", 0.8, () =>
      drawEmojiFace(context, "🤝", x + offset, y + offset, size, "#101821", 1.45));
  }
}

function drawIdenticon(context, id, x, y, radius) {
  const pattern = mixAccountId(id);
  const hue = (pattern >>> 16) % 360;
  context.fillStyle = `hsl(${hue} 40% 91%)`;
  context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  context.fillStyle = `hsl(${hue} 65% 36%)`;
  const cell = radius * 0.29;
  const left = x - cell * 2.5;
  const top = y - cell * 2.5;
  for (let row = 0; row < 5; row++) {
    for (let column = 0; column < 5; column++) {
      const bit = row * 3 + Math.min(column, 4 - column);
      if ((pattern & (1 << bit)) || bit === 8) {
        context.fillRect(left + column * cell, top + row * cell, cell + 0.15, cell + 0.15);
      }
    }
  }
}

function drawAvatarCircle(context, x, y, radius, border, lineWidth, paint) {
  context.save();
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.clip();
  paint();
  context.restore();
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.strokeStyle = border;
  context.lineWidth = lineWidth;
  context.stroke();
}

function drawEmojiFace(context, symbol, x, y, radius, background, scale) {
  context.fillStyle = background;
  context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  context.font = `${Math.round(radius * scale)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillStyle = "#e8f0f7";
  context.fillText(symbol, x, y + 0.35);
}

function avatarElement(id, direct, sybil) {
  const image = document.createElement("canvas");
  image.className = "peer-avatar";
  image.width = image.height = 48;
  image.setAttribute("aria-hidden", "true");
  const context = image.getContext("2d");
  drawAvatar(context, id, 24, 24, 21, { direct, sybil });
  return image;
}

function positionTooltip(tooltip, x, y, width, height) {
  tooltip.hidden = false;
  tooltip.style.left = `${Math.max(4, Math.min(x + 14, width - tooltip.offsetWidth - 4))}px`;
  tooltip.style.top = `${Math.max(4, Math.min(y + 14, height - tooltip.offsetHeight - 4))}px`;
}
