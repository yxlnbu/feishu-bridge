# 🤖 Feishu Bridge for Antigravity Remote Control

通过飞书群远程控制 IDE 中的 AI Agent（Antigravity Cascade）。

## 功能

- 📱 在飞书群中与 AI Agent 实时对话
- 🔄 自动创建和管理 Cascade 对话
- 🔀 切换多个 Cascade 对话
- ✅ 远程接受/拒绝代码更改
- 🌐 获取 Cloudflare Tunnel 地址
- 📡 独立服务，不修改插件代码，插件更新不受影响

## 架构

```
┌─────────────────────┐           ┌──────────────────┐           ┌──────────┐
│  Antigravity IDE    │  HTTP/WS  │  feishu-bridge/  │  飞书 WS  │  飞书群   │
│  Remote Control     │◄──:3500──►│  bridge.js       │◄─────────►│  📱 手机  │
│  (不修改，可更新)     │           │  (独立服务)       │           │          │
└─────────────────────┘           └──────────────────┘           └──────────┘
```

## 快速开始

### 前提条件

- **Node.js** ≥ 18
- **Antigravity IDE** + Remote Control 插件
- **飞书自建应用**（需要 `im:message:send_as_read`、`im:message:receive_v1` 权限）

### 1. 安装

```bash
git clone https://github.com/yxlnbu/feishu-bridge.git
cd feishu-bridge
npm install
```

### 2. 配置

编辑 `config.json`，填入你的飞书应用凭据：

```json
{
  "feishu": {
    "appId": "cli_xxxx",
    "appSecret": "xxxx",
    "chatId": "oc_xxxx"
  },
  "proxy": {
    "url": "http://localhost:3500",
    "authKey": ""
  }
}
```

| 字段 | 说明 | 获取方式 |
|------|------|---------|
| `appId` | 飞书应用 ID | [飞书开发者后台](https://open.feishu.cn/app) → 凭证与基础信息 |
| `appSecret` | 飞书应用密钥 | 同上 |
| `chatId` | 飞书群 ID | 群设置 → 群信息 → 群号 |

### 3. 启动

```bash
# 确保 Remote Control 插件已启动 (Ctrl+Shift+R)
node bridge.js
```

### 4. 开机自启（可选）

```bash
bash install.sh
systemctl --user status feishu-bridge
```

## 飞书命令

| 命令 | 说明 |
|------|------|
| `/help` | 查看所有命令 |
| `/status` | 查看 Bridge 和 Cascade 状态 |
| `/tunnel` | 获取当前 Cloudflare Tunnel 地址 |
| `/list` | 列出所有 Cascade 对话 |
| `/switch <id>` | 切换到指定 Cascade（ID 前 8 位） |
| `/new` | 创建新 Cascade |
| `/accept` | 接受代码更改 |
| `/reject` | 拒绝代码更改 |
| `/stop` | 停止 Bridge |
| 普通消息 | 发送给 AI Agent |

## 飞书应用配置

1. 前往 [飞书开发者后台](https://open.feishu.cn/app) 创建自建应用
2. 添加「机器人」能力
3. 添加权限：`im:message`、`im:message:send_as_read`
4. 在「事件与回调」→ 订阅方式选择 **使用长连接接收事件**
5. 添加事件订阅：`im.message.receive_v1`
6. 将机器人添加到目标群组
7. 发布应用版本

## 迁移到新电脑

```bash
# 打包
tar czf feishu-bridge.tar.gz feishu-bridge/{bridge.js,config.json,package.json,install.sh}

# 在新电脑解压并安装
tar xzf feishu-bridge.tar.gz
cd feishu-bridge && npm install

# 启动 (确保 Antigravity IDE + Remote Control 已运行)
node bridge.js
```

> `config.json` 中的飞书凭据无需更改（跟着飞书应用走）。

## License

MIT
