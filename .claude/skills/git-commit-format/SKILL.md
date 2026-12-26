---
name: git-commit-format
description: >-
  Enforce the repository's Chinese Conventional Commit message format with a bulleted
  summary body. Use this skill whenever creating, amending, or rewriting Git commits
  or drafting Git commit messages in this repository.
---

# Git 提交规范

## 格式

```text
<type>(<scope>): <中文简要标题>

- <变更要点>
- <变更要点>
```

- `type` 按 Conventional Commits（Angular 约定）：`feat`、`fix`、`refactor`、`docs`、`chore`、`test`、`perf`、`style`、`build`、`ci`，需要时可用 `revert` 等标准类型扩展。
- `scope` 用简短英文模块或插件标识。
- 标题不加句号。空一行后用 `- ` 列要点，一般 2–5 条，至少 1 条。
- 除标识符、协议名、作用域名外一律简体中文。
- 不加任何 AI 署名行或 `Co-Authored-By`。

## 步骤

1. 确认仓根：`git -C <目录> rev-parse --show-toplevel`、`git -C <仓根> status -sb`。`external/` 下每个插件是独立仓，在自己的根目录提交；主仓不要 `git add -f` 它。主仓分支是 `master`，新插件仓是 `main`。
2. 逐个 `git add -- <路径>`，不用 `git add -A`。
3. 核对 `git diff --cached --name-only` 和 `--stat`。别的会话可能也在用同一个检出：用 `git commit -F <说明文件> -- <路径…>` 只提交自己的路径。同一文件混有别人未提交的改动时，用补丁只暂存自己的部分（`git apply --cached`），确认暂存区里没有别人的内容后再 `git commit -F`。
4. 提交后用 `git log -1 --format=%B` 检查格式。

不提交运行数据、账号、环境文件、凭据、构建缓存和本机路径。测试用例的提交见 `testing`。推送只在用户明确要求时做。
