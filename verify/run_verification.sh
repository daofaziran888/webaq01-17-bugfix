#!/usr/bin/env bash
# 一键执行异常台账恢复的真实浏览器验收：
#   1. 生产构建（含 vue-tsc 类型检查）
#   2. 启动 vite preview（4173）
#   3. 运行 Playwright Chromium E2E（38 项）与验收方接法模拟（grader_mimic）
#   4. 关闭预览服务
# 用法：bash /workspace/verify/run_verification.sh
set -u

FRONTEND_DIR="/workspace/frontend"
VERIFY_DIR="/workspace/verify"
PYTHON="${PLAYWRIGHT_PYTHON:-/opt/webaq01-browser/bin/python}"
PORT=4173
BASE="http://127.0.0.1:${PORT}"

if [ ! -x "$PYTHON" ]; then
  PYTHON="$(command -v python3)"
fi

echo "==> [1/4] 生产构建（npm run build：vue-tsc + vite build）"
cd "$FRONTEND_DIR" || exit 2
npm run build || { echo "构建失败"; exit 1; }

echo "==> [2/4] 启动 vite preview :${PORT}"
npx vite preview --host 127.0.0.1 --port "$PORT" --strictPort >"$VERIFY_DIR/preview.log" 2>&1 &
PREVIEW_PID=$!
trap 'kill "$PREVIEW_PID" 2>/dev/null || true' EXIT

for i in $(seq 1 60); do
  if curl -s -o /dev/null "$BASE/"; then break; fi
  sleep 0.5
done
curl -s -o /dev/null -w "preview status: %{http_code}\n" "$BASE/" || { echo "预览服务未启动"; exit 1; }

echo "==> [3/4] 单元测试（vitest）"
npx vitest run || { echo "单元测试失败"; exit 1; }

echo "==> [4/4] 真实浏览器 E2E"
E2E_BASE="$BASE" "$PYTHON" "$VERIFY_DIR/recovery_e2e.py"
E2E_RC=$?
"$PYTHON" "$VERIFY_DIR/grader_mimic.py"
MIMIC_RC=$?

if [ "$E2E_RC" -ne 0 ] || [ "$MIMIC_RC" -ne 0 ]; then
  echo "浏览器验收存在失败（e2e=$E2E_RC mimic=$MIMIC_RC），截图见 $VERIFY_DIR/artifacts/"
  exit 1
fi
echo "全部验收通过"
