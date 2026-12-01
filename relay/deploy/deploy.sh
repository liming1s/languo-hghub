#!/usr/bin/env bash
# 蓝果短剧中转服务 · 一键部署（Ubuntu/Debian/CentOS，root 或 sudo）
#
# 用法：
#   1) 把 languo-relay-1.0.4.zip 传到服务器： scp languo-relay-1.0.4.zip root@IP:/root/
#   2) 上传本脚本：                            scp deploy.sh root@IP:/root/
#   3) 执行：                                  bash /root/deploy.sh /root/languo-relay-1.0.4.zip
#
# 可选环境变量：
#   DOMAIN=relay.example.com   有域名就填，脚本会用 Caddy 自动签 HTTPS
#   PORT=8787                  服务监听端口
#   ADMIN_PASSWORD=xxx         不填则随机生成并打印
set -euo pipefail

ZIP="${1:-}"
APP_DIR=/opt/languo-relay
PORT="${PORT:-8787}"
DOMAIN="${DOMAIN:-}"

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }

[ -n "$ZIP" ] || { echo "用法: bash deploy.sh /path/to/languo-relay-1.0.4.zip"; exit 1; }
[ -f "$ZIP" ] || { echo "找不到文件: $ZIP"; exit 1; }

if [ "$(id -u)" = "0" ]; then SUDO=""; else SUDO="sudo"; fi

log "1/6 安装基础依赖"
if command -v apt-get >/dev/null 2>&1; then
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq curl unzip ca-certificates >/dev/null
elif command -v dnf >/dev/null 2>&1; then
  $SUDO dnf install -y -q curl unzip ca-certificates >/dev/null
elif command -v yum >/dev/null 2>&1; then
  $SUDO yum install -y -q curl unzip ca-certificates >/dev/null
else
  warn "未知包管理器，跳过依赖安装"
fi

log "2/6 检查 Node.js（需要 >= 18）"
need_node=1
if command -v node >/dev/null 2>&1; then
  major=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$major" -ge 18 ]; then need_node=0; fi
fi
if [ "$need_node" = "1" ]; then
  warn "未找到 Node 18+，用 NodeSource 安装 Node 20"
  curl -fsSL https://deb.nodesource.com/setup_20.x | $SUDO bash -
  $SUDO apt-get install -y -qq nodejs >/dev/null
fi
node --version

log "3/6 解包到 $APP_DIR"
$SUDO mkdir -p "$APP_DIR"
$SUDO rm -rf "$APP_DIR"/*
$SUDO unzip -q -o "$ZIP" -d "$APP_DIR"
cd "$APP_DIR"
if [ -f package-lock.json ]; then
  npm ci --omit=dev --silent || npm install --omit=dev --silent
else
  npm install --omit=dev --silent
fi

log "4/6 生成配置"
if [ ! -f "$APP_DIR/.env" ]; then
  PW="${ADMIN_PASSWORD:-$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)}"
  cat > "$APP_DIR/.env" <<EOF
ADMIN_PASSWORD=$PW
PORT=$PORT
HOST=127.0.0.1
DATA_DIR=$APP_DIR/data
SESSION_HOURS=12
UPSTREAM_SITE=https://languodrama.com
UPSTREAM_API=https://api1.languotv.com
CACHE_HOME_SEC=300
CACHE_LIST_SEC=120
CACHE_DETAIL_SEC=60
CACHE_PLAY_SEC=30
LICENSE_DEFAULT_DAYS=30
LICENSE_QUOTA_PER_MIN=120
EOF
  chmod 600 "$APP_DIR/.env"
  log "后台密码（记下来，可改 $APP_DIR/.env）：$PW"
else
  log "已有 .env，保持不动"
fi
mkdir -p "$APP_DIR/data"

log "5/6 注册 systemd 服务"
$SUDO tee /etc/systemd/system/languo-relay.service >/dev/null <<EOF
[Unit]
Description=languo relay (HGhub source relay + license admin)
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=$(command -v node) src/server.mjs
Restart=always
RestartSec=3
User=root

[Install]
WantedBy=multi-user.target
EOF
$SUDO systemctl daemon-reload
$SUDO systemctl enable --now languo-relay >/dev/null
sleep 2
$SUDO systemctl --no-pager --lines=0 status languo-relay || true

log "6/6 健康检查"
if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null; then
  log "本地健康检查通过"
else
  warn "本地健康检查失败，看日志：journalctl -u languo-relay -n 50"
fi

if [ -n "$DOMAIN" ]; then
  log "配置 Caddy 反代 + 自动 HTTPS：$DOMAIN"
  if ! command -v caddy >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      $SUDO apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https >/dev/null
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | $SUDO gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | $SUDO tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
      $SUDO apt-get update -qq
      $SUDO apt-get install -y -qq caddy >/dev/null
    else
      warn "请手动安装 caddy 后重跑"
    fi
  fi
  $SUDO tee /etc/caddy/Caddyfile >/dev/null <<EOF
$DOMAIN {
    encode gzip
    reverse_proxy 127.0.0.1:$PORT
}
EOF
  $SUDO systemctl reload caddy || $SUDO systemctl restart caddy
  log "公网地址：https://$DOMAIN"
  log "订阅链接：https://$DOMAIN/pub/languo.json（把 manifest 与 js 放进 data/published/）"
else
  warn "没给 DOMAIN：服务只监听 127.0.0.1:$PORT"
  echo
  echo "三种对外暴露方式，任选："
  echo "  A. 有域名：DOMAIN=relay.example.com bash $0 $ZIP   （会装 Caddy 自动 HTTPS）"
  echo "  B. 没域名但想用 HTTPS：用 sslip.io，例如 $(curl -fsS https://api.ipify.org 2>/dev/null | tr '.' '-').sslip.io"
  echo "  C. 保持现在的 Cloudflare 隧道模式"
fi

echo
log "完成"
echo "  数据目录  $APP_DIR/data"
echo "  后台      http://127.0.0.1:$PORT/admin"
echo "  日志      journalctl -u languo-relay -f"
echo "  备份      tar czf ~/relay-$(date +%F).tgz -C $APP_DIR data"
