#!/bin/bash
# omamori-Bot 本番ディレクトリで実行すると、最新 main を取得して反映・再起動する。
# 本番ディレクトリは git クローンではない前提（一時 clone して rsync でコードだけ同期）。
# 保持対象: dist/（DB等） / config.json / .env
set -uo pipefail

if [ "${UPDATE_SH_REEXEC:-}" != "1" ]; then
  APP_DIR="$(cd "$(dirname "$0")" && pwd)"
  TMP_SELF="$(mktemp /tmp/omamori-update-XXXXXX.sh)"
  cp "$0" "$TMP_SELF"
  UPDATE_SH_REEXEC=1 UPDATE_APP_DIR="$APP_DIR" exec bash "$TMP_SELF" "$@"
fi
APP_DIR="${UPDATE_APP_DIR:?}"
cd "$APP_DIR" || { echo "ERROR: $APP_DIR に移動できない"; exit 1; }

LOG_DIR="$HOME/logs/$(date +%Y-%m)"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/omamori-bot-update-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG") 2>&1
echo "=== omamori-Bot update $(date '+%Y-%m-%d %H:%M:%S') dir=$APP_DIR ==="

CLONE_DIR="$(mktemp -d /tmp/omamori-bot-clone-XXXXXX)"
trap 'rm -rf "$CLONE_DIR"' EXIT

echo "--- 最新 main を取得 ---"
git clone --depth 1 https://github.com/wamom-question/omamori-Bot.git "$CLONE_DIR/repo" \
  || { echo "ERROR: clone 失敗"; exit 1; }

echo "--- コード同期（保持対象は除外） ---"
rsync -a --delete \
  --exclude '/.git/' \
  --exclude '/dist/' \
  --exclude '/config.json' \
  --exclude '/.env' \
  --exclude 'node_modules/' \
  "$CLONE_DIR/repo/" "$APP_DIR/" \
  || { echo "ERROR: rsync 失敗"; exit 1; }

echo "--- .env 確認 ---"
if [ ! -f .env ]; then
  echo "ERROR: .env がありません。DISCORD_BOT_TOKEN と AREA_HASH_SECRET（32文字以上）を書いてから再実行してください"
  exit 1
fi
if ! grep -qE '^AREA_HASH_SECRET=.{32,}' .env; then
  echo "ERROR: .env の AREA_HASH_SECRET が未設定か短すぎます（32文字以上必須）。中止します"
  echo "  例: AREA_HASH_SECRET=\$(openssl rand -hex 32) で生成して .env に追記"
  echo "  注意: この値を失うと既存の登録地域が復元できません。バックアップを取ってください"
  exit 1
fi
if ! grep -qE '^DISCORD_BOT_TOKEN=.+' .env; then
  echo "ERROR: .env に DISCORD_BOT_TOKEN がありません。中止します"
  exit 1
fi

echo "--- 再ビルド・起動 ---"
docker compose up -d --build || { echo "ERROR: docker compose up 失敗"; exit 1; }
sleep 20
docker compose ps
echo "--- ログ末尾 ---"
docker compose logs --tail 40
echo "=== 完了 ==="
