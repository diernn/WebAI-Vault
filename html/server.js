const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const HTML_DIR = __dirname;
const EXPORT_DIR = path.join(ROOT_DIR, 'data', 'backup', 'ai', 'chatgpt-export');
const LOCALIZED_DIR = path.join(ROOT_DIR, 'data', 'localized');
const SYSTEM_SETTINGS_PATH = path.join(LOCALIZED_DIR, 'system-settings.json');
const PROMPT_DIR = path.join(HTML_DIR, 'promts');
const PORT = Number(process.env.PORT || 8787);
const DEFAULT_CLOUD_EXPORT_PREFIX = 'backup/ai/chatgpt-export';
const CLOUD_SYNC_MIN_INTERVAL_MS = 60 * 1000;
let lastCloudSyncAt = 0;
let lastCloudSyncResult = { ok: true, skipped: true, reason: 'not_started' };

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

function readExportFileRecord(file) {
    const filePath = safeResolve(EXPORT_DIR, file.id);
    const raw = fs.readFileSync(filePath, 'utf8');
    return {
        ...file,
        data: JSON.parse(raw),
    };
}

function getExportIdentity(file) {
    const name = path.basename(file.name || file.id || '');
    const match = name.match(/chatgpt_(personal|team)_backup_(.+?)(?:_(ws-[a-f0-9-]+|workspace))?-\d+\.json$/i);
    if (!match) {
        return {
            platform: 'chatgpt',
            account: 'unknown-account',
            workspaceId: '',
        };
    }
    return {
        platform: 'chatgpt',
        account: match[2].replace(/_at_/g, '@'),
        workspaceId: match[3] || '',
    };
}

function getConversationTime(conversation) {
    return Number(conversation?.update_time || conversation?.create_time || 0);
}

function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}

function defaultSystemSettings() {
    const cloudConfig = {
        enabled: false,
        accessKeyId: '',
        accessKeySecret: '',
        bucket: '',
        region: '',
        endpoint: '',
        pathPrefix: DEFAULT_CLOUD_EXPORT_PREFIX,
        signedUrlExpires: 3600,
    };
    return {
        responseMode: 'sse',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini',
        cloudStorage: {
            provider: 'oss',
            activeProvider: 'oss',
            configs: {
                oss: { ...cloudConfig },
                cos: { ...cloudConfig },
            },
        },
    };
}

function normalizeCloudStorageConfig(raw) {
    const fallback = defaultSystemSettings().cloudStorage.configs.oss;
    return {
        ...fallback,
        ...(raw || {}),
        signedUrlExpires: Math.max(60, Math.min(7 * 24 * 3600, Number(raw?.signedUrlExpires || fallback.signedUrlExpires))),
        pathPrefix: String(raw?.pathPrefix || fallback.pathPrefix || DEFAULT_CLOUD_EXPORT_PREFIX).replace(/^\/+|\/+$/g, ''),
    };
}

function normalizeSystemSettings(raw) {
    const fallback = defaultSystemSettings();
    const rawCloud = raw?.cloudStorage || {};
    const activeProvider = (rawCloud.activeProvider || rawCloud.provider) === 'cos' ? 'cos' : 'oss';
    const rawConfigs = rawCloud.configs || {};
    const legacyProvider = rawCloud.provider === 'cos' ? 'cos' : 'oss';
    const legacyConfig = rawCloud.accessKeyId || rawCloud.accessKeySecret || rawCloud.bucket
        ? {
            enabled: rawCloud.enabled,
            accessKeyId: rawCloud.accessKeyId,
            accessKeySecret: rawCloud.accessKeySecret,
            bucket: rawCloud.bucket,
            region: rawCloud.region,
            endpoint: rawCloud.endpoint,
            pathPrefix: rawCloud.pathPrefix,
            signedUrlExpires: rawCloud.signedUrlExpires,
        }
        : null;
    const cloud = {
        provider: activeProvider,
        activeProvider,
        configs: {
            oss: normalizeCloudStorageConfig(rawConfigs.oss || (legacyProvider === 'oss' ? legacyConfig : null)),
            cos: normalizeCloudStorageConfig(rawConfigs.cos || (legacyProvider === 'cos' ? legacyConfig : null)),
        },
    };
    return {
        ...fallback,
        ...(raw || {}),
        cloudStorage: cloud,
    };
}

function readSystemSettings() {
    try {
        if (!fs.existsSync(SYSTEM_SETTINGS_PATH)) return defaultSystemSettings();
        return normalizeSystemSettings(JSON.parse(fs.readFileSync(SYSTEM_SETTINGS_PATH, 'utf8')));
    } catch (_) {
        return defaultSystemSettings();
    }
}

function writeSystemSettings(settings) {
    const normalized = normalizeSystemSettings(settings);
    fs.mkdirSync(path.dirname(SYSTEM_SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(SYSTEM_SETTINGS_PATH, JSON.stringify(normalized, null, 2), 'utf8');
    return normalized;
}

function hmacSha1Base64(key, data) {
    return crypto.createHmac('sha1', key).update(data).digest('base64');
}

function hmacSha1Hex(key, data) {
    return crypto.createHmac('sha1', key).update(data).digest('hex');
}

function isCompleteCloudStorageConfig(cfg) {
    return !!(cfg?.enabled && cfg.accessKeyId && cfg.accessKeySecret && cfg.bucket);
}

function getActiveCloudStorageConfig(settings = readSystemSettings()) {
    const storage = normalizeSystemSettings(settings).cloudStorage;
    const provider = storage.activeProvider === 'cos' ? 'cos' : 'oss';
    return { provider, ...storage.configs[provider] };
}

function getObjectKeyFromCloudUrl(urlValue) {
    try {
        const url = new URL(urlValue);
        return decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    } catch (_) {
        return '';
    }
}

function getCloudBaseUrl(cfg) {
    if (cfg.endpoint) return cfg.endpoint.replace(/\/+$/, '');
    if (cfg.provider === 'cos') return `https://${cfg.bucket}.cos.${cfg.region}.myqcloud.com`;
    return `https://${cfg.bucket}.oss-${cfg.region}.aliyuncs.com`;
}

function buildCloudObjectUrl(cfg, objectKey) {
    return `${getCloudBaseUrl(cfg)}/${String(objectKey || '').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`;
}

function isCloudUrlForConfig(urlValue, cfg) {
    try {
        const url = new URL(urlValue);
        const endpointHost = cfg.endpoint ? new URL(cfg.endpoint).host : '';
        if (endpointHost && url.host === endpointHost) return true;
        if (cfg.provider === 'cos') return url.host === `${cfg.bucket}.cos.${cfg.region}.myqcloud.com`;
        return url.host === `${cfg.bucket}.oss-${cfg.region}.aliyuncs.com`;
    } catch (_) {
        return false;
    }
}

function signOssReadUrl(cfg, urlValue, objectKey) {
    const expires = Math.floor(Date.now() / 1000) + Math.max(60, Number(cfg.signedUrlExpires || 3600));
    const stringToSign = `GET\n\n\n${expires}\n/${cfg.bucket}/${objectKey}`;
    const signature = hmacSha1Base64(cfg.accessKeySecret, stringToSign);
    const url = new URL(urlValue);
    url.searchParams.set('OSSAccessKeyId', cfg.accessKeyId);
    url.searchParams.set('Expires', String(expires));
    url.searchParams.set('Signature', signature);
    return url.toString();
}

function signCosReadUrl(cfg, urlValue, objectKey) {
    const now = Math.floor(Date.now() / 1000);
    const expire = now + Math.max(60, Number(cfg.signedUrlExpires || 3600));
    const keyTime = `${now};${expire}`;
    const signKeyHex = hmacSha1Hex(cfg.accessKeySecret, keyTime);
    const httpString = `get\n/${objectKey}\n\n\n`;
    const httpStringHash = crypto.createHash('sha1').update(httpString).digest('hex');
    const stringToSign = `sha1\n${keyTime}\n${httpStringHash}\n`;
    const signature = hmacSha1Hex(signKeyHex, stringToSign);
    const url = new URL(urlValue);
    url.searchParams.set('q-sign-algorithm', 'sha1');
    url.searchParams.set('q-ak', cfg.accessKeyId);
    url.searchParams.set('q-sign-time', keyTime);
    url.searchParams.set('q-key-time', keyTime);
    url.searchParams.set('q-header-list', '');
    url.searchParams.set('q-url-param-list', '');
    url.searchParams.set('q-signature', signature);
    return url.toString();
}

function signCloudReadUrl(urlValue, cloudConfig = null) {
    if (!/^https?:\/\//i.test(String(urlValue || ''))) return urlValue || '';
    const cfg = cloudConfig || getActiveCloudStorageConfig();
    if (!isCompleteCloudStorageConfig(cfg)) return urlValue;
    if (!isCloudUrlForConfig(urlValue, cfg)) return urlValue;
    const objectKey = getObjectKeyFromCloudUrl(urlValue);
    if (!objectKey) return urlValue;
    if (cfg.provider === 'cos') return signCosReadUrl(cfg, urlValue, objectKey);
    return signOssReadUrl(cfg, urlValue, objectKey);
}

function xmlDecode(value) {
    return String(value || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function getXmlTagValue(xml, tagName) {
    const match = String(xml || '').match(new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
    return match ? xmlDecode(match[1]) : '';
}

function parseCloudListObjectsXml(xml) {
    const text = String(xml || '');
    const objects = [];
    const contentPattern = /<Contents>([\s\S]*?)<\/Contents>/gi;
    let match;
    while ((match = contentPattern.exec(text))) {
        const item = match[1];
        const key = getXmlTagValue(item, 'Key');
        if (!key) continue;
        objects.push({
            key,
            size: Number(getXmlTagValue(item, 'Size') || 0),
            lastModified: getXmlTagValue(item, 'LastModified'),
        });
    }
    return {
        objects,
        isTruncated: /^true$/i.test(getXmlTagValue(text, 'IsTruncated')),
        nextContinuationToken: getXmlTagValue(text, 'NextContinuationToken'),
    };
}

function cloudHttpRequest(urlValue, { headers = {}, method = 'GET' } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlValue);
        const transport = url.protocol === 'http:' ? http : https;
        const req = transport.request(url, { method, headers }, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => {
                const body = Buffer.concat(chunks);
                if (response.statusCode < 200 || response.statusCode >= 300) {
                    reject(new Error(`云端请求失败 (${response.statusCode})：${body.toString('utf8').slice(0, 240)}`));
                    return;
                }
                resolve({ body, headers: response.headers, statusCode: response.statusCode });
            });
        });
        req.on('error', reject);
        req.setTimeout(60000, () => {
            req.destroy(new Error('云端请求超时'));
        });
        req.end();
    });
}

function buildOssCanonicalResource(cfg, urlValue) {
    const url = new URL(urlValue);
    return `/${cfg.bucket}${url.pathname}`;
}

function buildOssListRequest(cfg, continuationToken = '') {
    const url = new URL(getCloudBaseUrl(cfg));
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', `${String(cfg.pathPrefix || DEFAULT_CLOUD_EXPORT_PREFIX).replace(/^\/+|\/+$/g, '')}/`);
    url.searchParams.set('max-keys', '1000');
    if (continuationToken) url.searchParams.set('continuation-token', continuationToken);
    const date = new Date().toUTCString();
    const stringToSign = `GET\n\n\n${date}\n${buildOssCanonicalResource(cfg, url.toString())}`;
    return {
        url: url.toString(),
        headers: {
            Date: date,
            Authorization: `OSS ${cfg.accessKeyId}:${hmacSha1Base64(cfg.accessKeySecret, stringToSign)}`,
        },
    };
}

function buildCosAuthorization(cfg, method, urlValue) {
    const url = new URL(urlValue);
    const now = Math.floor(Date.now() / 1000);
    const expire = now + Math.max(60, Number(cfg.signedUrlExpires || 3600));
    const keyTime = `${now};${expire}`;
    const signKeyHex = hmacSha1Hex(cfg.accessKeySecret, keyTime);
    const sortedQueryEntries = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
    const canonicalQuery = sortedQueryEntries
        .map(([key, value]) => `${encodeURIComponent(key).toLowerCase()}=${encodeURIComponent(value).toLowerCase()}`)
        .join('&');
    const queryList = sortedQueryEntries.map(([key]) => key.toLowerCase()).join(';');
    const headerList = 'host';
    const httpString = `${method.toLowerCase()}\n${url.pathname || '/'}\n${canonicalQuery}\nhost=${url.host}\n`;
    const httpStringHash = crypto.createHash('sha1').update(httpString).digest('hex');
    const stringToSign = `sha1\n${keyTime}\n${httpStringHash}\n`;
    return `q-sign-algorithm=sha1&q-ak=${cfg.accessKeyId}&q-sign-time=${keyTime}&q-key-time=${keyTime}&q-header-list=${headerList}&q-url-param-list=${queryList}&q-signature=${hmacSha1Hex(signKeyHex, stringToSign)}`;
}

function buildCosListRequest(cfg, continuationToken = '') {
    const url = new URL(getCloudBaseUrl(cfg));
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', `${String(cfg.pathPrefix || DEFAULT_CLOUD_EXPORT_PREFIX).replace(/^\/+|\/+$/g, '')}/`);
    url.searchParams.set('max-keys', '1000');
    if (continuationToken) url.searchParams.set('continuation-token', continuationToken);
    return {
        url: url.toString(),
        headers: {
            Host: url.host,
            Authorization: buildCosAuthorization(cfg, 'GET', url.toString()),
        },
    };
}

async function listCloudExportObjects(cfg) {
    const objects = [];
    let continuationToken = '';
    for (let page = 0; page < 20; page += 1) {
        const request = cfg.provider === 'cos'
            ? buildCosListRequest(cfg, continuationToken)
            : buildOssListRequest(cfg, continuationToken);
        const response = await cloudHttpRequest(request.url, { headers: request.headers });
        const parsed = parseCloudListObjectsXml(response.body.toString('utf8'));
        objects.push(...parsed.objects.filter(item => item.key.endsWith('.json')));
        if (!parsed.isTruncated || !parsed.nextContinuationToken) break;
        continuationToken = parsed.nextContinuationToken;
    }
    return objects;
}

function getLocalExportPathForObjectKey(cfg, objectKey) {
    const prefix = `${String(cfg.pathPrefix || DEFAULT_CLOUD_EXPORT_PREFIX).replace(/^\/+|\/+$/g, '')}/`;
    const relativeKey = String(objectKey || '').startsWith(prefix)
        ? String(objectKey).slice(prefix.length)
        : path.basename(objectKey || '');
    return safeResolve(EXPORT_DIR, relativeKey);
}

async function downloadCloudObjectToLocal(cfg, object) {
    const localPath = getLocalExportPathForObjectKey(cfg, object.key);
    if (fs.existsSync(localPath)) {
        const stat = fs.statSync(localPath);
        if (!object.size || stat.size === object.size) {
            return { status: 'skipped', key: object.key, localPath };
        }
    }
    const signedUrl = signCloudReadUrl(buildCloudObjectUrl(cfg, object.key), cfg);
    const response = await cloudHttpRequest(signedUrl);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, response.body);
    return { status: 'downloaded', key: object.key, localPath, bytes: response.body.length };
}

async function syncCloudExportsToLocal({ force = false } = {}) {
    const now = Date.now();
    if (!force && lastCloudSyncAt && now - lastCloudSyncAt < CLOUD_SYNC_MIN_INTERVAL_MS) {
        return { ...lastCloudSyncResult, cached: true, downloaded: 0 };
    }
    const cfg = getActiveCloudStorageConfig();
    if (!isCompleteCloudStorageConfig(cfg)) {
        lastCloudSyncResult = { ok: true, skipped: true, reason: 'cloud_not_configured' };
        lastCloudSyncAt = Date.now();
        return lastCloudSyncResult;
    }
    try {
        const objects = await listCloudExportObjects(cfg);
        const results = [];
        for (const object of objects) {
            results.push(await downloadCloudObjectToLocal(cfg, object));
        }
        lastCloudSyncResult = {
            ok: true,
            provider: cfg.provider,
            objectCount: objects.length,
            downloaded: results.filter(item => item.status === 'downloaded').length,
            skipped: results.filter(item => item.status === 'skipped').length,
        };
    } catch (error) {
        lastCloudSyncResult = { ok: false, error: error.message };
    }
    lastCloudSyncAt = Date.now();
    return lastCloudSyncResult;
}

function isLocalReaderNode(node) {
    return node?.message?.metadata?.source === 'local_html_reader';
}

function collectLocalReaderNodeIds(mapping) {
    const keep = new Set();
    Object.entries(mapping || {}).forEach(([nodeId, node]) => {
        if (!isLocalReaderNode(node)) return;
        let currentId = nodeId;
        while (currentId && !keep.has(currentId)) {
            keep.add(currentId);
            currentId = mapping[currentId]?.parent;
        }
    });
    return keep;
}

function mergeLocalReaderNodes(target, source) {
    const merged = cloneJson(target);
    merged.mapping = merged.mapping || {};
    const sourceMapping = source?.mapping || {};
    const keepNodeIds = collectLocalReaderNodeIds(sourceMapping);
    keepNodeIds.forEach(nodeId => {
        const node = sourceMapping[nodeId];
        if (!node || merged.mapping[nodeId]) return;
        const parentId = node.parent;
        merged.mapping[nodeId] = cloneJson(node);
        if (parentId && merged.mapping[parentId]) {
            merged.mapping[parentId].children = merged.mapping[parentId].children || [];
            if (!merged.mapping[parentId].children.includes(nodeId)) {
                merged.mapping[parentId].children.push(nodeId);
            }
        }
    });
    if (source.current_node && merged.mapping[source.current_node] && isLocalReaderNode(sourceMapping[source.current_node])) {
        merged.current_node = source.current_node;
    }
    merged.update_time = Math.max(getConversationTime(merged), getConversationTime(source));
    return merged;
}

function mergeConversations(existing, incoming) {
    if (!existing) return cloneJson(incoming);
    if (!incoming) return cloneJson(existing);
    const base = getConversationTime(incoming) >= getConversationTime(existing) ? incoming : existing;
    const localSource = base === incoming ? existing : incoming;
    return mergeLocalReaderNodes(base, localSource);
}

function extractExportConversations(record) {
    const identity = getExportIdentity(record);
    const files = Array.isArray(record.data?.files) ? record.data.files : [];
    return files
        .filter(file => file.path?.endsWith('.json') && file.content)
        .map(file => {
            try {
                const conversation = JSON.parse(file.content);
                attachExportFileToLocalAssets(conversation, record.id);
                return {
                    identity,
                    sourceFile: record.id,
                    sourcePath: file.path,
                    conversationId: conversation.conversation_id || file.path,
                    conversation,
                };
            } catch (_) {
                return null;
            }
        })
        .filter(Boolean);
}

function getLocalizedLibraryPath(libraryId) {
    return safeResolve(LOCALIZED_DIR, `${libraryId}.json`);
}

function writeLocalizedLibrary(library) {
    const filePath = getLocalizedLibraryPath(library.id);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(library, null, 2), 'utf8');
}

function readLocalizedLibrary(libraryId) {
    const filePath = getLocalizedLibraryPath(libraryId);
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function buildLocalizedLibraries(records, savedLibraryReader = readLocalizedLibrary) {
    const libraryMap = new Map();
    records.forEach(record => {
        extractExportConversations(record).forEach(item => {
            const libraryId = `${item.identity.platform}/${item.identity.account}`;
            if (!libraryMap.has(libraryId)) {
                libraryMap.set(libraryId, {
                    id: libraryId,
                    platform: item.identity.platform,
                    account: item.identity.account,
                    conversations: [],
                    updatedAt: new Date().toISOString(),
                });
            }
            const library = libraryMap.get(libraryId);
            const existing = library.conversations.find(conv => conv.id === item.conversationId);
            if (existing) {
                existing.conversation = mergeConversations(existing.conversation, item.conversation);
                existing.sourceFiles = Array.from(new Set([...(existing.sourceFiles || []), item.sourceFile]));
            } else {
                library.conversations.push({
                    id: item.conversationId,
                    path: item.conversationId,
                    sourceFiles: [item.sourceFile],
                    conversation: cloneJson(item.conversation),
                });
            }
        });
    });
    return Array.from(libraryMap.values()).map(library => {
        const saved = savedLibraryReader(library.id);
        if (saved?.conversations) {
            saved.conversations.forEach(savedItem => {
                const currentItem = library.conversations.find(item => item.id === savedItem.id);
                if (currentItem) {
                    currentItem.conversation = mergeConversations(savedItem.conversation, currentItem.conversation);
                } else {
                    library.conversations.push(savedItem);
                }
            });
        }
        library.conversations.sort((a, b) => getConversationTime(b.conversation) - getConversationTime(a.conversation));
        return library;
    });
}

function refreshLocalizedLibraries() {
    const records = listJsonFiles(EXPORT_DIR).map(readExportFileRecord);
    const libraries = buildLocalizedLibraries(records);
    libraries.forEach(writeLocalizedLibrary);
    return libraries.map(library => ({
        id: library.id,
        name: `${library.platform} / ${library.account}`,
        platform: library.platform,
        account: library.account,
        size: library.conversations.length,
        updatedAt: library.updatedAt,
    }));
}

function parseExportFile(fileId) {
    refreshLocalizedLibraries();
    const library = readLocalizedLibrary(fileId);
    if (!library) throw new Error('本地帐号库不存在');
    const conversations = (library.conversations || [])
        .map(item => {
            const conversation = item.conversation;
            const messages = extractConversationMessages(conversation);
            return {
                id: item.id,
                path: item.id,
                title: conversation.title || item.id,
                updateTime: conversation.update_time || conversation.create_time || null,
                messageCount: messages.length,
                preview: stripChatGptReferenceMarks(messages.find(message => message.role === 'user')?.content || '').slice(0, 160),
            };
        })
        .sort((a, b) => Number(b.updateTime || 0) - Number(a.updateTime || 0));
    return { data: library, conversations, filePath: getLocalizedLibraryPath(fileId) };
}

function loadConversation(fileId, conversationPath) {
    const parsed = parseExportFile(fileId);
    const item = parsed.data.conversations.find(file => file.id === conversationPath);
    if (!item) throw new Error('会话不存在');
    const conversation = item.conversation;
    attachExportFileToLocalAssets(conversation, fileId);
    return {
        exportFile: fileId,
        path: conversationPath,
        conversation,
        messages: extractConversationMessages(conversation),
    };
}

function attachExportFileToLocalAssets(conversation, fileId) {
    Object.values(conversation?.mapping || {}).forEach(node => {
        const parts = node?.message?.content?.parts;
        if (!Array.isArray(parts)) return;
        parts.forEach(part => {
            if (part?.metadata?.local_export?.asset_path) {
                part.metadata.local_export.export_file = fileId;
            }
        });
    });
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

function extractMediaItems(content) {
    if (!content || !Array.isArray(content.parts)) return [];
    return content.parts
        .filter(part => part && typeof part === 'object' && part.content_type === 'image_asset_pointer')
        .map(part => ({
            type: 'image',
            assetPointer: part.asset_pointer || '',
            url: getExportedMediaUrl(part),
            localStatus: part.metadata?.local_export?.status || '',
            localAssetPath: part.metadata?.local_export?.asset_path || '',
            cloudImageUrl: part.metadata?.local_export?.cloud_image_url || '',
            width: part.width || part.metadata?.generation?.width || null,
            height: part.height || part.metadata?.generation?.height || null,
            sizeBytes: part.size_bytes || null,
            genId: part.metadata?.generation?.gen_id || part.metadata?.dalle?.gen_id || '',
            orientation: part.metadata?.generation?.orientation || '',
            prompt: part.metadata?.dalle?.prompt || '',
        }));
}

function getExportedMediaUrl(part) {
    const localExport = part.metadata?.local_export || {};
    if (localExport.cloud_image_url) return signCloudReadUrl(localExport.cloud_image_url);
    if (localExport.asset_url && /^https?:\/\//i.test(localExport.asset_url)) return signCloudReadUrl(localExport.asset_url);
    if (localExport.asset_path) {
        return `/api/export-asset?file=${encodeURIComponent(localExport.export_file || '')}&path=${encodeURIComponent(localExport.asset_path)}`;
    }
    return part.metadata?.asset_pointer_link || part.metadata?.watermarked_asset_pointer || '';
}

function extractContentReferences(message) {
    const references = message?.metadata?.content_references;
    if (!Array.isArray(references)) return [];
    return references
        .filter(ref => ref?.matched_text)
        .map(ref => {
            const items = Array.isArray(ref.items) ? ref.items.map(item => ({
                title: item.title || item.attribution || item.url || '',
                url: item.url || '',
                attribution: item.attribution || '',
                pubDate: item.pub_date || '',
                snippet: item.snippet || '',
            })) : [];
            const safeUrlItems = Array.isArray(ref.safe_urls)
                ? ref.safe_urls
                    .filter(url => !items.some(item => item.url === url))
                    .map(url => ({ title: ref.alt || url, url, attribution: '', pubDate: '', snippet: '' }))
                : [];
            return {
                matchedText: ref.matched_text,
                alt: ref.alt || ref.prompt_text || '',
                type: ref.type || '',
                items: items.concat(safeUrlItems),
            };
        });
}

function stripChatGptReferenceMarks(text) {
    return String(text || '')
        .replace(/citeturn\d+(?:search|view)\d+(?:turn\d+(?:search|view)\d+)*/g, '')
        .replace(/entity\[[^\]]+\]/g, '')
        .trim();
}

function isThoughtPlaceholderText(text) {
    const value = String(text || '').trim();
    const english = /^Thought for\s+\d+\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?:\s+\d+\s*(?:ms|s|sec|secs|second|seconds))?\s*[›>⌄⌃^]*$/i;
    const chinese = /^已思考\s*\d+\s*(?:毫秒|ms|秒|s|分钟|分|m|小时|时|h)(?:\s*\d+\s*(?:毫秒|ms|秒|s))?\s*[›>⌄⌃^]*$/i;
    return english.test(value) || chinese.test(value);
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
        const media = extractMediaItems(message?.content);
        const displayRole = role === 'tool' && media.length ? 'assistant' : role;
        if ((displayRole === 'user' || displayRole === 'assistant') && !hidden) {
            const content = extractTextFromContent(message.content).trim();
            if ((content || media.length) && !isThoughtPlaceholderText(content)) {
                messages.push({
                    id: message.id || node.id,
                    role: displayRole,
                    content,
                    createTime: message.create_time || null,
                    contentReferences: extractContentReferences(message),
                    media,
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
    const item = parsed.data.conversations.find(file => file.id === conversationPath);
    if (!item) throw new Error('会话不存在');
    item.conversation = conversation;
    parsed.data.updatedAt = new Date().toISOString();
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

function readExportAsset(fileId, assetPath) {
    const filePath = safeResolve(EXPORT_DIR, fileId);
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const item = data.files?.find(file => file.path === assetPath);
    if (!item?.content) throw new Error('导出资源不存在');
    return item.content;
}

function sendDataUrlAsset(res, dataUrl) {
    const match = String(dataUrl || '').match(/^data:([^;,]+);base64,(.+)$/);
    if (!match) throw new Error('导出资源格式无效');
    const buffer = Buffer.from(match[2], 'base64');
    applyCors(res);
    res.writeHead(200, {
        'Content-Type': match[1],
        'Cache-Control': 'public, max-age=31536000',
    });
    res.end(buffer);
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
            const sync = await syncCloudExportsToLocal();
            return sendJson(res, 200, { files: refreshLocalizedLibraries(), sync });
        }
        if (req.method === 'POST' && pathname === '/api/cloud-sync') {
            const sync = await syncCloudExportsToLocal({ force: true });
            return sendJson(res, 200, { ok: sync.ok !== false, sync, files: refreshLocalizedLibraries() });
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
        if (req.method === 'GET' && pathname === '/api/system-settings') {
            return sendJson(res, 200, readSystemSettings());
        }
        if (req.method === 'POST' && pathname === '/api/system-settings') {
            return sendJson(res, 200, writeSystemSettings(await readJsonBody(req)));
        }
        if (req.method === 'GET' && pathname === '/api/export-asset') {
            const url = new URL(req.url, 'http://localhost');
            const dataUrl = readExportAsset(url.searchParams.get('file'), url.searchParams.get('path'));
            sendDataUrlAsset(res, dataUrl);
            return;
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
    getExportIdentity,
    mergeConversations,
    buildLocalizedLibraries,
    sendDataUrlAsset,
    normalizeSystemSettings,
    signCloudReadUrl,
    parseCloudListObjectsXml,
    getLocalExportPathForObjectKey,
    syncCloudExportsToLocal,
    writeSystemSettings,
    readSystemSettings,
    createServer,
};
