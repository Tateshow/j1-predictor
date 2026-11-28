#!/bin/bash
# work/data.json を data ブランチへ保存する（履歴は1件だけ残して上書き）。collect.js から変化があるたびに呼ばれる
set -e
cd "$(dirname "$0")/../work"
rm -rf .git
git init -q -b data
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add data.json
git commit -q -m "data: $(date -u +%Y-%m-%dT%H:%MZ)"
for i in 1 2 3; do git push -q -f "https://x-access-token:${TOKEN}@github.com/${GITHUB_REPOSITORY}.git" data && exit 0; sleep $((i * 5)); done
exit 1
