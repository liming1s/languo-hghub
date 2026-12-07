#!/usr/bin/env bash
# WARP WireGuard 独立出口（黄果专用）
# 用途：服务器所在网络无法直连黄果的 CloudFront IP，需要海外出口
# 特点：只把黄果用的 CloudFront 网段路由进 WARP，其它流量保持原样
#
# 部署步骤（Ubuntu 22.04）：
#   1. apt install -y wireguard-tools
#   2. 下载 wgcf（github release，国内需走镜像）
#      curl -sL -o /opt/wgcf/wgcf https://ghfast.top/https://github.com/ViRb3/wgcf/releases/download/v2.2.22/wgcf_2.2.22_linux_amd64
#   3. cd /opt/wgcf && chmod +x wgcf && ./wgcf register --accept-tos && ./wgcf generate
#   4. bash deploy/wgcf-warp.sh   # 本脚本
#   5. wg-quick up wgcf && systemctl enable wg-quick@wgcf
#
# 关键坑：
#   - Endpoint 必须用固定 IP（engage.cloudflareclient.com 解析出来是 IPv6，国内不通）
#   - 162.159.192.1:2408 在国内多数机房被墙，188.114.98.224:2408 实测可用
#   - 提取私钥不要用 cut -d= ，base64 尾部有 = 会被截断，用 sed
#   - AllowedIPs 只写需要的网段，写 0.0.0.0/0 会把整机流量都绕出去

set -euo pipefail

PROFILE=/opt/wgcf/wgcf-profile.conf
CONF=/etc/wireguard/wgcf.conf

if [ ! -f "$PROFILE" ]; then
  echo "缺少 $PROFILE，先跑 wgcf generate" >&2
  exit 1
fi

PRIV=$(grep '^PrivateKey' "$PROFILE" | sed 's/^PrivateKey *= *//' | tr -d '\r')
PUB=$(grep '^PublicKey' "$PROFILE" | sed 's/^PublicKey *= *//' | tr -d '\r')

cat > "$CONF" <<EOF
[Interface]
PrivateKey = $PRIV
Address = 172.16.0.2/32
MTU = 1280

[Peer]
PublicKey = $PUB
# 黄果的 CloudFront 网段（AWS 边缘节点）
AllowedIPs = 99.84.41.0/24, 99.84.40.0/23, 18.160.0.0/15, 13.32.0.0/15
Endpoint = 188.114.98.224:2408
PersistentKeepalive = 25
EOF

chmod 600 "$CONF"
echo "已写入 $CONF"
echo "下一步：wg-quick up wgcf && systemctl enable wg-quick@wgcf"
echo "验证：wg show wgcf | grep handshake  （应看到 latest handshake）"
echo "     curl -s -o /dev/null -w '%{http_code}\\n' --interface wgcf --resolve huangguoai.com:443:99.84.41.9 https://huangguoai.com/"
