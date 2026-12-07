import { normalizeAngle } from './angles.js';

const REQUIRED_NUMBERS = [
  ['visible', 'x'],
  ['visible', 'y'],
  ['visible', 'width'],
  ['visible', 'height'],
  ['anchor', 'x'],
  ['anchor', 'y'],
];

function issue(code, message, viewId = null, field = null, severity = 'error') {
  return { code, severity, viewId, field, message };
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPositiveNumber(value) {
  return isFiniteNumber(value) && value > 0;
}

function invalidRect(rect) {
  return !rect || !isFiniteNumber(rect.x) || !isFiniteNumber(rect.y)
    || !isPositiveNumber(rect.width) || !isPositiveNumber(rect.height);
}

function anchorInsideRect(anchor, rect, epsilon = 1e-9) {
  return anchor.x >= rect.x - epsilon
    && anchor.y >= rect.y - epsilon
    && anchor.x <= rect.x + rect.width + epsilon
    && anchor.y <= rect.y + rect.height + epsilon;
}

/**
 * Validate and normalize a local photo table.
 *
 * The returned `views` only contain rows that are safe to sample. Every rejected
 * or suspicious row is described in `issues`, so the proofing page can name the
 * row, field and reason instead of silently dropping data.
 */
export function validateManifest(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('manifest must be an object');
  }
  const issues = [];
  const rows = raw.views;
  if (!Array.isArray(rows)) {
    throw new TypeError('manifest.views must be an array');
  }

  let referenceHeight = raw.referenceHeight ?? 260;
  if (!isPositiveNumber(referenceHeight) || referenceHeight < 40 || referenceHeight > 1200) {
    issues.push(issue(
      'reference-height',
      'referenceHeight must be between 40 and 1200 pixels',
      null,
      'referenceHeight',
    ));
    referenceHeight = 260;
  }

  const accepted = [];
  const seen = new Map();
  const duplicateGroups = new Set();

  rows.forEach((row, index) => {
    const viewId = row && typeof row.id === 'string' && row.id.trim()
      ? row.id.trim()
      : `row-${index + 1}`;
    if (!row || typeof row !== 'object') {
      issues.push(issue('row-invalid', `${viewId}: 行不是对象`, viewId));
      return;
    }

    if (!isFiniteNumber(row.angle)) {
      issues.push(issue(
        'angle-missing',
        `${viewId}: 缺少可用角度（需要 0–360 的有限数字）`,
        viewId,
        'angle',
      ));
      return;
    }
    const angle = normalizeAngle(row.angle);
    if (row.angle < 0 || row.angle >= 360) {
      issues.push(issue(
        'angle-normalized',
        `${viewId}: 角度 ${row.angle}° 已按一圈归一为 ${angle}°`,
        viewId,
        'angle',
        'warning',
      ));
    }

    const image = typeof row.image === 'string' ? row.image.trim() : '';
    if (!image) {
      issues.push(issue('image-missing', `${viewId}: 没有图片路径`, viewId, 'image'));
      return;
    }

    for (const [rectName, key] of REQUIRED_NUMBERS) {
      if (!isFiniteNumber(row[rectName]?.[key])) {
        issues.push(issue(
          `${rectName}-invalid`,
          `${viewId}: ${rectName}.${key} 不是有限数字`,
          viewId,
          `${rectName}.${key}`,
        ));
      }
    }
    if (invalidRect(row.visible)) {
      issues.push(issue('visible-invalid', `${viewId}: 可见框必须具有正宽高`, viewId, 'visible'));
      return;
    }
    if (!row.anchor || !isFiniteNumber(row.anchor.x) || !isFiniteNumber(row.anchor.y)) {
      issues.push(issue('anchor-missing', `${viewId}: 缺少对齐锚点`, viewId, 'anchor'));
      return;
    }
    if (!anchorInsideRect(row.anchor, row.visible)) {
      issues.push(issue(
        'anchor-outside-visible',
        `${viewId}: 锚点 (${row.anchor.x}, ${row.anchor.y}) 不在可见框内，落脚位置无法可信换算`,
        viewId,
        'anchor',
      ));
      return;
    }

    let frame = null;
    if (row.frame !== undefined && row.frame !== null) {
      if (invalidRect({ x: 0, y: 0, ...row.frame })) {
        issues.push(issue('frame-invalid', `${viewId}: frame 必须具有正宽高`, viewId, 'frame'));
        return;
      }
      frame = { x: 0, y: 0, width: row.frame.width, height: row.frame.height };
    }

    let crop = null;
    if (row.crop !== undefined && row.crop !== null) {
      if (!row.crop || !isFiniteNumber(row.crop.x) || !isFiniteNumber(row.crop.y)
        || !isPositiveNumber(row.crop.width) || !isPositiveNumber(row.crop.height)) {
        issues.push(issue('crop-invalid', `${viewId}: crop 记录无效`, viewId, 'crop'));
      } else {
        crop = {
          x: row.crop.x,
          y: row.crop.y,
          width: row.crop.width,
          height: row.crop.height,
        };
      }
    }

    const normalized = {
      id: viewId,
      index,
      angle,
      sourceAngle: row.angle,
      image,
      visible: {
        x: row.visible.x,
        y: row.visible.y,
        width: row.visible.width,
        height: row.visible.height,
      },
      anchor: { x: row.anchor.x, y: row.anchor.y },
      frame,
      crop,
      note: typeof row.note === 'string' ? row.note : null,
    };

    const key = angle.toFixed(6);
    if (seen.has(key)) {
      const first = seen.get(key);
      issues.push(issue(
        'angle-duplicate',
        `${viewId}: 角度 ${angle}° 与 ${first.id} 重号（按一圈判断）`,
        viewId,
        'angle',
      ));
      if (!duplicateGroups.has(key)) {
        duplicateGroups.add(key);
        issues.push(issue(
          'angle-duplicate',
          `${first.id}: 角度 ${angle}° 与 ${viewId} 重号（按一圈判断）`,
          first.id,
          'angle',
        ));
      }
      // Keep the first row of a duplicate group; later rows are rejected.
      normalized.duplicate = true;
      accepted.push(normalized);
    } else {
      seen.set(key, normalized);
      accepted.push(normalized);
    }
  });

  const views = accepted.filter((view) => !view.duplicate);
  const sorted = [...views].sort((a, b) => a.angle - b.angle);

  return {
    subject: typeof raw.subject === 'string' ? raw.subject : '本地透明图素材',
    referenceHeight,
    views: sorted,
    rejected: accepted.filter((view) => view.duplicate),
    issues,
  };
}

/**
 * Cross-check a validated table against actual image metadata.
 *
 * @param {Array} views validated views
 * @param {Map<string, {width:number,height:number}|Error>} results keyed by view id
 */
export function validateImageMetadata(views, results) {
  const issues = [];
  for (const view of views) {
    const result = results.get(view.id);
    if (!result || result instanceof Error) {
      const reason = result instanceof Error ? result.message : '没有加载结果';
      issues.push(issue(
        'image-load',
        `${view.id}: 图片加载失败（${view.image}）：${reason}`,
        view.id,
        'image',
      ));
      continue;
    }
    const width = result.naturalWidth ?? result.width;
    const height = result.naturalHeight ?? result.height;
    if (!isPositiveNumber(width) || !isPositiveNumber(height)) {
      issues.push(issue('image-load', `${view.id}: 图片没有有效尺寸（${view.image}）`, view.id, 'image'));
      continue;
    }

    if (view.frame && (view.frame.width !== width || view.frame.height !== height)) {
      issues.push(issue(
        'frame-mismatch',
        `${view.id}: 表内 frame ${view.frame.width}×${view.frame.height}`
        + ` 与图片实际尺寸 ${width}×${height} 不一致`,
        view.id,
        'frame',
        'warning',
      ));
    }

    const visibleRight = view.visible.x + view.visible.width;
    const visibleBottom = view.visible.y + view.visible.height;
    if (view.visible.x < 0 || view.visible.y < 0 || visibleRight > width || visibleBottom > height) {
      issues.push(issue(
        'visible-out-of-image',
        `${view.id}: 可见框超出图片 ${width}×${height}`,
        view.id,
        'visible',
      ));
    }
    if (view.anchor.x < 0 || view.anchor.y < 0 || view.anchor.x > width || view.anchor.y > height) {
      issues.push(issue(
        'anchor-out-of-image',
        `${view.id}: 锚点超出图片 ${width}×${height}`,
        view.id,
        'anchor',
      ));
    }
  }
  return issues;
}
