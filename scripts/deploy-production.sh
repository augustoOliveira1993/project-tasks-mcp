#!/usr/bin/env bash
set -euo pipefail

app_user=projecttasks
app_home=/home/projecttasks
source_checkout=${SOURCE_CHECKOUT:-/root/dev/ia/project-tasks-mcp}
node_source=${NODE_SOURCE:-/root/.nvm/versions/node/v24.22.3}
node_target="$app_home/.local/node24"

if (( EUID != 0 )); then
  echo 'Execute este script como root. O aplicativo roda como projecttasks.' >&2
  exit 1
fi

id "$app_user" >/dev/null
test -d "$app_home/project-tasks-mcp/.git"
test -x "$node_source/bin/node"
test -d "$node_source/lib/node_modules/npm"

git -C "$source_checkout" switch main
git -C "$source_checkout" pull --ff-only origin main

# Usa as credenciais Git do checkout original e publica apenas a revisão Git.
transfer_dir=$(mktemp -d)
trap 'rm -f -- "$transfer_dir/main.bundle"; rmdir -- "$transfer_dir"' EXIT
git -C "$source_checkout" bundle create "$transfer_dir/main.bundle" refs/heads/main
chown "$app_user" "$transfer_dir" "$transfer_dir/main.bundle"
chmod 0400 "$transfer_dir/main.bundle"

install -d -o "$app_user" -g "$(id -gn "$app_user")" "$app_home/.local" "$node_target"
rsync -a --chown="$app_user:$(id -gn "$app_user")" \
  --include='/bin/' --include='/bin/node' --include='/bin/npm' \
  --include='/lib/' --include='/lib/node_modules/' \
  --include='/lib/node_modules/npm/***' --exclude='*' \
  "$node_source/" "$node_target/"

runuser -u "$app_user" -- bash -c '
  set -euo pipefail
  export HOME=/home/projecttasks
  export PATH="$HOME/.local/node24/bin:$PATH"
  cd "$HOME/project-tasks-mcp"

  git switch main
  git pull --ff-only "$1" refs/heads/main

  if ! command -v yarn >/dev/null || ! command -v pm2 >/dev/null; then
    npm install --global yarn@1 pm2
  fi

  if pm2 describe project-tasks-mcp >/dev/null 2>&1; then
    yarn install --frozen-lockfile --production=false
    yarn deploy:pm2
    pm2 save
  else
    node scripts/setup-environment.mjs
  fi

  pm2 status
' deploy-production "$transfer_dir/main.bundle"
