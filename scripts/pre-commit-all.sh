#!/bin/bash
# 仓库级 pre-commit 门禁（由全局 ~/.config/git/hooks/pre-commit 调用）。
# 只快检：产物语法 + DSH 宿主契约（真 cordis 内核试跑 apply，约 3 秒）。
# 2026-10-30 加：起因是 bloom 分支产物让桌面端起不来，见 ../SOP.md「部署门禁」。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

for f in lib/*.js; do node --check "$f"; done

if git diff --cached --name-only | grep -qE '^(lib/|package\.json$)'; then
  # 共享门禁脚本在**主检出**的 ../scripts/。在 .claude/worktrees/ 下的 worktree 里提交时，
  # 相对 toplevel 的 ../scripts 解析不到（2026-12-08 踩到：MODULE_NOT_FOUND，只能被迫 --no-verify），
  # 所以按 git-common-dir 找到主检出根目录再拼路径；主检出里 common-dir 就是 .git，结果一样。
  MAIN_ROOT="$(cd "$(git rev-parse --git-common-dir)/.." && pwd -P)"
  node "$MAIN_ROOT/../scripts/dsh-dev.mjs" check
fi

echo "✓ pre-commit checks passed"
