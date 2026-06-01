const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const HTML_DIR = __dirname;
const EXPORT_DIR = path.join(ROOT_DIR, 'data', 'backup', 'ai', 'chatgpt-export');
const PROMPT_DIR = path.join(HTML_DIR, 'promts');
const PORT = Number(process.env.PORT || 8787);

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
};

function sendJson(res, statusCode, payload) {
    applyCors(res);
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

function corsHeaders() {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
        'Access-Control-Max-Age': '86400',
    };
}

function applyCors(res) {
    Object.entries(corsHeaders()).forEach(([key, value]) => {
        res.setHeader(key, value);
    });
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > 10 * 1024 * 1024) {
                reject(new Error('请求体过大'));
                req.destroy();
            }
        });
        req.on('end', () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch (error) {
                reject(new Error('JSON 解析失败'));
            }
        });
        req.on('error', reject);
    });
}

function safeResolve(baseDir, relativePath) {
    const resolved = path.resolve(baseDir, relativePath || '');
    if (!resolved.startsWith(path.resolve(baseDir))) {
        throw new Error('非法路径');
    }
    return resolved;
}

function listJsonFiles(dir) {
    if (!fs.existsSync(dir)) return [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries.flatMap(entry => {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) return listJsonFiles(fullPath);
        if (!entry.isFile() || !entry.name.endsWith('.json')) return [];
        const stat = fs.statSync(fullPath);
        return [{
            id: path.relative(EXPORT_DIR, fullPath).replace(/\\/g, '/'),
            name: entry.name,
            path: path.relative(ROOT_DIR, fullPath).replace(/\\/g, '/'),
            size: stat.size,
            updatedAt: stat.mtime.toISOString(),
        }];
    });
}

function parseExportFile(fileId) {
    const filePath = safeResolve(EXPORT_DIR, fileId);
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    const files = Array.isArray(data.files) ? data.files : [];
    const conversations = files
        .filter(file => file.path?.endsWith('.json') && file.content)
        .map(file => {
            try {
                const conversation = JSON.parse(file.content);
                const messages = extractConversationMessages(conversation);
                return {
                    id: conversation.conversation_id || file.path,
                    path: file.path,
                    title: conversation.title || file.path.replace(/\.json$/i, ''),
                    updateTime: conversation.update_time || conversation.create_time || null,
                    messageCount: messages.length,
                    preview: messages.find(item => item.role === 'user')?.content?.slice(0, 160) || '',
                };
            } catch (_) {
                return null;
            }
        })
        .filter(Boolean)
        .sort((a, b) => Number(b.updateTime || 0) - Number(a.updateTime || 0));
    return { data, conversations, filePath };
}

function loadConversation(fileId, conversationPath) {
    const parsed = parseExportFile(fileId);
    const item = parsed.data.files.find(file => file.path === conversationPath);
    if (!item) throw new Error('会话不存在');
    const conversation = JSON.parse(item.content);
    return {
        exportFile: fileId,
        path: conversationPath,
        conversation,
        messages: extractConversationMessages(conversation),
    };
}

function extractTextFromContent(content) {
    if (!content) return '';
    if (content.content_type === 'text' && Array.isArray(content.parts)) {
        return content.parts.map(part => typeof part === 'string' ? part : part?.text || '').filter(Boolean).join('\n');
    }
    if (content.content_type === 'multimodal_text' && Array.isArray(content.parts)) {
        return content.parts.map(part => typeof part === 'string' ? part : part?.text || '').filter(Boolean).join('\n');
    }
    if (content.content_type === 'user_editable_context') return '';
    if (typeof content.content === 'string') return content.content;
    return '';
}

function extractConversationMessages(conversation) {
    const mapping = conversation?.mapping || {};
    const rootId = mapping['client-created-root'] ? 'client-created-root' : Object.keys(mapping).find(id => !mapping[id]?.parent);
    const visited = new Set();
    const messages = [];

    function walk(nodeId) {
        if (!nodeId || visited.has(nodeId)) return;
        visited.add(nodeId);
        const node = mapping[nodeId];
        if (!node) return;
        const message = node.message;
        const role = message?.author?.role;
        const hidden = message?.metadata?.is_visually_hidden_from_conversation ||
            message?.metadata?.is_user_system_message ||
            message?.metadata?.is_contextual_answers_system_message;
        if ((role === 'user' || role === 'assistant') && !hidden) {
            const content = extractTextFromContent(message.content).trim();
            if (content) {
                messages.push({
                    id: message.id || node.id,
                    role,
                    content,
                    createTime: message.create_time || null,
                });
            }
        }
        (node.children || []).forEach(walk);
    }

    if (rootId) walk(rootId);
    else Object.keys(mapping).forEach(walk);
    return messages;
}

function createMessageNode(role, content, parentId) {
    const id = crypto.randomUUID();
    const now = Date.now() / 1000;
    return {
        id,
        node: {
            id,
            message: {
                id,
                author: { role, name: null, metadata: {} },
                create_time: now,
                update_time: null,
                content: { content_type: 'text', parts: [content] },
                status: 'finished_successfully',
                end_turn: role === 'assistant',
                weight: 1,
                metadata: { can_save: true, source: 'local_html_reader' },
                recipient: 'all',
                channel: role === 'assistant' ? 'final' : null,
            },
            parent: parentId,
            children: [],
        },
    };
}

function appendTurnToConversation(conversation, userText, assistantText) {
    const copy = JSON.parse(JSON.stringify(conversation));
    copy.mapping = copy.mapping || {};
    const parentId = copy.current_node || Object.keys(copy.mapping).find(id => copy.mapping[id]?.children?.length === 0) || 'client-created-root';
    if (!copy.mapping[parentId]) {
        copy.mapping[parentId] = { id: parentId, message: null, parent: null, children: [] };
    }
    const userNode = createMessageNode('user', userText, parentId);
    const assistantNode = createMessageNode('assistant', assistantText, userNode.id);
    copy.mapping[parentId].children = copy.mapping[parentId].children || [];
    copy.mapping[parentId].children.push(userNode.id);
    userNode.node.children.push(assistantNode.id);
    copy.mapping[userNode.id] = userNode.node;
    copy.mapping[assistantNode.id] = assistantNode.node;
    copy.current_node = assistantNode.id;
    copy.update_time = Date.now() / 1000;
    return copy;
}

function saveConversation(fileId, conversationPath, conversation) {
    const parsed = parseExportFile(fileId);
    const item = parsed.data.files.find(file => file.path === conversationPath);
    if (!item) throw new Error('会话不存在');
    item.content = JSON.stringify(conversation, null, 2);
    parsed.data.exported_at = new Date().toISOString();
    fs.writeFileSync(parsed.filePath, JSON.stringify(parsed.data, null, 2), 'utf8');
}

function buildChatCompletionsUrl(baseUrl) {
    const clean = String(baseUrl || '').replace(/\/$/, '');
    if (clean.endsWith('/chat/completions')) return clean;
    return `${clean}/chat/completions`;
}

function getAssistantTextFromResponse(data) {
    return data?.choices?.[0]?.message?.content || data?.choices?.[0]?.text || '';
}

function promptTitleFromId(id) {
    const titles = {
        summary: '一键总结',
        wechat_article: '公众号文章编写',
    };
    return titles[id] || id.replace(/[-_]/g, ' ');
}

function listPromptFiles() {
    if (!fs.existsSync(PROMPT_DIR)) return [];
    return fs.readdirSync(PROMPT_DIR, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
        .map(entry => {
            const id = entry.name.replace(/\.md$/i, '');
            return {
                id,
                title: promptTitleFromId(id),
                path: `promts/${entry.name}`,
            };
        });
}

function validatePromptId(id) {
    if (!/^[a-zA-Z0-9_-]+$/.test(String(id || ''))) {
        throw new Error('非法提示词 ID');
    }
    return id;
}

function readPrompt(id) {
    const filename = `${validatePromptId(id)}.md`;
    const filePath = safeResolve(PROMPT_DIR, filename);
    if (!fs.existsSync(filePath)) throw new Error('提示词不存在');
    return fs.readFileSync(filePath, 'utf8');
}

function savePrompt(id, content) {
    if (!fs.existsSync(PROMPT_DIR)) fs.mkdirSync(PROMPT_DIR, { recursive: true });
    const filename = `${validatePromptId(id)}.md`;
    const filePath = safeResolve(PROMPT_DIR, filename);
    fs.writeFileSync(filePath, String(content || ''), 'utf8');
    return { id, title: promptTitleFromId(id), path: `promts/${filename}` };
}

function buildProviderPayload(body, stream) {
    return {
        model: body.model,
        messages: body.messages,
        temperature: Number(body.temperature ?? 0.7),
        stream,
    };
}

async function proxyJsonChat(res, body) {
    const response = await fetch(buildChatCompletionsUrl(body.baseUrl), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${body.apiKey}`,
        },
        body: JSON.stringify(buildProviderPayload(body, false)),
    });
    const data = await response.json();
    if (!response.ok) return sendJson(res, response.status, data);
    sendJson(res, 200, { content: getAssistantTextFromResponse(data), raw: data });
}

async function testAiConfig(res, body) {
    const response = await fetch(buildChatCompletionsUrl(body.baseUrl), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${body.apiKey}`,
        },
        body: JSON.stringify({
            model: body.model,
            messages: [{ role: 'user', content: '请只回复 OK，用于测试模型连接。' }],
            stream: false,
        }),
    });
    const data = await response.json().catch(async () => ({ error: await response.text() }));
    if (!response.ok) return sendJson(res, response.status, data);
    sendJson(res, 200, { ok: true, content: getAssistantTextFromResponse(data), raw: data });
}

async function proxySseChat(res, body) {
    const response = await fetch(buildChatCompletionsUrl(body.baseUrl), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${body.apiKey}`,
        },
        body: JSON.stringify(buildProviderPayload(body, true)),
    });
    if (!response.ok || !response.body) {
        const text = await response.text();
        applyCors(res);
        res.writeHead(response.status, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.end(`event: error\ndata: ${JSON.stringify(text)}\n\n`);
        return;
    }
    applyCors(res);
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
    });
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const dataText = trimmed.slice(5).trim();
            if (dataText === '[DONE]') {
                res.write('event: done\ndata: {}\n\n');
                continue;
            }
            try {
                const json = JSON.parse(dataText);
                const delta = json.choices?.[0]?.delta?.content || json.choices?.[0]?.text || '';
                if (delta) res.write(`data: ${JSON.stringify({ delta })}\n\n`);
            } catch (_) {}
        }
    }
    res.end();
}

async function routeApi(req, res, pathname) {
    try {
        if (req.method === 'GET' && pathname === '/api/exports') {
            return sendJson(res, 200, { files: listJsonFiles(EXPORT_DIR) });
        }
        if (req.method === 'GET' && pathname === '/api/conversations') {
            const url = new URL(req.url, 'http://localhost');
            const fileId = url.searchParams.get('file');
            return sendJson(res, 200, parseExportFile(fileId));
        }
        if (req.method === 'GET' && pathname === '/api/conversation') {
            const url = new URL(req.url, 'http://localhost');
            return sendJson(res, 200, loadConversation(url.searchParams.get('file'), url.searchParams.get('path')));
        }
        if (req.method === 'GET' && pathname === '/api/prompts') {
            return sendJson(res, 200, { prompts: listPromptFiles() });
        }
        if (req.method === 'GET' && pathname === '/api/prompt') {
            const url = new URL(req.url, 'http://localhost');
            return sendJson(res, 200, { content: readPrompt(url.searchParams.get('id')) });
        }
        if (req.method === 'POST' && pathname === '/api/save-prompt') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, { ok: true, prompt: savePrompt(body.id, body.content) });
        }
        if (req.method === 'POST' && pathname === '/api/save-turn') {
            const body = await readJsonBody(req);
            const loaded = loadConversation(body.file, body.path);
            const conversation = appendTurnToConversation(loaded.conversation, body.userText, body.assistantText);
            saveConversation(body.file, body.path, conversation);
            return sendJson(res, 200, { ok: true, messages: extractConversationMessages(conversation) });
        }
        if (req.method === 'POST' && pathname === '/api/chat-json') {
            return proxyJsonChat(res, await readJsonBody(req));
        }
        if (req.method === 'POST' && pathname === '/api/test-ai') {
            return testAiConfig(res, await readJsonBody(req));
        }
        if (req.method === 'POST' && pathname === '/api/chat-sse') {
            return proxySseChat(res, await readJsonBody(req));
        }
        sendJson(res, 404, { error: '接口不存在' });
    } catch (error) {
        sendJson(res, 500, { error: error.message });
    }
}

function serveStatic(req, res, pathname) {
    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    const filePath = safeResolve(HTML_DIR, relative);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        applyCors(res);
        res.writeHead(404);
        res.end('Not found');
        return;
    }
    applyCors(res);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
}

function createServer() {
    return http.createServer((req, res) => {
        applyCors(res);
        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname.startsWith('/api/')) routeApi(req, res, url.pathname);
        else serveStatic(req, res, url.pathname);
    });
}

if (require.main === module) {
    const server = createServer();
    server.on('error', (error) => {
        if (error.code === 'EADDRINUSE') {
            console.error(`端口 ${PORT} 已被占用。`);
            console.error(`如果阅读器已经打开，请直接访问 http://localhost:${PORT}`);
            console.error('如需启动新实例，请使用其他端口，例如：');
            console.error('$env:PORT=8788; node "html/server.js"');
            process.exit(1);
        }
        console.error(error);
        process.exit(1);
    });
    server.listen(PORT, () => {
        console.log(`ChatGPT Export Reader running at http://localhost:${PORT}`);
    });
}

module.exports = {
    extractConversationMessages,
    appendTurnToConversation,
    buildChatCompletionsUrl,
    getAssistantTextFromResponse,
    listPromptFiles,
    validatePromptId,
    createServer,
};
