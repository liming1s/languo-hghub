#!/bin/bash
# WARP 看门狗：核对连接状态与实际可达性，异常就重连，必要时重启服务
# 由 warp-watchdog.timer 每 60 秒拉起一次

LOG=/var/log/warp-watchdog.log
PROBE_IP=99.84.41.9
PROBE_URL="https://huangguoai.com/api/site/categories/video"

log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

# 日志超过 1MB 就截断，避免塞满磁盘
if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG")" -gt 1048576 ]; then
  tail -c 200000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

probe() {
  local code
  code=$(curl -s -o /dev/null -m 12 \
    --socks5 127.0.0.1:40000 \
    --resolve "huangguoai.com:443:$PROBE_IP" \
    -w '%{http_code}' "$PROBE_URL" 2>/dev/null)
  [ "$code" = "200" ]
}

status_line() { warp-cli --accept-tos status 2>&1 | grep -E 'Status update|Network' | tr '\n' ' '; }

# 1. 一切正常就直接退出（正常路径不写日志，避免刷屏）
if warp-cli --accept-tos status 2>/dev/null | grep -q 'Connected' \
   && ss -lnt 2>/dev/null | grep -q '127.0.0.1:40000' \
   && probe; then
  exit 0
fi

log "异常：$(status_line)"

# 2. 先尝试重新连接
warp-cli --accept-tos connect >/dev/null 2>&1
sleep 8
if probe; then
  log "已通过 warp-cli connect 恢复"
  exit 0
fi

# 3. 还不行就重启服务再连
log "connect 未生效，重启 warp-svc"
systemctl restart warp-svc >/dev/null 2>&1
sleep 10
warp-cli --accept-tos connect >/dev/null 2>&1
sleep 8
if probe; then
  log "已通过重启 warp-svc 恢复"
  exit 0
fi

log "仍不可用：$(status_line)"
exit 1
