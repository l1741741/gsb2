// 生成单文件、可直接 file:// 双击打开的 preview.html：
// 内联 CSS 与 viewer.js（去掉 ESM export 关键字使其成为普通内联模块脚本），
// 并把检查结果作为 window.__PACK_RESULT__ 内嵌，无需服务器或网络。

export function buildPreviewHtml(result, assets = {}) {
  const css = assets.css ?? '';
  const viewerJs = assets.viewerJs ?? '';
  const bundledViewer = viewerJs.replace(/^export\s+/gm, '');
  const dataJson = JSON.stringify(result).replace(/</g, '\\u003c');
  const title = `光照图排布检查预览 · ${result.inputName ?? 'result'}`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
${css}
</style>
</head>
<body>
<div id="lm-app"></div>
<script>
window.__PACK_RESULT__ = ${dataJson};
</script>
<script type="module">
${bundledViewer}
</script>
</body>
</html>
`;
}
