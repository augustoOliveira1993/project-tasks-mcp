#!/usr/bin/env bash
set -eo pipefail

if (( EUID != 0 )); then
  echo 'Execute este script como root no servidor de produção.' >&2
  exit 1
fi

cd "${SOURCE_CHECKOUT:-/root/dev/ia/project-tasks-mcp}"
if [[ ! -r .env ]]; then
  echo 'Configure o .env de produção neste checkout antes do deploy.' >&2
  exit 1
fi

if [[ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]]; then
  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  nvm use 24
fi

if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)'; then
  echo 'Instale o Node.js 24 ou superior antes do deploy.' >&2
  exit 1
fi

if [[ $(git branch --show-current) != main ]]; then
  echo 'O checkout de produção precisa estar na branch main.' >&2
  exit 1
fi

git pull --ff-only origin main
command -v yarn >/dev/null || npm install --global yarn@1
command -v pm2 >/dev/null || npm install --global pm2

yarn install --frozen-lockfile --production=false
yarn build
pm2 startOrRestart ecosystem.config.cjs --only project-tasks-mcp --env production --update-env
pm2 save
pm2 describe project-tasks-mcp
