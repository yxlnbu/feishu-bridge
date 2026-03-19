#!/bin/bash
# === Feishu Bridge 安装脚本 ===
# 安装依赖 + 创建 systemd user service（开机自启）

set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "📦 安装依赖..."

# Find node/npm — prefer system, fallback to Antigravity's bundled node
if command -v npm &>/dev/null; then
    NPM=npm
    NODE=node
elif [ -f /tmp/node-v22.12.0-linux-x64/bin/npm ]; then
    NPM=/tmp/node-v22.12.0-linux-x64/bin/npm
    NODE=/tmp/node-v22.12.0-linux-x64/bin/node
else
    echo "❌ 未找到 npm。请先安装 Node.js >= 18"
    echo "   推荐: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt install -y nodejs"
    exit 1
fi

cd "$SCRIPT_DIR"
$NPM install

echo ""
echo "✅ 依赖安装完成"
echo ""

# Check config
if ! grep -q '"appId":' config.json 2>/dev/null || grep -q '"appId": ""' config.json; then
    echo "⚠️  请编辑 config.json 填写飞书凭据:"
    echo "   $SCRIPT_DIR/config.json"
    echo ""
fi

# Create systemd user service
SYSTEMD_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SYSTEMD_DIR/feishu-bridge.service"
mkdir -p "$SYSTEMD_DIR"

cat > "$SERVICE_FILE" << EOF
[Unit]
Description=Feishu Bridge for Antigravity Remote Control
After=network.target

[Service]
Type=simple
WorkingDirectory=$SCRIPT_DIR
ExecStart=$NODE $SCRIPT_DIR/bridge.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
EOF

# Enable and start
systemctl --user daemon-reload
systemctl --user enable feishu-bridge.service
echo "✅ systemd service 已创建: feishu-bridge.service"
echo ""
echo "常用命令:"
echo "  启动:   systemctl --user start feishu-bridge"
echo "  停止:   systemctl --user stop feishu-bridge"
echo "  状态:   systemctl --user status feishu-bridge"
echo "  日志:   journalctl --user -u feishu-bridge -f"
echo "  手动运行: $NODE $SCRIPT_DIR/bridge.js"
echo ""
echo "🎉 安装完成！编辑 config.json 后运行:"
echo "   systemctl --user start feishu-bridge"
