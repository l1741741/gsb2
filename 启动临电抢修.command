#!/bin/sh
# 「临电抢修」离线演示启动器（macOS 双击运行）。
# 零第三方依赖，只需要 Node.js 20+（https://nodejs.org/ 或 brew install node）。
# 启动本地静态服务器并自动打开浏览器；端口被占用时会自动顺延。
cd "$(dirname "$0")" || exit 1

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js。请先安装 Node.js 20 或更高版本：https://nodejs.org/"
  printf '按回车键关闭窗口…'
  read -r _
  exit 1
fi

echo "正在启动「临电抢修」演练服务器…"
exec node game/server.mjs --open
