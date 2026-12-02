export class CanvasRenderer {
  constructor(context) {
    if (!context || typeof context.save !== 'function' || typeof context.restore !== 'function') {
      throw new TypeError('a Canvas 2D rendering context is required');
    }
    this.context = context;
  }

  render(root, { clear = true, width, height } = {}) {
    if (!root || typeof root !== 'object') {
      throw new TypeError('root must be a scene node');
    }
    const viewportWidth = width ?? this.context.canvas?.width;
    const viewportHeight = height ?? this.context.canvas?.height;
    if (clear) {
      if (!Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight)) {
        throw new TypeError('viewport width and height are required when clearing');
      }
      this.context.clearRect(0, 0, viewportWidth, viewportHeight);
    }
    this.#drawNode(root);
  }

  #drawNode(node) {
    if (node.visible === false || node.opacity === 0) return;
    const context = this.context;
    context.save();
    try {
      if (node.x !== 0 || node.y !== 0) context.translate(node.x, node.y);
      if (node.rotation !== 0) context.rotate(node.rotation);
      if (node.scaleX !== 1 || node.scaleY !== 1) context.scale(node.scaleX, node.scaleY);
      if (node.opacity !== 1) context.globalAlpha *= node.opacity;

      switch (node.type) {
        case 'group':
          this.#drawChildren(node.children);
          break;
        case 'rectangle':
          this.#drawRectangle(node);
          break;
        case 'circle':
          this.#drawCircle(node);
          break;
        case 'sprite':
          this.#drawSprite(node);
          break;
        case 'polygon':
          this.#drawPolygon(node);
          break;
        case 'polyline':
          this.#drawPolyline(node);
          break;
        case 'texturedQuad':
          this.#drawTexturedQuad(node);
          break;
        case 'text':
          this.#drawText(node);
          break;
        default:
          throw new TypeError(`unsupported scene node type: ${node.type}`);
      }
    } finally {
      context.restore();
    }
  }

  #drawChildren(children) {
    const ordered = children
      .map((node, index) => ({ node, index }))
      .sort((a, b) => a.node.zIndex - b.node.zIndex || a.index - b.index);
    for (const { node } of ordered) this.#drawNode(node);
  }

  #drawRectangle(node) {
    const context = this.context;
    if (node.fill !== null) {
      context.fillStyle = node.fill;
      context.fillRect(0, 0, node.width, node.height);
    }
    if (node.stroke !== null && node.lineWidth > 0) {
      context.strokeStyle = node.stroke;
      context.lineWidth = node.lineWidth;
      context.strokeRect(0, 0, node.width, node.height);
    }
  }

  #drawCircle(node) {
    const context = this.context;
    if (node.fill === null && (node.stroke === null || node.lineWidth === 0)) return;
    context.beginPath();
    context.arc(0, 0, node.radius, 0, Math.PI * 2);
    if (node.fill !== null) {
      context.fillStyle = node.fill;
      context.fill();
    }
    if (node.stroke !== null && node.lineWidth > 0) {
      context.strokeStyle = node.stroke;
      context.lineWidth = node.lineWidth;
      context.stroke();
    }
  }

  #drawSprite(node) {
    const { image, source, width, height } = node;
    if (source) {
      this.context.drawImage(image, source.x, source.y, source.width, source.height, 0, 0, width, height);
    } else {
      this.context.drawImage(image, 0, 0, width, height);
    }
  }

  #path(points) {
    const context = this.context;
    context.beginPath();
    points.forEach(({ x, y }, index) => {
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
  }

  #drawPolygon(node) {
    const context = this.context;
    this.#path(node.points);
    if (node.close) context.closePath();
    if (node.fill !== null) {
      context.fillStyle = node.fill;
      context.fill();
    }
    if (node.stroke !== null && node.lineWidth > 0) {
      context.strokeStyle = node.stroke;
      context.lineWidth = node.lineWidth;
      context.stroke();
    }
  }

  #drawPolyline(node) {
    const context = this.context;
    if (node.dash) context.setLineDash(node.dash);
    this.#path(node.points);
    if (node.close) context.closePath();
    context.strokeStyle = node.stroke;
    context.lineWidth = node.lineWidth;
    context.stroke();
    if (node.dash) context.setLineDash([]);
  }

  #drawTexturedQuad(node) {
    const { image, source, points } = node;
    const context = this.context;
    const [topLeft, topRight, , bottomLeft] = points;
    context.save();
    // Clip to the quad so neighbouring cells cannot bleed into each other.
    this.#path(points);
    if (typeof context.clip === 'function') context.clip();
    // Map the unit square onto the quad using the TL/TR/BL corners as the
    // affine basis; the cell grid keeps BR's residual under a pixel.
    const a = topRight.x - topLeft.x;
    const b = topRight.y - topLeft.y;
    const c = bottomLeft.x - topLeft.x;
    const d = bottomLeft.y - topLeft.y;
    context.transform(a, b, c, d, topLeft.x, topLeft.y);
    if (source) {
      context.drawImage(image, source.x, source.y, source.width, source.height, 0, 0, 1, 1);
    } else {
      context.drawImage(image, 0, 0, 1, 1);
    }
    context.restore();
  }

  #drawText(node) {
    const context = this.context;
    if (typeof context.fillText !== 'function') return;
    if (typeof context.font === 'string' || typeof context.font === 'undefined') {
      context.font = node.font;
    }
    context.fillStyle = node.fill;
    if (typeof context.textAlign === 'string' || typeof context.textAlign === 'undefined') {
      context.textAlign = node.align;
    }
    if (node.maxWidth === null) context.fillText(node.text, 0, 0);
    else context.fillText(node.text, 0, 0, node.maxWidth);
  }
}
