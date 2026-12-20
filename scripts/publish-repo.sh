#!/usr/bin/env bash
# One-time switch of this repository to public, with a clean history.
# Destructive: it replaces the remote history and deletes old tags/branches.
# Run only after reading docs/PUBLISHING.md:  scripts/publish-repo.sh --yes
set -euo pipefail

REPO="bepaal78-jpg/visual-workbench"
DESC="Visual coding workbench for AI agents: live desktop + phone previews side by side, visual markers sent to the chat, shared whiteboard and a built-in MCP server."
TOPICS="ai-agents,mcp,mcp-server,model-context-protocol,coding-agent,ai-coding,vibe-coding,electron,developer-tools,visual-coding,live-preview,mobile-preview,responsive-design,device-simulator,whiteboard,vite,nextjs,flutter,typescript,desktop-app"

[[ "${1:-}" == "--yes" ]] || { echo "Read docs/PUBLISHING.md, then run: $0 --yes"; exit 1; }
cd "$(dirname "$0")/.."
[[ -z "$(git status --porcelain)" ]] || { echo "Working tree not clean."; exit 1; }

# 1. Full local backup of the old history (kept, never deleted).
BACKUP="$HOME/visual-workbench-backups/repo-$(date +%Y%m%d-%H%M%S).git"
mkdir -p "$HOME/visual-workbench-backups"; git clone -q --mirror . "$BACKUP"
echo "Backup: $BACKUP"

# 2. One fresh commit with the current tree.
VERSION="$(node -p 'require("./package.json").version')"
git checkout -q --orphan public-main
git add -A
git commit -q -m "Visual Workbench $VERSION" -m "First public release."
git branch -M public-main master

# 3. Replace the remote history; drop old branches and tags.
git push --force origin master
git push origin --delete feat/mcp-everywhere-self-update 2>/dev/null || true
git tag -l | xargs -r -n 50 git push -q origin --delete 2>/dev/null || true
git tag -l | xargs -r git tag -d >/dev/null
git tag "v$VERSION" && git push -q origin "v$VERSION"

# 4. Metadata, visibility and security settings.
gh repo edit "$REPO" --description "$DESC" --add-topic "$TOPICS" \
  --enable-issues --enable-discussions
gh api -X PATCH "repos/$REPO" -F has_wiki=false -F has_projects=false >/dev/null
gh api -X PATCH "repos/$REPO" -f visibility=public >/dev/null
gh api -X PUT "repos/$REPO/private-vulnerability-reporting" >/dev/null
gh api -X PUT "repos/$REPO/vulnerability-alerts" >/dev/null
gh api -X PUT "repos/$REPO/automated-security-fixes" >/dev/null || true
gh api -X PATCH "repos/$REPO" -F 'security_and_analysis[secret_scanning][status]=enabled' \
  -F 'security_and_analysis[secret_scanning_push_protection][status]=enabled' >/dev/null || true

echo "Public: https://github.com/$REPO"
echo "Left to do by hand: Settings > Social preview > upload docs/images/social-preview.png"
