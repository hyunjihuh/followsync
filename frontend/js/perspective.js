// Map the output rectangle back to the selected mat corners in the camera frame.
export function perspectiveTransform(corners) {
  if (!Array.isArray(corners) || corners.length !== 4 || corners.some(point => (
    !Array.isArray(point) || point.length !== 2 || point.some(value => (
      !Number.isFinite(value) || value < 0 || value > 1
    ))
  ))) {
    throw new Error('Select four corners inside the camera frame.');
  }

  for (let index = 0; index < 4; index++) {
    const [x0, y0] = corners[index];
    const [x1, y1] = corners[(index + 1) % 4];
    const [x2, y2] = corners[(index + 2) % 4];
    const turn = (x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1);
    if (turn <= 0.00001) {
      throw new Error('Select the mat corners clockwise, starting at the top left.');
    }
  }

  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = corners;
  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const offsetX = x0 - x1 + x2 - x3;
  const offsetY = y0 - y1 + y2 - y3;
  const determinant = dx1 * dy2 - dx2 * dy1;
  const g = (offsetX * dy2 - dx2 * offsetY) / determinant;
  const h = (dx1 * offsetY - offsetX * dy1) / determinant;
  return [x1 * (1 + g) - x0, x3 * (1 + h) - x0, x0,
    y1 * (1 + g) - y0, y3 * (1 + h) - y0, y0, g, h];
}

export function warpPerspective(source, target, [a, b, c, d, e, f, g, h]) {
  const maxX = source.width - 1;
  const maxY = source.height - 1;
  const stepX = 1 / Math.max(1, target.width - 1);
  const stepY = 1 / Math.max(1, target.height - 1);
  for (let y = 0; y < target.height; y++) {
    const v = y * stepY;
    const rowX = b * v + c;
    const rowY = e * v + f;
    const rowScale = h * v + 1;
    for (let x = 0; x < target.width; x++) {
      const u = x * stepX;
      const scale = g * u + rowScale;
      const sx = Math.max(0, Math.min(maxX, (a * u + rowX) * maxX / scale));
      const sy = Math.max(0, Math.min(maxY, (d * u + rowY) * maxY / scale));
      const left = Math.floor(sx);
      const top = Math.floor(sy);
      const right = Math.min(left + 1, maxX);
      const bottom = Math.min(top + 1, maxY);
      const dx = sx - left;
      const dy = sy - top;
      const topLeft = (top * source.width + left) * 4;
      const topRight = (top * source.width + right) * 4;
      const bottomLeft = (bottom * source.width + left) * 4;
      const bottomRight = (bottom * source.width + right) * 4;
      const output = (y * target.width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const upper = source.data[topLeft + channel] * (1 - dx) + source.data[topRight + channel] * dx;
        const lower = source.data[bottomLeft + channel] * (1 - dx) + source.data[bottomRight + channel] * dx;
        target.data[output + channel] = upper * (1 - dy) + lower * dy;
      }
      target.data[output + 3] = 255;
    }
  }
}
