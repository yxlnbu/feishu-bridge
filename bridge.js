#!/usr/bin/env node
// === Feishu Bridge for Antigravity Remote Control ===
// Standalone service: connects Feishu ↔ Plugin Proxy API (localhost:3500)
// No modification to the plugin required. Survives plugin updates.

const lark = require('@larksuiteoapi/node-sdk');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');

// ── Config ───────────────────────────────────────────────────────────────────
const CONFIG_PATH = path.join(__dirname, 'config.json');
const LOG_PATH = path.join(__dirname, 'bridge.log');
let config;

try {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
} catch (e) {
    console.error('❌ 无法读取 config.json:', e.message);
    console.error('   请复制 config.example.json → config.json 并填写飞书凭据');
    process.exit(1);
}

const { appId, appSecret, chatId } = config.feishu || {};
const PROXY_URL = config.proxy?.url || 'http://localhost:3500';
const AUTH_KEY = config.proxy?.authKey || '';
const SOFT_LIMIT = config.cascade?.softLimit || 500;
const AUTO_CREATE = config.cascade?.autoCreateOnMessage !== false;

if (!appId || !appSecret || !chatId) {
    console.error('❌ 飞书凭据不完整。请在 config.json 中填写 feishu.appId, feishu.appSecret, feishu.chatId');
    process.exit(1);
}

// ── Logging ──────────────────────────────────────────────────────────────────
function log(level, msg) {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
    console.log(line);
    try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch {}
}

// ── State ────────────────────────────────────────────────────────────────────
let activeCascadeId = null;
let stepCount = 0;
let isBusy = false;
let proxyWs = null;
let proxyWsReconnectTimer = null;
let lastRelayedStepIndex = -1;
const startTime = Date.now();

// ── Proxy HTTP helpers ───────────────────────────────────────────────────────
function proxyHeaders() {
    const h = { 'Content-Type': 'application/json' };
    if (AUTH_KEY) h['X-Auth-Key'] = AUTH_KEY;
    return h;
}

async function proxyGet(path) {
    const res = await fetch(`${PROXY_URL}${path}`, {
        headers: proxyHeaders(),
        signal: AbortSignal.timeout(15000),
    });
    return res.json();
}

async function proxyPost(path, body = {}) {
    const res = await fetch(`${PROXY_URL}${path}`, {
        method: 'POST',
        headers: proxyHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
    });
    return res.json();
}

// ── Proxy WebSocket (real-time step updates) ─────────────────────────────────
let proxyWsKeepaliveStarted = false;

function connectProxyWs() {
    if (proxyWs && proxyWs.readyState <= 1) return; // already connected/connecting

    // Clear any pending reconnect timer
    if (proxyWsReconnectTimer) {
        clearTimeout(proxyWsReconnectTimer);
        proxyWsReconnectTimer = null;
    }

    const wsUrl = PROXY_URL.replace(/^http/, 'ws') + (AUTH_KEY ? `?auth_key=${AUTH_KEY}` : '');
    log('info', `Connecting to proxy WS: ${wsUrl.replace(/auth_key=.*/, 'auth_key=***')}`);

    proxyWs = new WebSocket(wsUrl);

    proxyWs.on('open', () => {
        log('info', '✅ Proxy WebSocket connected');
        // Subscribe to all events (live logs mode)
        proxyWs.send(JSON.stringify({ type: 'subscribe_all' }));
        // If we have an active cascade, subscribe to it
        if (activeCascadeId) {
            proxyWs.send(JSON.stringify({ type: 'set_conversation', conversationId: activeCascadeId }));
        }
    });

    proxyWs.on('message', (raw) => {
        try {
            const msg = JSON.parse(raw.toString());
            handleProxyWsMessage(msg);
        } catch {}
    });

    proxyWs.on('close', () => {
        log('info', 'Proxy WS disconnected, reconnecting in 5s...');
        proxyWsReconnectTimer = setTimeout(connectProxyWs, 5000);
    });

    proxyWs.on('error', (e) => {
        log('error', `Proxy WS error: ${e.message}`);
    });

    // Start keepalive interval only once
    if (!proxyWsKeepaliveStarted) {
        proxyWsKeepaliveStarted = true;
        setInterval(() => {
            if (proxyWs && proxyWs.readyState === WebSocket.OPEN) {
                proxyWs.send(JSON.stringify({ type: 'ping' }));
            }
        }, 20000);
    }
}

// ── Handle real-time step updates from proxy WS ──────────────────────────────
async function handleProxyWsMessage(msg) {
    // We DON'T relay steps in real-time because the agent sends many intermediate
    // plannerResponses (tool calls, "let me check...", etc). Instead, we wait for
    // the cascade to finish (IDLE) and then poll for the final response.

    // Track step count from WS broadcasts for status display
    if ((msg.type === 'steps_new' || msg.type === 'steps_delta') && msg.conversationId === activeCascadeId) {
        const newSteps = msg.steps || [];
        stepCount += newSteps.length;
    }

    // Cascade status change — when cascade finishes, poll for the final response
    if (msg.type === 'cascade_status' && msg.cascadeId === activeCascadeId) {
        const status = msg.status || '';
        log('info', `Cascade status: ${status}`);
        if (status === 'CASCADE_RUN_STATUS_IDLE' || status === 'CASCADE_RUN_STATUS_DONE' || status === 'CASCADE_RUN_STATUS_COMPLETED') {
            if (isBusy) {
                log('info', `Cascade completed (${status}), polling for final response...`);
                await pollAndRelayFinalResponse();
            }
        }
    }
}

// ── Extract readable content from a cascade step ─────────────────────────────
function extractStepContent(step) {
    // Agent's text responses are in plannerResponse.response
    if (step.plannerResponse) {
        const pr = step.plannerResponse;
        // Only relay text responses (not tool calls)
        if (pr.response && !pr.toolCalls) {
            return pr.response;
        }
        // Modified response (when agent edits its response)
        if (pr.modifiedResponse && !pr.toolCalls) {
            return pr.modifiedResponse;
        }
    }
    // NOTIFY_USER steps (legacy/alternative format)
    if (step.type === 'STEP_TYPE_NOTIFY_USER' || step.stepType === 'STEP_TYPE_NOTIFY_USER') {
        return step.content || step.text || step.message || '';
    }
    // Completed message or text content
    if (step.completedMessage || step.textContent) {
        return step.completedMessage || step.textContent;
    }
    return null;
}

// ── Poll for final response when WS didn't catch it ──────────────────────────
async function pollAndRelayFinalResponse() {
    if (!activeCascadeId) return;

    try {
        const data = await proxyGet(`/api/conversations/${activeCascadeId}/steps`);
        const steps = data.steps || [];

        // Find the last NOTIFY_USER step after our last relayed index
        for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i];
            const idx = step.index ?? i;
            if (idx <= lastRelayedStepIndex) break;

            const content = extractStepContent(step);
            if (content) {
                log('info', `Polled response (step ${idx}): ${content.substring(0, 80)}...`);
                await sendFeishuMessage(formatAgentResponse(content));
                lastRelayedStepIndex = idx;
                stepCount = Math.max(stepCount, idx + 1);
                isBusy = false;
                return;
            }
        }

        // No NOTIFY_USER found — agent finished silently
        if (isBusy) {
            await sendFeishuMessage('ℹ️ Agent 已完成任务（无需用户回复）');
            isBusy = false;
        }
    } catch (e) {
        log('error', `Poll failed: ${e.message}`);
        isBusy = false;
    }
}

// ── Feishu message formatting ────────────────────────────────────────────────
function formatAgentResponse(content) {
    return [
        `🤖 **[ANTIGRAVITY AGENT]**`,
        `━━━━━━━━━━━━━━━━━━━━━━`,
        `**Cascade:** #${shortId(activeCascadeId)} (step ${stepCount}/~${SOFT_LIMIT})`,
        `━━━━━━━━━━━━━━━━━━━━━━`,
        ``,
        content,
    ].join('\n');
}

function shortId(id) {
    return id ? id.substring(0, 8) : '--------';
}

// ── Feishu Client Setup ──────────────────────────────────────────────────────
const client = new lark.Client({
    appId,
    appSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
});

async function sendFeishuMessage(text) {
    try {
        log('info', `Sending to Feishu (${text.length} chars): "${text.substring(0, 60)}..."`);
        if (text.length <= 4000) {
            const result = await client.im.message.create({
                params: { receive_id_type: 'chat_id' },
                data: {
                    receive_id: chatId,
                    msg_type: 'text',
                    content: JSON.stringify({ text }),
                },
            });
            log('info', `✅ Feishu message sent: ${JSON.stringify(result?.data?.message_id || result?.code || 'ok').substring(0, 80)}`);
        } else {
            const chunks = text.match(/.{1,3900}/gs) || [text];
            for (const chunk of chunks) {
                await client.im.message.create({
                    params: { receive_id_type: 'chat_id' },
                    data: {
                        receive_id: chatId,
                        msg_type: 'text',
                        content: JSON.stringify({ text: chunk }),
                    },
                });
            }
            log('info', `✅ Feishu message sent (${chunks.length} chunks)`);
        }
    } catch (e) {
        log('error', `❌ Feishu send failed: ${e.message} ${JSON.stringify(e.response?.data || e.code || '').substring(0, 200)}`);
    }
}

// ── Extract text from Feishu message ─────────────────────────────────────────
function extractText(msgType, content) {
    try {
        const parsed = typeof content === 'string' ? JSON.parse(content) : content;
        if (msgType === 'text') return parsed.text || '';
        if (msgType === 'post') {
            const lines = [];
            const postContent = parsed.zh_cn || parsed.en_us || Object.values(parsed)[0];
            if (postContent?.content) {
                for (const line of postContent.content) {
                    for (const el of line) {
                        if (el.tag === 'text') lines.push(el.text || '');
                    }
                }
            }
            return lines.join(' ').trim();
        }
        return '';
    } catch {
        return typeof content === 'string' ? content : '';
    }
}

// ── Handle incoming Feishu messages ──────────────────────────────────────────
async function handleFeishuMessage(data) {
    const message = data?.message;
    if (!message) return;

    const msgChatId = message.chat_id;
    const sender = data.sender;
    const senderType = sender?.sender_type || '';

    // Ignore bot messages and messages from other chats
    if (senderType === 'app') return;
    if (msgChatId !== chatId) return;

    const text = extractText(message.message_type || 'text', message.content).trim();
    if (!text) return;

    const from = sender?.sender_id?.open_id || 'unknown';
    log('info', `📨 [${from}]: "${text.substring(0, 80)}"`);

    // Command handling
    if (text.startsWith('/')) {
        const parts = text.split(/\s+/);
        const cmd = parts[0].replace('/', '').toLowerCase();
        const args = parts.slice(1);
        await handleCommand(cmd, args);
        return;
    }

    // Regular message → send to cascade
    await sendToCascade(text);
}

// ── Commands ─────────────────────────────────────────────────────────────────
async function handleCommand(cmd, args) {
    switch (cmd) {
        case 'help':
            await sendFeishuMessage([
                '📖 **飞书 Bridge 命令**',
                '',
                '/help — 查看帮助',
                '/status — 查看状态',
                '/tunnel — 获取 Tunnel 地址',
                '/list — 列出所有 cascade 对话',
                '/switch <id> — 切换到指定 cascade',
                '/new — 创建新 cascade',
                '/workspaces — 列出工作区',
                '/accept — 接受代码更改',
                '/reject — 拒绝代码更改',
                '/stop — 停止 bridge',
                '',
                '直接发送消息即可与 AI Agent 对话。',
            ].join('\n'));
            break;

        case 'status': {
            let proxyStatus = '未连接';
            try {
                const s = await proxyGet('/api/status');
                proxyStatus = s.detected ? `已连接 (端口 ${s.port})` : '未检测到 IDE';
            } catch {}

            await sendFeishuMessage([
                `ℹ️ **Bridge 状态**`,
                ``,
                `🔗 插件代理: ${proxyStatus}`,
                `📡 Cascade: ${activeCascadeId ? `#${shortId(activeCascadeId)} (${stepCount} steps)` : '未激活'}`,
                `⏳ 忙碌: ${isBusy ? '是（等待 Agent 回复）' : '否'}`,
                `⏰ 运行时间: ${Math.floor((Date.now() - startTime) / 1000)}s`,
            ].join('\n'));
            break;
        }

        case 'list':
        case 'ls': {
            try {
                const convData = await proxyGet('/api/conversations');
                const summaries = convData.trajectorySummaries || {};
                const entries = Object.entries(summaries);
                if (entries.length === 0) {
                    await sendFeishuMessage('📭 没有 cascade 对话');
                    break;
                }
                // Sort by lastModifiedTime descending
                entries.sort((a, b) => {
                    const ta = Number(a[1].lastModifiedTime) || 0;
                    const tb = Number(b[1].lastModifiedTime) || 0;
                    return tb - ta;
                });
                const statusEmoji = {
                    'CASCADE_RUN_STATUS_IDLE': '🟢',
                    'CASCADE_RUN_STATUS_RUNNING': '🔄',
                    'CASCADE_RUN_STATUS_DONE': '✅',
                    'CASCADE_RUN_STATUS_COMPLETED': '✅',
                };
                const lines = entries.map(([id, info]) => {
                    const active = id === activeCascadeId ? ' ◀️ 当前' : '';
                    const emoji = statusEmoji[info.status] || '⚪';
                    return `${emoji} \`${id.substring(0, 8)}\` — ${info.stepCount || 0} 步${active}`;
                });
                await sendFeishuMessage([
                    `📋 **Cascade 对话列表** (${entries.length}个)`,
                    '',
                    ...lines,
                    '',
                    '使用 /switch <id前8位> 切换对话',
                ].join('\n'));
            } catch (e) {
                await sendFeishuMessage(`❌ 获取对话列表失败: ${e.message}`);
            }
            break;
        }

        case 'switch':
        case 'sw': {
            if (args.length === 0) {
                await sendFeishuMessage('❌ 用法: /switch <cascade id前8位>\n先用 /list 查看可用的对话。');
                break;
            }
            const targetId = args[0].toLowerCase();
            try {
                const convData = await proxyGet('/api/conversations');
                const summaries = convData.trajectorySummaries || {};
                const match = Object.entries(summaries).find(([id]) => id.toLowerCase().startsWith(targetId));
                if (!match) {
                    await sendFeishuMessage(`❌ 未找到以 \`${targetId}\` 开头的 cascade\n用 /list 查看可用的对话。`);
                    break;
                }
                const [fullId, info] = match;
                activeCascadeId = fullId;
                stepCount = info.stepCount || 0;
                lastRelayedStepIndex = stepCount; // Don't re-relay old steps
                isBusy = false;
                if (proxyWs && proxyWs.readyState === WebSocket.OPEN) {
                    proxyWs.send(JSON.stringify({ type: 'set_conversation', conversationId: activeCascadeId }));
                }
                await sendFeishuMessage(`🔀 已切换到 Cascade #${shortId(fullId)} (${stepCount} 步, 状态: ${info.status})`);
            } catch (e) {
                await sendFeishuMessage(`❌ 切换失败: ${e.message}`);
            }
            break;
        }

        case 'workspaces':
        case 'listws': {
            try {
                const ws = await proxyGet('/api/workspaces');
                if (ws.length === 0) {
                    await sendFeishuMessage('📭 没有检测到运行中的工作区');
                } else {
                    const lines = ws.map(w => `• ${w.workspaceName}${w.headless ? ' 🧠' : ''}`);
                    await sendFeishuMessage(`🖥️ **运行中的工作区:**\n${lines.join('\n')}`);
                }
            } catch (e) {
                await sendFeishuMessage(`❌ 获取工作区失败: ${e.message}`);
            }
            break;
        }

        case 'accept': {
            if (!activeCascadeId) {
                await sendFeishuMessage('❌ 没有活跃的 cascade');
                break;
            }
            try {
                await proxyPost(`/api/cascade/${activeCascadeId}/accept`);
                await sendFeishuMessage('✅ 已接受代码更改');
            } catch (e) {
                await sendFeishuMessage(`❌ Accept 失败: ${e.message}`);
            }
            break;
        }

        case 'reject': {
            if (!activeCascadeId) {
                await sendFeishuMessage('❌ 没有活跃的 cascade');
                break;
            }
            try {
                // Reject = cancel the cascade invocation
                await proxyPost(`/api/cascade/${activeCascadeId}/cancel`);
                await sendFeishuMessage('✅ 已拒绝/取消当前操作');
            } catch (e) {
                await sendFeishuMessage(`❌ Reject 失败: ${e.message}`);
            }
            break;
        }

        case 'new': {
            try {
                const result = await proxyPost('/api/cascade/start');
                activeCascadeId = result.cascadeId;
                stepCount = 0;
                lastRelayedStepIndex = -1;
                isBusy = false;
                // Subscribe to the new cascade on proxy WS
                if (proxyWs && proxyWs.readyState === WebSocket.OPEN) {
                    proxyWs.send(JSON.stringify({ type: 'set_conversation', conversationId: activeCascadeId }));
                }
                await sendFeishuMessage(`🆕 新 Cascade 已创建: #${shortId(activeCascadeId)}\n发送消息开始对话。`);
            } catch (e) {
                await sendFeishuMessage(`❌ 创建 Cascade 失败: ${e.message}`);
            }
            break;
        }

        case 'tunnel': {
            try {
                const { execSync } = require('child_process');
                // Search all Remote Control log files for tunnel URL
                const logDir = `${process.env.HOME}/.antigravity-server/data/logs`;
                const grepCmd = `grep -roh 'https://[a-z\-]*.trycloudflare.com' "${logDir}" 2>/dev/null | tail -1`;
                const tunnelUrl = execSync(grepCmd, { encoding: 'utf8', timeout: 5000 }).trim();
                if (tunnelUrl) {
                    await sendFeishuMessage([
                        '🌐 **Tunnel 地址**',
                        '',
                        tunnelUrl,
                        '',
                        '⚠️ 此地址在重启 Remote Control 后会变化',
                    ].join('\n'));
                } else {
                    await sendFeishuMessage('❌ 未找到 Tunnel 地址。请确认 Remote Control 插件已启动。');
                }
            } catch (e) {
                await sendFeishuMessage(`❌ 获取 Tunnel 地址失败: ${e.message}`);
            }
            break;
        }

        case 'stop':
            await sendFeishuMessage('🛑 Bridge 正在关闭...');
            log('info', 'Stop command received');
            process.exit(0);
            break;

        default:
            await sendFeishuMessage(`❓ 未知命令: /${cmd}\n输入 /help 查看可用命令。`);
    }
}

// ── Active polling for cascade response ──────────────────────────────────────
function startPollingForResponse(cascadeId) {
    let pollCount = 0;
    const maxPolls = 60; // 5 min max (60 x 5s)

    const timer = setInterval(async () => {
        pollCount++;
        if (!isBusy || activeCascadeId !== cascadeId || pollCount > maxPolls) {
            clearInterval(timer);
            if (pollCount > maxPolls && isBusy) {
                log('warn', 'Polling timeout (5 min), giving up');
                isBusy = false;
                await sendFeishuMessage('⏰ Agent 响应超时（5分钟）');
            }
            return;
        }

        try {
            // Use /api/conversations to check status (the per-cascade endpoint hangs)
            const convData = await proxyGet('/api/conversations');
            const summaries = convData.trajectorySummaries || {};
            const info = summaries[cascadeId];
            const status = info?.status || '';

            if (status === 'CASCADE_RUN_STATUS_IDLE' || status === 'CASCADE_RUN_STATUS_DONE' || status === 'CASCADE_RUN_STATUS_COMPLETED') {
                log('info', `Cascade ${shortId(cascadeId)} completed (${status}) after ${pollCount * 5}s, fetching response...`);
                clearInterval(timer);
                await pollAndRelayFinalResponse();
            }
        } catch (e) {
            // Proxy may be temporarily unavailable, keep trying
        }
    }, 5000);
}

// ── Send message to cascade ──────────────────────────────────────────────────
async function sendToCascade(text) {
    if (isBusy) {
        await sendFeishuMessage('⚠️ Agent 正在处理中，请等待回复后再发送新消息。');
        return;
    }

    try {
        // If no active cascade, create one
        if (!activeCascadeId && AUTO_CREATE) {
            log('info', 'No active cascade, creating new one...');
            const result = await proxyPost('/api/cascade/start');
            activeCascadeId = result.cascadeId;
            stepCount = 0;
            lastRelayedStepIndex = -1;
            if (proxyWs && proxyWs.readyState === WebSocket.OPEN) {
                proxyWs.send(JSON.stringify({ type: 'set_conversation', conversationId: activeCascadeId }));
            }
            log('info', `Created cascade: ${shortId(activeCascadeId)}`);
            await sendFeishuMessage(`🆕 新 Cascade: #${shortId(activeCascadeId)}`);
        }

        if (!activeCascadeId) {
            await sendFeishuMessage('❌ 没有活跃的 cascade。发送 /new 创建一个。');
            return;
        }

        // Reuse existing cascade — Antigravity cascades support continuing the conversation
        // User can explicitly create a new cascade with /new

        // Send message to cascade
        isBusy = true;
        await proxyPost('/api/cascade/send', {
            cascadeId: activeCascadeId,
            message: text,
        });
        log('info', `✓ Sent to cascade ${shortId(activeCascadeId)}: "${text.substring(0, 60)}"`);

        // Active polling — check cascade status every 5s until agent finishes
        startPollingForResponse(activeCascadeId);

    } catch (e) {
        isBusy = false;
        log('error', `Send failed: ${e.message}`);
        await sendFeishuMessage(`❌ 发送失败: ${e.message}`);
    }
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    log('info', '=== Feishu Bridge for Antigravity Remote Control ===');
    log('info', `Proxy: ${PROXY_URL}`);
    log('info', `Feishu App: ${appId.substring(0, 8)}...`);
    log('info', `Chat: ${chatId.substring(0, 8)}...`);

    // Save PID for stop command
    fs.writeFileSync('/tmp/feishu-bridge.pid', String(process.pid));

    // Connect to proxy WebSocket for real-time updates
    connectProxyWs();

    // Check if proxy is reachable
    try {
        const status = await proxyGet('/api/status');
        log('info', `Proxy status: ${status.detected ? 'IDE detected' : 'IDE not detected'}`);
    } catch (e) {
        log('warn', `Proxy not reachable: ${e.message} — will keep trying`);
    }

    // Do NOT auto-latch to existing cascades — they belong to the IDE's active
    // conversations. Feishu bridge will create its own cascade on first message.
    log('info', 'No cascade latched — will create one on first Feishu message or /new command');

    // Start Feishu WebSocket listener
    const eventDispatcher = new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
            try {
                await handleFeishuMessage(data);
            } catch (e) {
                log('error', `Message handler error: ${e.message}`);
            }
        },
    });

    const wsClient = new lark.WSClient({
        appId,
        appSecret,
        eventDispatcher,
    });

    wsClient.start({ eventDispatcher });
    log('info', '✅ Feishu WebSocket listener started');

    // Send startup message to Feishu
    await sendFeishuMessage([
        `🚀 **Feishu Bridge 已启动**`,
        ``,
        `🔗 插件代理: ${PROXY_URL}`,
        `📡 Cascade: ${activeCascadeId ? `#${shortId(activeCascadeId)}` : '等待中...'}`,
        ``,
        `直接发消息即可与 AI Agent 对话。`,
        `输入 /help 查看所有命令。`,
    ].join('\n'));

    // Keepalive
    setInterval(() => {
        fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [heartbeat] alive\n`);
    }, 60000);
}

// ── Graceful shutdown ────────────────────────────────────────────────────────
process.on('SIGINT', async () => {
    log('info', 'SIGINT received, shutting down...');
    try { await sendFeishuMessage('🛑 Feishu Bridge 已关闭'); } catch {}
    if (proxyWs) proxyWs.close();
    clearTimeout(proxyWsReconnectTimer);
    process.exit(0);
});

process.on('SIGTERM', async () => {
    log('info', 'SIGTERM received, shutting down...');
    try { await sendFeishuMessage('🛑 Feishu Bridge 已关闭'); } catch {}
    if (proxyWs) proxyWs.close();
    clearTimeout(proxyWsReconnectTimer);
    process.exit(0);
});

main().catch(e => {
    log('error', `Fatal: ${e.message}`);
    console.error(e.stack);
    process.exit(1);
});
