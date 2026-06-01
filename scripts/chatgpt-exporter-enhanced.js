// ==UserScript==
// @name         ChatGPT Universal Exporter (Cloud Upload)
// @version      2.2.1
// @description  支持 JSON & Markdown 导出，并可上传到阿里云 OSS / 腾讯云 COS（绕过 CSP，Web Crypto 签名）。
// @author       huhu (cloud upload by Davis)
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      *.aliyuncs.com
// @connect      *.myqcloud.com
// @connect      *
// @license      MIT
// @namespace    https://github.com/huhusmang/ChatGPT-Exporter
// ==/UserScript==

/* ============================================================
    v2.1.0 变更
    ------------------------------------------------------------
    • 签名改用 Web Crypto API（crypto.subtle），彻底解决
      SignatureDoesNotMatch 问题
    • OSS 签名：严格按官方规范构造 StringToSign 及 Date 头
    • COS 签名：严格按官方 HMAC-SHA1 规范实现
    • 使用 GM_xmlhttpRequest 绕过 ChatGPT 页面 CSP 限制
    • 使用 GM_setValue / GM_getValue 持久化云存储配置
    • 直接导出 JSON 文件，不再进行归档打包或压缩
    ========================================================== */

(function () {
    'use strict';

    // ============================================================
    // --- 配置与全局变量 ---
    // ============================================================
    const BASE_DELAY = 600;
    const JITTER = 400;
    const PAGE_LIMIT = 100;
    const CLOUD_BACKUP_HISTORY_KEY = 'cloudBackupHistory';
    const CLOUD_BACKUP_HISTORY_LIMIT = 100;
    let accessToken = null;
    let capturedWorkspaceIds = new Set();

    // ============================================================
    // --- 云存储配置（持久化） ---
    // ============================================================
    const DEFAULT_CLOUD_CONFIG = {
        enabled: false,
        provider: 'oss',            // 'oss' | 'cos'
        accessKeyId: '',
        accessKeySecret: '',
        bucket: '',
        region: '',                 // OSS: cn-wuhan-lr / COS: ap-guangzhou
        endpoint: '',               // 自定义域名（可选），留空则自动构建
        pathPrefix: 'backup/ai/chatgpt-export',
        autoBackupEnabled: true,
        dailyLimit: 3,
        backupScope: 'incremental', // 'incremental' | 'full'
    };

    const CLOUD_PROVIDERS = ['oss', 'cos'];

    function normalizeCloudConfig(cfg) {
        return Object.assign({}, DEFAULT_CLOUD_CONFIG, cfg || {});
    }

    function normalizeCloudConfigStore(rawStore) {
        const legacy = rawStore && !rawStore.configs ? rawStore : null;
        const savedConfigs = rawStore?.configs || rawStore?.cloudConfigs || {};
        const activeProvider = CLOUD_PROVIDERS.includes(rawStore?.activeProvider)
            ? rawStore.activeProvider
            : (CLOUD_PROVIDERS.includes(legacy?.provider) ? legacy.provider : DEFAULT_CLOUD_CONFIG.provider);
        const cloudConfigs = {
            oss: normalizeCloudConfig(savedConfigs.oss || (legacy?.provider === 'oss' ? legacy : null)),
            cos: normalizeCloudConfig(savedConfigs.cos || (legacy?.provider === 'cos' ? legacy : null)),
        };
        cloudConfigs.oss.provider = 'oss';
        cloudConfigs.cos.provider = 'cos';
        return { activeProvider, cloudConfigs };
    }

    function loadCloudConfigStore() {
        try {
            const raw = GM_getValue('cloudConfigs', null);
            if (raw) return normalizeCloudConfigStore(JSON.parse(raw));
            const legacyRaw = GM_getValue('cloudConfig', null);
            if (legacyRaw) return normalizeCloudConfigStore(JSON.parse(legacyRaw));
        } catch (_) {}
        return normalizeCloudConfigStore(null);
    }

    function saveCloudConfigStore(store) {
        const normalized = normalizeCloudConfigStore(store);
        GM_setValue('cloudConfigs', JSON.stringify({
            activeProvider: normalized.activeProvider,
            configs: normalized.cloudConfigs,
        }));
    }

    function loadCloudConfig() {
        const store = loadCloudConfigStore();
        return Object.assign({}, store.cloudConfigs[store.activeProvider], { provider: store.activeProvider });
    }

    function saveCloudConfig(cfg) {
        const store = loadCloudConfigStore();
        const provider = CLOUD_PROVIDERS.includes(cfg.provider) ? cfg.provider : store.activeProvider;
        store.activeProvider = provider;
        store.cloudConfigs[provider] = normalizeCloudConfig(Object.assign({}, cfg, { provider }));
        saveCloudConfigStore(store);
    }

    // ============================================================
    // --- 核心：网络拦截与 Token 捕获 ---
    // ============================================================
    (function interceptNetwork() {
        const rawFetch = window.fetch;
        window.fetch = async function (resource, options) {
            tryCaptureToken(options?.headers);
            if (options?.headers?.['ChatGPT-Account-Id']) {
                const id = options.headers['ChatGPT-Account-Id'];
                if (id && !capturedWorkspaceIds.has(id)) capturedWorkspaceIds.add(id);
            }
            return rawFetch.apply(this, arguments);
        };

        const rawOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function () {
            this.addEventListener('readystatechange', () => {
                if (this.readyState === 4) {
                    try {
                        tryCaptureToken(this.getRequestHeader('Authorization'));
                        const id = this.getRequestHeader('ChatGPT-Account-Id');
                        if (id && !capturedWorkspaceIds.has(id)) capturedWorkspaceIds.add(id);
                    } catch (_) {}
                }
            });
            return rawOpen.apply(this, arguments);
        };
    })();

    function tryCaptureToken(header) {
        if (!header) return;
        const h = typeof header === 'string'
            ? header
            : header instanceof Headers
                ? header.get('Authorization')
                : header.Authorization || header.authorization;
        if (h?.startsWith('Bearer ')) {
            const token = h.slice(7);
            if (token && token.toLowerCase() !== 'dummy') accessToken = token;
        }
    }

    async function ensureAccessToken() {
        if (accessToken) return accessToken;
        try {
            const session = await (await fetch('/api/auth/session?unstable_client=true')).json();
            if (session.accessToken) { accessToken = session.accessToken; return accessToken; }
        } catch (_) {}
        alert('无法获取 Access Token。请刷新页面或打开任意一个对话后再试。');
        return null;
    }

    // ============================================================
    // --- 辅助函数 ---
    // ============================================================
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const jitter = () => BASE_DELAY + Math.random() * JITTER;
    const sanitizeFilename = (name) => name.replace(/[\/\\?%*:|"<>]/g, '-').trim();

    async function fetchChatGptJsonWithRetry(url, options = {}, label = 'ChatGPT API', maxAttempts = 3) {
        let lastError = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                const response = await fetch(url, options);
                if (!response.ok) throw new Error(`${label}失败 (${response.status})`);
                return response.json();
            } catch (error) {
                lastError = error;
                if (attempt >= maxAttempts) break;
                const delay = 800 * attempt + Math.random() * 500;
                console.warn(`[ChatGPT Exporter] ${label} 第 ${attempt} 次失败，${Math.round(delay)}ms 后重试。最后错误:`, error);
                await sleep(delay);
            }
        }
        throw new Error(`${label}失败，最后错误: ${lastError?.message || lastError || '未知错误'}`);
    }

    function getOaiDeviceId() {
        const match = document.cookie.match(/oai-did=([^;]+)/);
        return match ? match[1] : null;
    }

    function generateUniqueFilename(convData) {
        const convId = convData.conversation_id || '';
        const shortId = convId.includes('-') ? convId.split('-').pop() : (convId || Date.now().toString(36));
        let baseName = convData.title;
        if (!baseName || baseName.trim().toLowerCase() === 'new chat') baseName = 'Untitled Conversation';
        return `${sanitizeFilename(baseName)}_${shortId}.json`;
    }

    function generateMarkdownFilename(convData) {
        const jsonName = generateUniqueFilename(convData);
        return jsonName.endsWith('.json') ? `${jsonName.slice(0, -5)}.md` : `${jsonName}.md`;
    }

    function cleanMessageContent(text) {
        if (!text) return '';
        return text
            .replace(/\uE200cite(?:\uE202turn\d+(?:search|view)\d+)+\uE201/gi, '')
            .replace(/cite(?:turn\d+(?:search|view)\d+)+/gi, '')
            .trim();
    }

    function extractConversationMessages(convData) {
        const mapping = convData?.mapping;
        if (!mapping) return [];
        const messages = [];
        const mappingKeys = Object.keys(mapping);
        const rootId = mapping['client-created-root']
            ? 'client-created-root'
            : mappingKeys.find(id => !mapping[id]?.parent) || mappingKeys[0];
        const visited = new Set();

        const traverse = (nodeId) => {
            if (!nodeId || visited.has(nodeId)) return;
            visited.add(nodeId);
            const node = mapping[nodeId];
            if (!node) return;
            const msg = node.message;
            if (msg) {
                const author = msg.author?.role;
                const isHidden = msg.metadata?.is_visually_hidden_from_conversation ||
                    msg.metadata?.is_contextual_answers_system_message;
                if (author && author !== 'system' && !isHidden) {
                    const content = msg.content;
                    if (content?.content_type === 'text' && Array.isArray(content.parts)) {
                        const rawText = content.parts
                            .map(part => typeof part === 'string' ? part : (part?.text ?? ''))
                            .filter(Boolean).join('\n');
                        const cleaned = cleanMessageContent(rawText);
                        if (cleaned) messages.push({ role: author, content: cleaned, create_time: msg.create_time || null });
                    }
                }
            }
            if (Array.isArray(node.children)) node.children.forEach(childId => traverse(childId));
        };

        if (rootId) traverse(rootId); else mappingKeys.forEach(traverse);
        return messages;
    }

    function convertConversationToMarkdown(convData) {
        const messages = extractConversationMessages(convData);
        if (messages.length === 0) return '# Conversation\nNo visible user or assistant messages were exported.\n';
        const mdLines = [];
        messages.forEach(msg => {
            mdLines.push(msg.role === 'user' ? '# User' : '# Assistant');
            mdLines.push(msg.content);
            mdLines.push('');
        });
        return mdLines.join('\n').trim() + '\n';
    }

    function downloadFile(blob, filename) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(a.href);
    }

    function addExportFile(exportEntries, path, content) {
        exportEntries.push({ path, content });
    }

    function getImageAssetParts(convData) {
        const parts = [];
        Object.values(convData?.mapping || {}).forEach(node => {
            const messageParts = node?.message?.content?.parts;
            if (!Array.isArray(messageParts)) return;
            messageParts.forEach(part => {
                if (part?.content_type === 'image_asset_pointer' && part.asset_pointer) parts.push(part);
            });
        });
        return parts;
    }

    function getAssetFileId(assetPointer) {
        return String(assetPointer || '').replace(/^sediment:\/\//, '').replace(/^file-service:\/\//, '');
    }

    function normalizeChatGptUrl(url) {
        if (!url || String(url).startsWith('sediment://') || String(url).startsWith('file-service://')) return '';
        return new URL(url, location.origin).href;
    }

    function getImageAssetCandidateUrls(part) {
        const fileId = getAssetFileId(part.asset_pointer);
        const conversationId = part.__conversation_id || '';
        return [
            part.metadata?.asset_pointer_link,
            part.metadata?.watermarked_asset_pointer,
            fileId && conversationId ? `/backend-api/conversation/${encodeURIComponent(conversationId)}/interpreter/download?file_id=${encodeURIComponent(fileId)}` : '',
            fileId && conversationId ? `/backend-api/conversation/${encodeURIComponent(conversationId)}/files/${encodeURIComponent(fileId)}/download` : '',
            fileId && conversationId ? `/backend-api/files/${encodeURIComponent(fileId)}/download?conversation_id=${encodeURIComponent(conversationId)}` : '',
            fileId && conversationId ? `/backend-api/files/${encodeURIComponent(fileId)}/content?conversation_id=${encodeURIComponent(conversationId)}` : '',
            fileId ? `/backend-api/files/${encodeURIComponent(fileId)}` : '',
            fileId ? `/backend-api/files/${encodeURIComponent(fileId)}/download` : '',
            fileId ? `/backend-api/files/${encodeURIComponent(fileId)}/content` : '',
            fileId ? `/api/files/${encodeURIComponent(fileId)}/download` : '',
        ].map(normalizeChatGptUrl).filter(Boolean);
    }

    function gmGetBlob(url, headers = {}) {
        return new Promise((resolve) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers,
                responseType: 'blob',
                onload(resp) {
                    if (resp.status >= 200 && resp.status < 300 && resp.response) {
                        resolve({ ok: true, status: resp.status, blob: resp.response, url });
                    } else {
                        resolve({ ok: false, status: resp.status, message: resp.responseText || `HTTP ${resp.status}`, url });
                    }
                },
                onerror(err) { resolve({ ok: false, status: 0, message: String(err.error || '网络错误'), url }); },
                ontimeout() { resolve({ ok: false, status: 0, message: '请求超时', url }); },
                timeout: 120000,
            });
        });
    }

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('图片读取失败'));
            reader.readAsDataURL(blob);
        });
    }

    function dataUrlToPngBlob(dataUrl) {
        return new Promise((resolve, reject) => {
            if (!String(dataUrl || '').startsWith('data:image/')) {
                reject(new Error('图片 data-url 格式无效'));
                return;
            }
            const image = new Image();
            image.onload = () => {
                const canvas = document.createElement('canvas');
                canvas.width = image.naturalWidth || image.width;
                canvas.height = image.naturalHeight || image.height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(image, 0, 0);
                canvas.toBlob(blob => {
                    if (blob) resolve(blob);
                    else reject(new Error('PNG 转换失败'));
                }, 'image/png');
            };
            image.onerror = () => reject(new Error('图片载入失败，无法转换 PNG'));
            image.src = dataUrl;
        });
    }

    function buildCloudImageObjectKey(jsonObjectKey, assetPath) {
        const baseDir = jsonObjectKey.replace(/\/[^/]*$/, '');
        return `${baseDir}/${assetPath.replace(/\.data-url\.txt$/i, '.png')}`;
    }

    async function fetchImageAssetDataUrl(part, workspaceId) {
        const headers = {};
        if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
        if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;
        const errors = [];
        for (const url of getImageAssetCandidateUrls(part)) {
            const result = await gmGetBlob(url, headers);
            if (!result.ok) {
                errors.push({ url, status: result.status, message: String(result.message || '').slice(0, 240) });
                continue;
            }
            const dataUrl = await blobToDataUrl(result.blob);
            if (dataUrl.startsWith('data:image/')) return { dataUrl, sourceUrl: result.url };
            errors.push({ url, status: result.status, message: '响应不是图片 data-url' });
        }
        part.metadata = part.metadata || {};
        part.metadata.local_export = part.metadata.local_export || {};
        part.metadata.local_export.fetch_errors = errors;
        return null;
    }

    async function hydrateConversationImageAssets(convData, exportEntries, basePath, workspaceId, options = {}) {
        const imageParts = getImageAssetParts(convData);
        if (!imageParts.length) return;
        const convId = sanitizeNamePart(convData.conversation_id || 'conversation');
        for (let index = 0; index < imageParts.length; index++) {
            const part = imageParts[index];
            part.__conversation_id = convData.conversation_id || '';
            const fileId = sanitizeNamePart(getAssetFileId(part.asset_pointer) || `image-${index + 1}`);
            const cleanBasePath = basePath ? `${basePath.replace(/\/$/, '')}/` : '';
            const assetPath = `${cleanBasePath}assets/${convId}/${String(index + 1).padStart(2, '0')}-${fileId}.data-url.txt`;
            part.metadata = part.metadata || {};
            part.metadata.local_export = {
                exported_at: new Date().toISOString(),
                status: 'pointer_only',
            };
            try {
                const fetched = await fetchImageAssetDataUrl(part, workspaceId);
                if (!fetched) continue;
                const dataUrl = fetched.dataUrl;
                addExportFile(exportEntries, assetPath, dataUrl);
                part.metadata.local_export.asset_path = assetPath;
                part.metadata.local_export.status = 'embedded_data_url';
                part.metadata.local_export.source_url = fetched.sourceUrl;
                part.metadata.local_export.bytes = dataUrl.length;
                if (options.cloudObjectKey && options.cloudCfg) {
                    part.metadata.local_export.cloud_image_object_key = buildCloudImageObjectKey(options.cloudObjectKey, assetPath);
                    part.metadata.local_export.cloud_image_url = buildCloudPublicUrl(options.cloudCfg, part.metadata.local_export.cloud_image_object_key);
                }
            } catch (err) {
                part.metadata.local_export.status = 'fetch_failed';
                part.metadata.local_export.error = err.message || String(err);
            } finally {
                delete part.__conversation_id;
            }
        }
    }

    async function uploadCloudImageAssets(cfg, jsonObjectKey, exportEntries) {
        const assets = exportEntries.filter(entry => entry.path?.endsWith('.data-url.txt') && String(entry.content || '').startsWith('data:image/'));
        const uploaded = [];
        for (const asset of assets) {
            const objectKey = buildCloudImageObjectKey(jsonObjectKey, asset.path);
            const result = await cloudUpload(cfg, objectKey, await dataUrlToPngBlob(asset.content), 'image/png');
            if (result.ok) uploaded.push({ path: asset.path, objectKey, url: buildCloudPublicUrl(cfg, objectKey) });
            else console.warn('[ChatGPT Exporter] 图片云端上传失败:', objectKey, result.message);
        }
        return uploaded;
    }

    function getImageAssetExportStats(exportEntries) {
        let found = 0;
        let embedded = 0;
        exportEntries.forEach(entry => {
            if (!entry.path?.endsWith('.json') || !entry.content) return;
            try {
                getImageAssetParts(JSON.parse(entry.content)).forEach(part => {
                    found++;
                    if (part.metadata?.local_export?.status === 'embedded_data_url') embedded++;
                });
            } catch (_) {}
        });
        return { found, embedded };
    }

    function buildJsonExportBlob(exportEntries) {
        const payload = {
            exported_at: new Date().toISOString(),
            format: 'chatgpt-exporter-plain-json-v1',
            note: '本文件保留每个导出文件的相对路径和内容。',
            files: exportEntries,
        };
        return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    }

    function downloadJsonExport(exportEntries, filename) {
        const blob = buildJsonExportBlob(exportEntries);
        downloadFile(blob, filename);
        return blob;
    }

    function getLocalDateParts(date = new Date()) {
        const year = String(date.getFullYear());
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return { year, month, day, dateKey: `${year}-${month}-${day}` };
    }

    function sanitizeNamePart(value) {
        return sanitizeFilename(String(value || ''))
            .replace(/@/g, '_at_')
            .replace(/\.+/g, '.')
            .replace(/\s+/g, '_')
            .replace(/[^a-zA-Z0-9._-]/g, '_')
            .replace(/^_+|_+$/g, '');
    }

    function getCurrentAccountEmail() {
        try {
            const dataEl = document.getElementById('__NEXT_DATA__');
            const data = dataEl ? JSON.parse(dataEl.textContent) : null;
            const user = data?.props?.pageProps?.user;
            const email = user?.email || user?.account?.email;
            if (email) return email;
            const accounts = user?.accounts;
            if (accounts) {
                const firstAccount = Object.values(accounts).find(acc => acc?.account?.email || acc?.email);
                return firstAccount?.account?.email || firstAccount?.email || '';
            }
        } catch (_) {}
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const value = localStorage.getItem(localStorage.key(i));
                const match = value?.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
                if (match) return match[0];
            }
        } catch (_) {}
        return '';
    }

    function buildCloudObjectKey(cfg, baseName, ext, batchNo, date = new Date()) {
        const { year, month, day } = getLocalDateParts(date);
        const prefix = (cfg.pathPrefix || 'backup/ai/chatgpt-export').replace(/^\/|\/$/g, '');
        const cleanName = sanitizeNamePart(baseName) || 'chatgpt_backup';
        return `${prefix}/${year}/${month}-${day}-${cleanName}-${batchNo}.${ext.replace(/^\./, '')}`;
    }

    function getIncrementalCutoffMs(date = new Date()) {
        return date.getTime() - 24 * 60 * 60 * 1000;
    }

    function getConversationUpdatedAt(item) {
        const value = item?.update_time ?? item?.updated_at ?? item?.updateTime ?? item?.updatedAt;
        if (typeof value === 'number') return value > 1000000000000 ? value : value * 1000;
        if (typeof value === 'string') {
            const parsed = Date.parse(value);
            return Number.isFinite(parsed) ? parsed : 0;
        }
        return 0;
    }

    function shouldIncludeConversationItem(item, cfg, cutoffMs = getIncrementalCutoffMs()) {
        if (cfg?.backupScope !== 'incremental') return true;
        const updatedAt = getConversationUpdatedAt(item);
        return updatedAt >= cutoffMs;
    }

    function loadAutoBackupState() {
        try {
            return JSON.parse(GM_getValue('autoBackupState', '{}')) || {};
        } catch (_) {
            return {};
        }
    }

    function saveAutoBackupState(state) {
        GM_setValue('autoBackupState', JSON.stringify(state));
    }

    function getBackupTargetKey(mode, workspaceId) {
        return mode === 'team' ? `team:${workspaceId}` : 'personal';
    }

    function getAutoBackupIntervalMs(dailyLimit) {
        const limit = Math.max(1, Number(dailyLimit || 3));
        return 24 * 60 * 60 * 1000 / limit;
    }

    function getBackupState(targetKey) {
        const { dateKey } = getLocalDateParts();
        const state = loadAutoBackupState();
        const targets = state.targets || {};
        const previousTargetState = targets[targetKey] || {};
        const targetState = state.dateKey === dateKey ? previousTargetState : {
            lastCloudBackupAt: previousTargetState.lastCloudBackupAt || '',
            lastAutoBackupAt: previousTargetState.lastAutoBackupAt || '',
        };
        const completedSlots = Array.isArray(targetState.completedSlots)
            ? targetState.completedSlots.map(Number).filter(Boolean)
            : [];
        return {
            dateKey,
            targets,
            targetKey,
            completedSlots,
            autoCount: Number(targetState.autoCount || 0),
            manualBackupDone: !!targetState.manualBackupDone,
            lastCloudBackupAt: targetState.lastCloudBackupAt || '',
            lastAutoBackupAt: targetState.lastAutoBackupAt || '',
        };
    }

    function saveTargetBackupState(todayState) {
        const target = todayState.targets[todayState.targetKey] || {};
        todayState.targets[todayState.targetKey] = Object.assign({}, target, {
            autoCount: todayState.autoCount,
            completedSlots: todayState.completedSlots,
            manualBackupDone: todayState.manualBackupDone,
            lastCloudBackupAt: todayState.lastCloudBackupAt || target.lastCloudBackupAt || '',
            lastAutoBackupAt: todayState.lastAutoBackupAt || target.lastAutoBackupAt || '',
        });
        saveAutoBackupState({
            dateKey: todayState.dateKey,
            targets: todayState.targets,
        });
    }

    function markCloudBackupDone(targetKey, source, date = new Date()) {
        const state = getBackupState(targetKey);
        const nowIso = date.toISOString();
        state.lastCloudBackupAt = nowIso;
        if (source === 'auto') state.lastAutoBackupAt = nowIso;
        state.manualBackupDone = source === 'manual' ? true : state.manualBackupDone;
        saveTargetBackupState(state);
    }

    function getNextBackupVersion(targetKey) {
        const state = getBackupState(targetKey);
        return Math.max(1, Number(state.autoCount || 0) + 1);
    }

    function markBackupVersionUsed(targetKey, version) {
        const state = getBackupState(targetKey);
        state.autoCount = Math.max(Number(state.autoCount || 0), Number(version || 1));
        saveTargetBackupState(state);
    }

    function isAutoBackupDue(state, intervalMs) {
        if (!state.lastCloudBackupAt) return true;
        const lastTime = Date.parse(state.lastCloudBackupAt);
        if (!Number.isFinite(lastTime)) return true;
        return Date.now() - lastTime >= intervalMs;
    }

    function hasCompleteCloudConfig(cfg) {
        return !!(cfg.enabled && cfg.accessKeyId && cfg.accessKeySecret && cfg.bucket);
    }

    function loadCloudBackupHistory() {
        try {
            const rows = JSON.parse(GM_getValue(CLOUD_BACKUP_HISTORY_KEY, '[]')) || [];
            return Array.isArray(rows) ? rows : [];
        } catch (_) {
            return [];
        }
    }

    function saveCloudBackupHistory(rows) {
        GM_setValue(CLOUD_BACKUP_HISTORY_KEY, JSON.stringify(rows.slice(0, CLOUD_BACKUP_HISTORY_LIMIT)));
    }

    function appendCloudBackupHistory(entry) {
        const rows = loadCloudBackupHistory();
        saveCloudBackupHistory([entry].concat(rows).slice(0, CLOUD_BACKUP_HISTORY_LIMIT));
    }

    function clearCloudBackupHistory() {
        GM_setValue(CLOUD_BACKUP_HISTORY_KEY, '[]');
    }

    function buildCloudPublicUrl(cfg, objectKey) {
        const endpoint = cfg.endpoint
            ? cfg.endpoint.replace(/\/$/, '')
            : cfg.provider === 'oss'
                ? `https://${cfg.bucket}.oss-${cfg.region}.aliyuncs.com`
                : `https://${cfg.bucket}.cos.${cfg.region}.myqcloud.com`;
        return `${endpoint}/${objectKey.replace(/^\//, '')}`;
    }

    function getCloudBackupKind(source, downloadLocal) {
        if (source === 'auto') return 'auto_cloud_only';
        if (downloadLocal) return 'manual_local_plus_cloud';
        return 'manual_cloud_only';
    }

    function getCloudBackupKindLabel(kind) {
        if (kind === 'auto_cloud_only') return '自动云端备份';
        if (kind === 'manual_local_plus_cloud') return '手动本地备份 + 云同步';
        return '手动云端备份';
    }

    function escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatHistoryTime(value) {
        try {
            return new Date(value).toLocaleString();
        } catch (_) {
            return value || '-';
        }
    }

    // ============================================================
    // --- Web Crypto 签名工具（浏览器原生，精确可靠）---
    // ============================================================

    /**
     * HMAC-SHA1，返回 base64 字符串。
     * key / data 均接受 string（UTF-8 编码）或 ArrayBuffer / Uint8Array（raw bytes）。
     */
    async function hmacSha1Base64(key, data) {
        const enc = new TextEncoder();
        const keyBytes = (typeof key === 'string') ? enc.encode(key) : key;
        const dataBytes = (typeof data === 'string') ? enc.encode(data) : data;
        const cryptoKey = await crypto.subtle.importKey(
            'raw', keyBytes,
            { name: 'HMAC', hash: 'SHA-1' },
            false, ['sign']
        );
        const sig = await crypto.subtle.sign('HMAC', cryptoKey, dataBytes);
        return btoa(String.fromCharCode(...new Uint8Array(sig)));
    }

    /**
     * HMAC-SHA1，返回原始 Uint8Array bytes（供 COS 二次签名用）。
     */
    async function hmacSha1Raw(key, data) {
        const enc = new TextEncoder();
        const keyBytes = (typeof key === 'string') ? enc.encode(key) : key;
        const dataBytes = (typeof data === 'string') ? enc.encode(data) : data;
        const cryptoKey = await crypto.subtle.importKey(
            'raw', keyBytes,
            { name: 'HMAC', hash: 'SHA-1' },
            false, ['sign']
        );
        const sig = await crypto.subtle.sign('HMAC', cryptoKey, dataBytes);
        return new Uint8Array(sig);
    }

    async function hmacSha1Hex(key, data) {
        const sigRaw = await hmacSha1Raw(key, data);
        return Array.from(sigRaw).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    /**
     * SHA-1 hex，供 COS httpStringHash 使用。
     */
    async function sha1Hex(data) {
        const enc = new TextEncoder();
        const bytes = (typeof data === 'string') ? enc.encode(data) : data;
        const hash = await crypto.subtle.digest('SHA-1', bytes);
        return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // ============================================================
    // --- 阿里云 OSS 签名（Signature V1）---
    // 官方文档：https://help.aliyun.com/document_detail/31951.html
    // StringToSign = "PUT\n\n{ContentType}\n{Date}\n/{Bucket}/{Key}"
    // Authorization = "OSS {AK}:{Base64(HMAC-SHA1(SK, StringToSign))}"
    // ============================================================
    async function buildOssUploadParams(cfg, objectKey, contentType) {
        // OSS 要求 Date 格式：RFC 7231 / HTTP-date，例如 "Mon, 02 Jan 2006 15:04:05 GMT"
        const date = new Date().toUTCString();
        // 严格按文档：PUT\n{ContentMD5}\n{ContentType}\n{Date}\n{CanonicalizedOSSHeaders}{CanonicalizedResource}
        // ContentMD5 留空；无自定义 oss- 头所以 CanonicalizedOSSHeaders 为空
        const stringToSign = `PUT\n\n${contentType}\n${date}\n/${cfg.bucket}/${objectKey}`;
        const signature = await hmacSha1Base64(cfg.accessKeySecret, stringToSign);
        const authorization = `OSS ${cfg.accessKeyId}:${signature}`;
        const endpoint = cfg.endpoint
            ? cfg.endpoint.replace(/\/$/, '')
            : `https://${cfg.bucket}.oss-${cfg.region}.aliyuncs.com`;
        return {
            url: `${endpoint}/${objectKey}`,
            headers: {
                'Authorization': authorization,
                'Content-Type': contentType,
                'Date': date,
            },
        };
    }

    // ============================================================
    // --- 腾讯云 COS 签名（XML API, q-sign-algorithm=sha1）---
    // 官方文档：https://cloud.tencent.com/document/product/436/7778
    // ============================================================
    async function buildCosUploadParams(cfg, objectKey, contentType) {
        const now = Math.floor(Date.now() / 1000);
        const expire = now + 3600;
        const keyTime = `${now};${expire}`;

        // Step 1：SignKey = HMAC-SHA1(SecretKey, KeyTime) → hex string
        const signKeyHex = await hmacSha1Hex(cfg.accessKeySecret, keyTime);

        // Step 2：HttpString
        // 签名的 Header 只包含 content-type（key 小写，value URL编码）
        const encodedContentType = encodeURIComponent(contentType);
        const httpString = `put\n/${objectKey}\n\ncontent-type=${encodedContentType}\n`;

        // Step 3：StringToSign = "sha1\n{KeyTime}\n{SHA1(HttpString)}\n"
        const httpStringHash = await sha1Hex(httpString);
        const stringToSign = `sha1\n${keyTime}\n${httpStringHash}\n`;

        // Step 4：Signature = HMAC-SHA1(SignKey, StringToSign) → hex
        const signature = await hmacSha1Hex(signKeyHex, stringToSign);

        const authorization = [
            'q-sign-algorithm=sha1',
            `q-ak=${cfg.accessKeyId}`,
            `q-sign-time=${keyTime}`,
            `q-key-time=${keyTime}`,
            'q-header-list=content-type',
            'q-url-param-list=',
            `q-signature=${signature}`,
        ].join('&');

        const endpoint = cfg.endpoint
            ? cfg.endpoint.replace(/\/$/, '')
            : `https://${cfg.bucket}.cos.${cfg.region}.myqcloud.com`;
        return {
            url: `${endpoint}/${objectKey}`,
            headers: {
                'Authorization': authorization,
                'Content-Type': contentType,
            },
        };
    }

    // ============================================================
    // --- GM_xmlhttpRequest PUT（绕过 CSP）---
    // ============================================================
    function gmPutRequest(url, headers, body) {
        return new Promise((resolve) => {
            GM_xmlhttpRequest({
                method: 'PUT',
                url,
                headers,
                data: body,
                responseType: 'text',
                onload(resp) {
                    if (resp.status >= 200 && resp.status < 300) {
                        resolve({ ok: true, status: resp.status, message: 'OK' });
                    } else {
                        resolve({ ok: false, status: resp.status, message: resp.responseText || `HTTP ${resp.status}` });
                    }
                },
                onerror(err) { resolve({ ok: false, status: 0, message: String(err.error || '网络错误') }); },
                ontimeout()  { resolve({ ok: false, status: 0, message: '请求超时' }); },
                timeout: 120000,
            });
        });
    }

    /**
     * 上传文本内容到云存储（OSS / COS 统一入口）
     */
    async function cloudUpload(cfg, objectKey, content, contentType = 'text/plain') {
        const cleanKey = objectKey.replace(/^\//, '');
        if (cfg.provider === 'oss') {
            const { url, headers } = await buildOssUploadParams(cfg, cleanKey, contentType);
            return gmPutRequest(url, headers, content);
        } else if (cfg.provider === 'cos') {
            const { url, headers } = await buildCosUploadParams(cfg, cleanKey, contentType);
            return gmPutRequest(url, headers, content);
        }
        return { ok: false, status: 0, message: `不支持的云存储类型: ${cfg.provider}` };
    }

    // ============================================================
    // --- 导出流程核心逻辑 ---
    // ============================================================
    async function startExportProcess(mode, workspaceId, options = {}) {
        const {
            downloadLocal = true,
            source = 'manual',
            batchNo = null,
            silent = false,
        } = options;
        const btn = getExportButton();
        const targetKey = getBackupTargetKey(mode, workspaceId);
        btn.disabled = true;
        if (!await ensureAccessToken()) {
            btn.disabled = false;
            btn.textContent = 'Export Conversations';
            return;
        }

        const cloudCfg = loadCloudConfig();
        try {
            const exportEntries = [];
            const backupVersion = Number(batchNo || getNextBackupVersion(targetKey));
            const accountEmail = sanitizeNamePart(options.accountEmail || getCurrentAccountEmail() || 'unknown-account');
            const baseName = mode === 'team'
                ? `chatgpt_team_backup_${accountEmail}_${workspaceId || 'workspace'}`
                : `chatgpt_personal_backup_${accountEmail}`;
            const objectKey = buildCloudObjectKey(cloudCfg, baseName, 'json', backupVersion);
            const cloudAssetOptions = source === 'auto' && hasCompleteCloudConfig(cloudCfg)
                ? { cloudCfg, cloudObjectKey: objectKey }
                : {};

            btn.textContent = '📂 获取项目外对话…';
            const orphanIds = await collectIds(btn, workspaceId, null, cloudCfg);
            for (let i = 0; i < orphanIds.length; i++) {
                btn.textContent = `📥 根目录 (${i + 1}/${orphanIds.length})`;
                const convData = await getConversation(orphanIds[i], workspaceId);
                const jsonName = generateUniqueFilename(convData);
                const mdName = generateMarkdownFilename(convData);
                await hydrateConversationImageAssets(convData, exportEntries, '', workspaceId, cloudAssetOptions);
                addExportFile(exportEntries, jsonName, JSON.stringify(convData, null, 2));
                addExportFile(exportEntries, mdName, convertConversationToMarkdown(convData));
                await sleep(jitter());
            }

            btn.textContent = '🔍 获取项目列表…';
            const projects = await getProjects(workspaceId);
            for (const project of projects) {
                const projectName = sanitizeFilename(project.title);
                btn.textContent = `📂 项目: ${project.title}`;
                const projectConvIds = await collectIds(btn, workspaceId, project.id, cloudCfg);
                if (projectConvIds.length === 0) continue;
                for (let i = 0; i < projectConvIds.length; i++) {
                    btn.textContent = `📥 ${project.title.substring(0, 10)}... (${i + 1}/${projectConvIds.length})`;
                    const convData = await getConversation(projectConvIds[i], workspaceId);
                    const jsonName = generateUniqueFilename(convData);
                    const mdName = generateMarkdownFilename(convData);
                    await hydrateConversationImageAssets(convData, exportEntries, projectName, workspaceId, cloudAssetOptions);
                    addExportFile(exportEntries, `${projectName}/${jsonName}`, JSON.stringify(convData, null, 2));
                    addExportFile(exportEntries, `${projectName}/${mdName}`, convertConversationToMarkdown(convData));
                    await sleep(jitter());
                }
            }

            btn.textContent = '📄 生成 JSON…';
            const filename = objectKey.split('/').pop();
            const blob = downloadLocal
                ? downloadJsonExport(exportEntries, filename)
                : buildJsonExportBlob(exportEntries);
            if (downloadLocal) markBackupVersionUsed(targetKey, backupVersion);

            if (hasCompleteCloudConfig(cloudCfg)) {
                btn.textContent = '☁️ 上传到云存储…';
                const result = await cloudUpload(cloudCfg, objectKey, blob, 'application/json');
                if (result.ok) {
                    const imageAssets = source === 'auto' ? await uploadCloudImageAssets(cloudCfg, objectKey, exportEntries) : [];
                    const imageStats = getImageAssetExportStats(exportEntries);
                    appendCloudBackupHistory({
                        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                        createdAt: new Date().toISOString(),
                        kind: getCloudBackupKind(source, downloadLocal),
                        source,
                        mode,
                        workspaceId: workspaceId || '',
                        provider: cloudCfg.provider,
                        bucket: cloudCfg.bucket,
                        region: cloudCfg.region,
                        backupScope: cloudCfg.backupScope === 'full' ? 'full' : 'incremental',
                        objectKey,
                        url: buildCloudPublicUrl(cloudCfg, objectKey),
                        filename,
                        accountEmail,
                        batchNo: backupVersion,
                        imageAssetCount: imageAssets.length,
                        imageAssetFoundCount: imageStats.found,
                        imageAssetEmbeddedCount: imageStats.embedded,
                    });
                    markBackupVersionUsed(targetKey, backupVersion);
                    markCloudBackupDone(targetKey, source);
                    if (!silent) alert(`✅ 导出完成！JSON 导出包已同步上传到${cloudCfg.provider === 'oss' ? '阿里云 OSS' : '腾讯云 COS'}。`);
                } else {
                    if (!silent) alert(`⚠️ ${downloadLocal ? '本地 JSON 导出包已下载，但' : ''}云存储上传失败：${result.message}`);
                }
            } else {
                if (!silent) alert(downloadLocal ? '✅ 导出完成！JSON 导出包已下载。' : '⚠️ 云存储配置不完整，自动备份已跳过。');
            }

            btn.textContent = '✅ 完成';
        } catch (e) {
            console.error('[ChatGPT Exporter] 导出错误:', e);
            if (!silent) alert(`导出失败: ${e.message}。详情请查看控制台（F12 → Console）。`);
            btn.textContent = '⚠️ Error';
        } finally {
            setTimeout(() => { btn.disabled = false; btn.textContent = 'Export Conversations'; }, 3000);
        }
    }

    function startScheduledExport(options = {}) {
        const { mode = 'personal', workspaceId = null, autoConfirm = false, source = 'schedule' } = options;
        const proceed = async () => {
            try { await startExportProcess(mode, workspaceId, { source }); }
            catch (err) { console.error('[ChatGPT Exporter] 自动导出失败:', err); }
        };
        if (autoConfirm) { proceed(); return; }
        const modeLabel = mode === 'team' ? '团队空间' : '个人空间';
        if (confirm(`Chrome 扩展请求导出 ${modeLabel} 对话（来源: ${source}）。是否开始？`)) proceed();
    }

    function startAutoBackupIfNeeded() {
        let autoBackupRunning = false;
        const runAutoBackupCheck = async () => {
            if (autoBackupRunning) return;
            const cloudCfg = loadCloudConfig();
            if (!cloudCfg.autoBackupEnabled || !hasCompleteCloudConfig(cloudCfg)) return;
            autoBackupRunning = true;

            try {
                const targets = [{ mode: 'personal', workspaceId: null }];
                detectAllWorkspaceIds().forEach(workspaceId => {
                    targets.push({ mode: 'team', workspaceId });
                });
                const intervalMs = getAutoBackupIntervalMs(cloudCfg.dailyLimit);
                const accountEmail = getCurrentAccountEmail();

                for (const target of targets) {
                    const targetKey = getBackupTargetKey(target.mode, target.workspaceId);
                    const state = getBackupState(targetKey);
                    if (!isAutoBackupDue(state, intervalMs)) continue;

                    try {
                        await startExportProcess(target.mode, target.workspaceId, {
                            downloadLocal: false,
                            source: 'auto',
                            silent: true,
                            accountEmail,
                        });
                    } catch (err) {
                        console.error('[ChatGPT Exporter] 自动备份失败:', targetKey, err);
                    }
                }
            } finally {
                autoBackupRunning = false;
            }
        };
        setTimeout(runAutoBackupCheck, 5000);
        setInterval(runAutoBackupCheck, 60 * 1000);
    }

    // ============================================================
    // --- API 调用函数 ---
    // ============================================================
    async function getProjects(workspaceId) {
        if (!workspaceId) return [];
        const deviceId = getOaiDeviceId();
        if (!deviceId) throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        const headers = { 'Authorization': `Bearer ${accessToken}`, 'ChatGPT-Account-Id': workspaceId, 'oai-device-id': deviceId };
        const data = await fetchChatGptJsonWithRetry('/backend-api/gizmos/snorlax/sidebar', { headers }, '获取项目列表').catch(error => {
            console.warn('[ChatGPT Exporter] 获取项目列表失败，跳过项目导出:', error);
            return { items: [] };
        });
        const projects = [];
        data.items?.forEach(item => {
            if (item?.gizmo?.id && item?.gizmo?.display?.name)
                projects.push({ id: item.gizmo.id, title: item.gizmo.display.name });
        });
        return projects;
    }

    async function collectIds(btn, workspaceId, gizmoId, cloudCfg = loadCloudConfig()) {
        const all = new Set();
        const cutoffMs = getIncrementalCutoffMs();
        const deviceId = getOaiDeviceId();
        if (!deviceId) throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        const headers = { 'Authorization': `Bearer ${accessToken}`, 'oai-device-id': deviceId };
        if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;

        if (gizmoId) {
            let cursor = '0';
            do {
                const j = await fetchChatGptJsonWithRetry(
                    `/backend-api/gizmos/${gizmoId}/conversations?cursor=${cursor}`,
                    { headers },
                    `列举项目对话列表 ${gizmoId}`
                );
                j.items?.forEach(it => {
                    if (it.id && shouldIncludeConversationItem(it, cloudCfg, cutoffMs)) all.add(it.id);
                });
                cursor = j.cursor;
                await sleep(jitter());
            } while (cursor);
        } else {
            for (const is_archived of [false, true]) {
                let offset = 0, has_more = true, page = 0;
                do {
                    btn.textContent = `📂 项目外对话 (${is_archived ? 'Archived' : 'Active'} p${++page})`;
                    const j = await fetchChatGptJsonWithRetry(
                        `/backend-api/conversations?offset=${offset}&limit=${PAGE_LIMIT}&order=updated${is_archived ? '&is_archived=true' : ''}`,
                        { headers },
                        `列举项目外对话列表 ${is_archived ? 'Archived' : 'Active'} p${page}`
                    );
                    if (j.items && j.items.length > 0) {
                        j.items.forEach(it => {
                            if (it.id && shouldIncludeConversationItem(it, cloudCfg, cutoffMs)) all.add(it.id);
                        });
                        has_more = j.items.length === PAGE_LIMIT;
                        offset += j.items.length;
                    } else {
                        has_more = false;
                    }
                    await sleep(jitter());
                } while (has_more);
            }
        }
        return Array.from(all);
    }

    async function getConversation(id, workspaceId) {
        const deviceId = getOaiDeviceId();
        if (!deviceId) throw new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
        const headers = { 'Authorization': `Bearer ${accessToken}`, 'oai-device-id': deviceId };
        if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;
        const j = await fetchChatGptJsonWithRetry(`/backend-api/conversation/${id}`, { headers }, `获取对话详情 ${id}`);
        j.__fetched_at = new Date().toISOString();
        return j;
    }

    // ============================================================
    // --- UI ---
    // ============================================================
    function getExportButton() {
        let btn = document.getElementById('gpt-rescue-btn');
        if (!btn) {
            btn = document.createElement('button');
            btn.id = 'gpt-rescue-btn';
            btn.style.display = 'none';
            btn.textContent = 'Export Conversations';
            document.body.appendChild(btn);
        }
        return btn;
    }

    function detectAllWorkspaceIds() {
        const foundIds = new Set(capturedWorkspaceIds);
        try {
            const data = JSON.parse(document.getElementById('__NEXT_DATA__').textContent);
            const accounts = data?.props?.pageProps?.user?.accounts;
            if (accounts) Object.values(accounts).forEach(acc => { if (acc?.account?.id) foundIds.add(acc.account.id); });
        } catch (_) {}
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && (key.includes('account') || key.includes('workspace'))) {
                    const value = localStorage.getItem(key);
                    if (value) {
                        const m = value.match(/ws-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i);
                        if (m) foundIds.add(m[0]);
                    }
                }
            }
        } catch (_) {}
        return Array.from(foundIds);
    }

    // --- 输入框 / 按钮公共样式 ---
    const S = {
        input: 'width:100%;padding:8px 10px;border:1px solid #d1d5db;border-radius:7px;font-size:14px;box-sizing:border-box;',
        btn: (bg) => `padding:9px 18px;border:none;border-radius:8px;background:${bg};color:#fff;cursor:pointer;font-size:14px;font-weight:600;`,
    };

    function renderTabButton(id, label, active) {
        return `<button id="${id}" style="flex:1;padding:10px 12px;border:1px solid ${active ? '#10a37f' : '#d1d5db'};border-radius:8px;background:${active ? '#ecfdf5' : '#fff'};color:${active ? '#047857' : '#374151'};font-size:14px;font-weight:700;cursor:pointer;">${label}</button>`;
    }

    function renderCloudBackupHistoryTab() {
        const rows = loadCloudBackupHistory();
        const items = rows.map((row, index) => {
            const target = row.mode === 'team' ? `团队空间 ${escapeHtml(row.workspaceId || '-')}` : '个人空间';
            const provider = row.provider === 'oss' ? '阿里云 OSS' : '腾讯云 COS';
            const scope = row.backupScope === 'full' ? '全量' : '增量';
            return `<div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px;background:#fff;">
                <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;margin-bottom:8px;">
                    <div>
                        <div style="font-weight:700;color:#111827;font-size:14px;">${escapeHtml(getCloudBackupKindLabel(row.kind))}</div>
                        <div style="color:#6b7280;font-size:12px;margin-top:3px;">${escapeHtml(formatHistoryTime(row.createdAt))} · ${escapeHtml(target)} · ${scope} · 第 ${escapeHtml(row.batchNo || 1)} 批</div>
                    </div>
                    <span style="white-space:nowrap;background:#eef2ff;color:#4338ca;border-radius:99px;padding:3px 8px;font-size:12px;font-weight:700;">${provider}</span>
                </div>
                <div style="font-size:12px;color:#374151;line-height:1.6;">
                    <div>Bucket：<code style="word-break:break-all;">${escapeHtml(row.bucket || '-')}</code></div>
                    <div>路径：<code style="word-break:break-all;">${escapeHtml(row.objectKey || '-')}</code></div>
                    <div>文件：<code style="word-break:break-all;">${escapeHtml(row.filename || '-')}</code></div>
                    <div>图片：发现 <code>${escapeHtml(row.imageAssetFoundCount ?? '-')}</code> 张，抓取 <code>${escapeHtml(row.imageAssetEmbeddedCount ?? '-')}</code> 张，上传 <code>${escapeHtml(row.imageAssetCount || 0)}</code> 张 PNG</div>
                </div>
                <div style="display:flex;gap:8px;margin-top:10px;">
                    <button data-copy-path="${index}" style="padding:7px 10px;border:1px solid #d1d5db;border-radius:7px;background:#f9fafb;cursor:pointer;font-size:12px;">复制路径</button>
                    <button data-copy-url="${index}" style="padding:7px 10px;border:1px solid #d1d5db;border-radius:7px;background:#f9fafb;cursor:pointer;font-size:12px;">复制链接</button>
                </div>
            </div>`;
        }).join('');
        const empty = `<div style="border:1px dashed #d1d5db;border-radius:8px;padding:18px;text-align:center;color:#6b7280;background:#f9fafb;font-size:13px;">暂无云端备份历史。成功上传后会自动记录在这里。</div>`;
        return `<h2 style="margin-top:0;margin-bottom:16px;font-size:18px;">云端备份历史</h2>
            <div style="background:#f0f9ff;border:1px solid #7dd3fc;border-radius:8px;padding:10px 12px;font-size:12px;color:#0369a1;margin-bottom:12px;">
                自动备份只上传云端，不下载本地；手动本地备份完成后会立即同步一份云端备份。
            </div>
            <div id="cloud-history-list" style="display:flex;flex-direction:column;gap:10px;max-height:430px;overflow:auto;">${items || empty}</div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:16px;gap:10px;">
                <button id="cloud-history-clear" style="padding:9px 12px;border:1px solid #fecaca;border-radius:8px;background:#fff;color:#b91c1c;cursor:pointer;font-size:13px;">清空历史</button>
                <button id="cancel-btn" style="padding:10px 16px;border:1px solid #ccc;border-radius:8px;background:#fff;cursor:pointer;">关闭</button>
            </div>`;
    }

    async function copyText(text) {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return;
        }
        const input = document.createElement('textarea');
        input.value = text;
        input.style.position = 'fixed';
        input.style.left = '-9999px';
        document.body.appendChild(input);
        input.select();
        document.execCommand('copy');
        document.body.removeChild(input);
    }

    // --- 云存储配置弹窗 ---
    function showCloudConfigDialog() {
        if (document.getElementById('cloud-config-overlay')) return;
        const configStore = loadCloudConfigStore();
        const cfg = loadCloudConfig();

        const overlay = document.createElement('div');
        overlay.id = 'cloud-config-overlay';
        Object.assign(overlay.style, {
            position: 'fixed', top: 0, left: 0, width: '100%', height: '100%',
            backgroundColor: 'rgba(0,0,0,0.55)', zIndex: '99999',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontFamily: 'system-ui, sans-serif',
        });

        const dialog = document.createElement('div');
        Object.assign(dialog.style, {
            background: '#fff', padding: '28px', borderRadius: '14px',
            boxShadow: '0 8px 32px rgba(0,0,0,.25)', width: '500px',
            color: '#222', boxSizing: 'border-box', maxHeight: '90vh', overflowY: 'auto',
        });

        const po = cfg.provider === 'oss' ? 'selected' : '';
        const pc = cfg.provider === 'cos' ? 'selected' : '';
        const ec = cfg.enabled ? 'checked' : '';
        const ac = cfg.autoBackupEnabled !== false ? 'checked' : '';
        const si = cfg.backupScope !== 'full' ? 'selected' : '';
        const sf = cfg.backupScope === 'full' ? 'selected' : '';

        dialog.innerHTML = `
<h2 style="margin:0 0 20px;font-size:17px;font-weight:700;">☁️ 云存储配置</h2>
<label style="display:flex;align-items:center;gap:8px;margin-bottom:18px;cursor:pointer;">
  <input type="checkbox" id="cc-enabled" ${ec} style="width:16px;height:16px;">
  <span style="font-weight:600;">启用云存储上传（导出完成后自动上传 JSON）</span>
</label>
<div style="margin-bottom:14px;">
  <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;">云服务商</label>
  <select id="cc-provider" style="${S.input}">
    <option value="oss" ${po}>阿里云 OSS</option>
    <option value="cos" ${pc}>腾讯云 COS</option>
  </select>
</div>
<div style="margin-bottom:14px;">
  <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;">AccessKey ID</label>
  <input id="cc-ak" type="text" value="${cfg.accessKeyId}" placeholder="LTAI5t..." style="${S.input}">
</div>
<div style="margin-bottom:14px;">
  <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;">AccessKey Secret</label>
  <input id="cc-sk" type="password" value="${cfg.accessKeySecret}" placeholder="••••••••••••••••" style="${S.input}">
</div>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px;">
  <div>
    <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;">Bucket 名称</label>
    <input id="cc-bucket" type="text" value="${cfg.bucket}" placeholder="my-bucket" style="${S.input}">
  </div>
  <div>
    <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;" id="cc-region-label">Region</label>
    <input id="cc-region" type="text" value="${cfg.region}" placeholder="cn-hangzhou" style="${S.input}">
  </div>
</div>
<div style="margin-bottom:14px;">
  <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;">
    自定义 Endpoint <span style="font-weight:400;color:#888;">（可选，留空自动构建）</span>
  </label>
  <input id="cc-endpoint" type="text" value="${cfg.endpoint}" placeholder="https://my-bucket.oss-cn-xxx.aliyuncs.com" style="${S.input}">
</div>
<div style="margin-bottom:14px;">
  <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;">存储路径前缀</label>
  <input id="cc-prefix" type="text" value="${cfg.pathPrefix}" placeholder="backup/ai/chatgpt-export" style="${S.input}">
</div>
<div style="margin-bottom:14px;">
  <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;">备份范围</label>
  <select id="cc-backup-scope" style="${S.input}">
    <option value="incremental" ${si}>增量备份（最近 24 小时内更新）</option>
    <option value="full" ${sf}>全量备份（所有聊天记录）</option>
  </select>
</div>
<label style="display:flex;align-items:center;gap:8px;margin-bottom:14px;cursor:pointer;">
  <input type="checkbox" id="cc-auto-enabled" ${ac} style="width:16px;height:16px;">
  <span style="font-weight:600;">启用自动备份（仅上传云端，不下载本地）</span>
</label>
<div style="margin-bottom:14px;">
  <label style="display:block;font-size:13px;font-weight:600;margin-bottom:5px;">每日自动备份次数上限</label>
  <input id="cc-daily-limit" type="number" min="1" max="24" value="${Number(cfg.dailyLimit || 3)}" style="${S.input}">
</div>
<div id="cc-provider-hint" style="background:#f0f9ff;border:1px solid #7dd3fc;border-radius:8px;padding:10px 12px;font-size:12px;color:#0369a1;margin-bottom:4px;"></div>
<div style="display:flex;justify-content:space-between;align-items:center;margin-top:24px;gap:10px;">
  <button id="cc-test" style="${S.btn('#6366f1')}">🔌 测试连接</button>
  <div style="display:flex;gap:10px;">
    <button id="cc-cancel" style="${S.btn('#6b7280')}">取消</button>
    <button id="cc-save" style="${S.btn('#10a37f')}">保存配置</button>
  </div>
</div>
<div id="cc-msg" style="margin-top:12px;font-size:13px;min-height:20px;text-align:center;"></div>`;

        overlay.appendChild(dialog);
        document.body.appendChild(overlay);

        const readFormConfig = () => ({
            enabled: dialog.querySelector('#cc-enabled').checked,
            provider: dialog.querySelector('#cc-provider').value,
            accessKeyId: dialog.querySelector('#cc-ak').value.trim(),
            accessKeySecret: dialog.querySelector('#cc-sk').value.trim(),
            bucket: dialog.querySelector('#cc-bucket').value.trim(),
            region: dialog.querySelector('#cc-region').value.trim(),
            endpoint: dialog.querySelector('#cc-endpoint').value.trim(),
            pathPrefix: dialog.querySelector('#cc-prefix').value.trim() || 'backup/ai/chatgpt-export',
            backupScope: dialog.querySelector('#cc-backup-scope').value === 'full' ? 'full' : 'incremental',
            autoBackupEnabled: dialog.querySelector('#cc-auto-enabled').checked,
            dailyLimit: Math.max(1, Number(dialog.querySelector('#cc-daily-limit').value || 3)),
        });

        const fillProviderConfig = (provider) => {
            const nextCfg = configStore.cloudConfigs[provider] || normalizeCloudConfig({ provider });
            dialog.querySelector('#cc-enabled').checked = !!nextCfg.enabled;
            dialog.querySelector('#cc-ak').value = nextCfg.accessKeyId || '';
            dialog.querySelector('#cc-sk').value = nextCfg.accessKeySecret || '';
            dialog.querySelector('#cc-bucket').value = nextCfg.bucket || '';
            dialog.querySelector('#cc-region').value = nextCfg.region || '';
            dialog.querySelector('#cc-endpoint').value = nextCfg.endpoint || '';
            dialog.querySelector('#cc-prefix').value = nextCfg.pathPrefix || 'backup/ai/chatgpt-export';
            dialog.querySelector('#cc-backup-scope').value = nextCfg.backupScope === 'full' ? 'full' : 'incremental';
            dialog.querySelector('#cc-auto-enabled').checked = nextCfg.autoBackupEnabled !== false;
            dialog.querySelector('#cc-daily-limit').value = Number(nextCfg.dailyLimit || 3);
        };

        const updateHint = () => {
            const p = dialog.querySelector('#cc-provider').value;
            const ri = dialog.querySelector('#cc-region');
            const hl = dialog.querySelector('#cc-region-label');
            const he = dialog.querySelector('#cc-provider-hint');
            if (p === 'oss') {
                ri.placeholder = 'cn-hangzhou';
                hl.textContent = 'Region（OSS 地域）';
                he.innerHTML = '⚙️ OSS Region 填地域 ID，如 <code>cn-hangzhou</code>、<code>cn-wuhan-lr</code>。OSS 控制台需开启 CORS：允许所有来源、PUT 方法、Authorization / Content-Type / Date 头。';
            } else {
                ri.placeholder = 'ap-guangzhou';
                hl.textContent = 'Region（COS 地域）';
                he.innerHTML = '⚙️ COS Region 填地域 ID，如 <code>ap-guangzhou</code>、<code>ap-beijing</code>。COS 控制台需开启 CORS：允许所有来源、PUT 方法、Authorization / Content-Type 头。';
            }
        };
        updateHint();
        dialog.querySelector('#cc-provider').addEventListener('change', () => {
            const previousProvider = configStore.activeProvider;
            configStore.cloudConfigs[previousProvider] = normalizeCloudConfig(Object.assign(readFormConfig(), { provider: previousProvider }));
            configStore.activeProvider = dialog.querySelector('#cc-provider').value;
            fillProviderConfig(configStore.activeProvider);
            updateHint();
        });

        const msgEl = dialog.querySelector('#cc-msg');
        const setMsg = (text, color = '#374151') => { msgEl.textContent = text; msgEl.style.color = color; };

        dialog.querySelector('#cc-cancel').onclick = () => document.body.removeChild(overlay);
        overlay.onclick = (e) => { if (e.target === overlay) document.body.removeChild(overlay); };

        dialog.querySelector('#cc-save').onclick = () => {
            const newCfg = readFormConfig();
            configStore.activeProvider = newCfg.provider;
            configStore.cloudConfigs[newCfg.provider] = normalizeCloudConfig(newCfg);
            saveCloudConfigStore(configStore);
            setMsg('✅ 配置已保存！', '#059669');
            setTimeout(() => document.body.removeChild(overlay), 1200);
        };

        dialog.querySelector('#cc-test').onclick = async () => {
            const testCfg = Object.assign(readFormConfig(), { enabled: true });
            if (!testCfg.accessKeyId || !testCfg.accessKeySecret || !testCfg.bucket) {
                setMsg('⚠️ 请先填写 AK、SK 和 Bucket 名称。', '#d97706');
                return;
            }
            setMsg('🔌 测试上传中…', '#6366f1');
            const testContent = `ChatGPT Exporter 连接测试\n时间: ${new Date().toISOString()}\n提供商: ${testCfg.provider}`;
            const objectKey = buildCloudObjectKey(testCfg, 'connection-test', 'txt', 1);
            try {
                const result = await cloudUpload(testCfg, objectKey, testContent, 'text/plain');
                if (result.ok) {
                    setMsg('✅ 连接成功！文件已上传到云存储。', '#059669');
                } else {
                    setMsg(`❌ 上传失败 (${result.status})：${result.message}`, '#dc2626');
                }
            } catch (e) {
                setMsg(`❌ 异常：${e.message}`, '#dc2626');
            }
        };
    }

    // --- 主导出对话框 ---
    function showExportDialog() {
        if (document.getElementById('export-dialog-overlay')) return;

        const overlay = document.createElement('div');
        overlay.id = 'export-dialog-overlay';
        Object.assign(overlay.style, {
            position: 'fixed', top: 0, left: 0, width: '100%', height: '100%',
            backgroundColor: 'rgba(0,0,0,0.5)', zIndex: '99998',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontFamily: 'system-ui, sans-serif',
        });

        const dialog = document.createElement('div');
        dialog.id = 'export-dialog';
        Object.assign(dialog.style, {
            background: '#fff', padding: '24px', borderRadius: '12px',
            boxShadow: '0 5px 15px rgba(0,0,0,.3)', width: '560px',
            color: '#333', boxSizing: 'border-box', maxHeight: '90vh', overflowY: 'auto',
        });

        const closeDialog = () => document.body.removeChild(overlay);

        const renderStep = (step) => {
            const cloudCfg = loadCloudConfig();
            const cloudBadge = cloudCfg.enabled
                ? `<span style="background:#d1fae5;color:#065f46;font-size:11px;padding:2px 7px;border-radius:99px;margin-left:8px;font-weight:600;">☁️ 云同步已启用</span>`
                : `<span style="background:#f3f4f6;color:#6b7280;font-size:11px;padding:2px 7px;border-radius:99px;margin-left:8px;">仅本地</span>`;

            const tabs = `<div style="display:flex;gap:8px;margin-bottom:18px;">
                ${renderTabButton('export-tab', '导出', step !== 'history')}
                ${renderTabButton('cloud-history-tab', '云端备份历史', step === 'history')}
            </div>`;

            let html = tabs;
            if (step === 'team') {
                const detectedIds = detectAllWorkspaceIds();
                html += `<h2 style="margin-top:0;margin-bottom:20px;font-size:18px;">导出团队空间${cloudBadge}</h2>`;
                if (detectedIds.length > 1) {
                    html += `<div style="background:#eef2ff;border:1px solid #818cf8;border-radius:8px;padding:12px;margin-bottom:20px;">
                        <p style="margin:0 0 12px;font-weight:bold;color:#4338ca;">🔎 检测到多个 Workspace，请选择:</p><div id="workspace-id-list">`;
                    detectedIds.forEach((id, i) => {
                        html += `<label style="display:block;margin-bottom:8px;padding:8px;border-radius:6px;cursor:pointer;border:1px solid #ddd;background:#fff;">
                            <input type="radio" name="workspace_id" value="${id}" ${i === 0 ? 'checked' : ''}>
                            <code style="margin-left:8px;font-family:monospace;color:#555;">${id}</code></label>`;
                    });
                    html += `</div></div>`;
                } else if (detectedIds.length === 1) {
                    html += `<div style="background:#f0fdf4;border:1px solid #4ade80;border-radius:8px;padding:12px;margin-bottom:20px;">
                        <p style="margin:0 0 8px;font-weight:bold;color:#166534;">✅ 已自动检测到 Workspace ID:</p>
                        <code id="workspace-id-code" style="background:#e0e7ff;padding:4px 8px;border-radius:4px;font-family:monospace;color:#4338ca;word-break:break-all;">${detectedIds[0]}</code></div>`;
                } else {
                    html += `<div style="background:#fffbeb;border:1px solid #facc15;border-radius:8px;padding:12px;margin-bottom:20px;">
                        <p style="margin:0;color:#92400e;">⚠️ 未能自动检测到 Workspace ID。</p>
                        <p style="margin:8px 0 0;font-size:12px;color:#92400e;">请尝试刷新页面或打开一个团队对话，或在下方手动输入。</p></div>
                        <label for="team-id-input" style="display:block;margin-bottom:8px;font-weight:bold;">手动输入 Team Workspace ID:</label>
                        <input type="text" id="team-id-input" placeholder="粘贴您的 Workspace ID (ws-...)" style="${S.input}">`;
                }
                html += `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:24px;">
                    <button id="back-btn" style="padding:10px 16px;border:1px solid #ccc;border-radius:8px;background:#fff;cursor:pointer;">返回</button>
                    <button id="start-team-export-btn" style="${S.btn('#10a37f')}">开始导出 (JSON)</button></div>`;
            } else if (step === 'history') {
                html += renderCloudBackupHistoryTab();
            } else {
                html += `<h2 style="margin-top:0;margin-bottom:20px;font-size:18px;">选择要导出的空间${cloudBadge}</h2>
                    <div style="display:flex;flex-direction:column;gap:12px;">
                        <button id="select-personal-btn" style="padding:16px;text-align:left;border:1px solid #ccc;border-radius:8px;background:#f9fafb;cursor:pointer;width:100%;">
                            <strong style="font-size:16px;">个人空间</strong>
                            <p style="margin:4px 0 0;color:#666;">导出您个人账户下的所有对话。</p></button>
                        <button id="select-team-btn" style="padding:16px;text-align:left;border:1px solid #ccc;border-radius:8px;background:#f9fafb;cursor:pointer;width:100%;">
                            <strong style="font-size:16px;">团队空间</strong>
                            <p style="margin:4px 0 0;color:#666;">导出团队空间下的对话，将自动检测 ID。</p></button>
                        <button id="cloud-config-btn" style="padding:12px 16px;text-align:left;border:1px dashed #a5b4fc;border-radius:8px;background:#eef2ff;cursor:pointer;width:100%;color:#4338ca;font-weight:600;">
                            ☁️ 云存储配置（OSS / COS）…</button>
                    </div>
                    <div style="display:flex;justify-content:flex-end;margin-top:20px;">
                        <button id="cancel-btn" style="padding:10px 16px;border:1px solid #ccc;border-radius:8px;background:#fff;cursor:pointer;">取消</button></div>`;
            }
            dialog.innerHTML = html;

            dialog.querySelector('#export-tab').onclick = () => renderStep('initial');
            dialog.querySelector('#cloud-history-tab').onclick = () => renderStep('history');

            if (step === 'initial') {
                dialog.querySelector('#select-personal-btn').onclick = () => { closeDialog(); startExportProcess('personal', null, { source: 'manual' }); };
                dialog.querySelector('#select-team-btn').onclick = () => renderStep('team');
                dialog.querySelector('#cancel-btn').onclick = closeDialog;
                dialog.querySelector('#cloud-config-btn').onclick = () => { closeDialog(); showCloudConfigDialog(); };
            } else if (step === 'history') {
                const rows = loadCloudBackupHistory();
                dialog.querySelector('#cancel-btn').onclick = closeDialog;
                dialog.querySelector('#cloud-history-clear').onclick = () => {
                    if (!confirm('确认清空云端备份历史记录？此操作不会删除云端文件。')) return;
                    clearCloudBackupHistory();
                    renderStep('history');
                };
                dialog.querySelectorAll('[data-copy-path]').forEach(btn => {
                    btn.onclick = async () => {
                        const row = rows[Number(btn.getAttribute('data-copy-path'))];
                        await copyText(row?.objectKey || '');
                        btn.textContent = '已复制';
                    };
                });
                dialog.querySelectorAll('[data-copy-url]').forEach(btn => {
                    btn.onclick = async () => {
                        const row = rows[Number(btn.getAttribute('data-copy-url'))];
                        await copyText(row?.url || '');
                        btn.textContent = '已复制';
                    };
                });
            } else {
                dialog.querySelector('#back-btn').onclick = () => renderStep('initial');
                dialog.querySelector('#start-team-export-btn').onclick = () => {
                    let workspaceId = '';
                    const rc = dialog.querySelector('input[name="workspace_id"]:checked');
                    const ce = dialog.querySelector('#workspace-id-code');
                    const ie = dialog.querySelector('#team-id-input');
                    if (rc) workspaceId = rc.value;
                    else if (ce) workspaceId = ce.textContent;
                    else if (ie) workspaceId = ie.value.trim();
                    if (!workspaceId) { alert('请选择或输入一个有效的 Team Workspace ID！'); return; }
                    closeDialog();
                    startExportProcess('team', workspaceId, { source: 'manual' });
                };
            }
        };

        overlay.appendChild(dialog);
        document.body.appendChild(overlay);
        overlay.onclick = (e) => { if (e.target === overlay) closeDialog(); };
        renderStep('initial');
    }

    // --- 悬浮按钮 ---
    function addBtn() {
        if (document.getElementById('gpt-rescue-btn')) return;
        const b = document.createElement('button');
        b.id = 'gpt-rescue-btn';
        b.textContent = 'Export Conversations';
        Object.assign(b.style, {
            position: 'fixed', bottom: '24px', right: '24px', zIndex: '99997',
            padding: '10px 14px', borderRadius: '8px', border: 'none', cursor: 'pointer',
            fontWeight: 'bold', background: '#10a37f', color: '#fff', fontSize: '14px',
            boxShadow: '0 3px 12px rgba(0,0,0,.15)', userSelect: 'none',
        });
        b.onclick = showExportDialog;
        document.body.appendChild(b);
    }

    // ============================================================
    // --- 脚本启动与外部 API ---
    // ============================================================
    setTimeout(addBtn, 2000);
    startAutoBackupIfNeeded();

    window.ChatGPTExporter = window.ChatGPTExporter || {};
    Object.assign(window.ChatGPTExporter, {
        showDialog: showExportDialog,
        showCloudConfig: showCloudConfigDialog,
        startManualExport: (mode = 'personal', workspaceId = null) => startExportProcess(mode, workspaceId, { source: 'manual' }),
        startScheduledExport,
    });

    document.documentElement.setAttribute('data-chatgpt-exporter-ready', '1');
    window.dispatchEvent(new CustomEvent('CHATGPT_EXPORTER_READY'));

    window.addEventListener('message', (event) => {
        if (event.source !== window) return;
        const data = event.data || {};
        if (data?.type !== 'CHATGPT_EXPORTER_COMMAND') return;
        const api = window.ChatGPTExporter;
        if (!api) return;
        try {
            switch (data.action) {
                case 'START_SCHEDULED_EXPORT': api.startScheduledExport(data.payload || {}); break;
                case 'OPEN_DIALOG': api.showDialog(); break;
                case 'START_MANUAL_EXPORT': api.startManualExport(data.payload?.mode, data.payload?.workspaceId); break;
                default: console.warn('[ChatGPT Exporter] 未知命令:', data.action);
            }
        } catch (err) {
            console.error('[ChatGPT Exporter] 处理命令失败:', err);
        }
    });

})();
