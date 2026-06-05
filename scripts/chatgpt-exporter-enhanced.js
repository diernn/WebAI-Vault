// ==UserScript==
// @name         WebAI Vault - ChatGPT Exporter
// @version      2.2.4
// @description  WebAI Vault 的 ChatGPT 网页适配器：导出会话、图片和附件，支持本地 JSON、单页 ZIP、OSS/COS 云端备份。
// @author       WebAI Vault Contributors
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @require      https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      *.aliyuncs.com
// @connect      *.myqcloud.com
// @connect      *
// @license      MIT
// @namespace    https://github.com/diernn/WebAI-Vault
// @homepageURL  https://github.com/diernn/WebAI-Vault
// @supportURL   https://github.com/diernn/WebAI-Vault/issues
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
    const CURRENT_PAGE_DOM_ASSET_LIMIT = 30;
    const CURRENT_PAGE_MAX_ASSET_BYTES = 30 * 1024 * 1024;
    const CURRENT_PAGE_EXPORT_DEBUG_PREFIX = '[ChatGPT Exporter][CurrentPageZip]';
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

    function ensureExporterNoticeHost() {
        let host = document.getElementById('chatgpt-exporter-notice-host');
        if (host) return host;
        host = document.createElement('div');
        host.id = 'chatgpt-exporter-notice-host';
        Object.assign(host.style, {
            position: 'fixed',
            top: '18px',
            right: '18px',
            zIndex: '100000',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
            width: 'min(360px, calc(100vw - 36px))',
            pointerEvents: 'none',
            fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        });
        document.body.appendChild(host);
        return host;
    }

    function showExporterNotice(message, type = 'info', options = {}) {
        const host = ensureExporterNoticeHost();
        const card = document.createElement('div');
        const titleMap = {
            success: '完成',
            error: '失败',
            warning: '注意',
            info: '提示',
        };
        const borderMap = {
            success: '#0d0d0d',
            error: '#404040',
            warning: '#737373',
            info: '#d9d9d9',
        };
        card.setAttribute('role', type === 'error' ? 'alert' : 'status');
        Object.assign(card.style, {
            pointerEvents: 'auto',
            background: '#fff',
            color: '#0d0d0d',
            border: `1px solid ${borderMap[type] || borderMap.info}`,
            borderLeft: `4px solid ${borderMap[type] || '#0d0d0d'}`,
            borderRadius: '10px',
            boxShadow: '0 14px 36px rgba(0,0,0,.18)',
            padding: '12px 14px',
            transform: 'translateY(-6px)',
            opacity: '0',
            transition: 'opacity .16s ease, transform .16s ease',
        });
        card.innerHTML = `<div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;">
            <div style="min-width:0;">
                <div style="font-size:13px;font-weight:700;margin-bottom:4px;">${escapeHtml(titleMap[type] || titleMap.info)}</div>
                <div style="font-size:13px;line-height:1.5;color:#3f3f3f;white-space:pre-wrap;word-break:break-word;">${escapeHtml(message)}</div>
            </div>
            <button type="button" aria-label="关闭提示" style="border:0;background:transparent;color:#737373;font-size:18px;line-height:1;cursor:pointer;padding:0 2px;">×</button>
        </div>`;
        const remove = () => {
            card.style.opacity = '0';
            card.style.transform = 'translateY(-6px)';
            setTimeout(() => card.remove(), 180);
        };
        card.querySelector('button').onclick = remove;
        host.appendChild(card);
        requestAnimationFrame(() => {
            card.style.opacity = '1';
            card.style.transform = 'translateY(0)';
        });
        const duration = Number(options.duration || (type === 'error' ? 7000 : 4200));
        if (duration > 0) setTimeout(remove, duration);
        return card;
    }

    function showExporterConfirm(message, options = {}) {
        return new Promise(resolve => {
            const overlay = document.createElement('div');
            overlay.id = 'chatgpt-exporter-confirm-overlay';
            Object.assign(overlay.style, {
                position: 'fixed',
                inset: '0',
                zIndex: '100001',
                background: 'rgba(0,0,0,.45)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '20px',
                fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
            });
            const dialog = document.createElement('div');
            Object.assign(dialog.style, {
                width: 'min(420px, 100%)',
                background: '#fff',
                color: '#0d0d0d',
                border: '1px solid #d9d9d9',
                borderRadius: '12px',
                boxShadow: '0 20px 60px rgba(0,0,0,.28)',
                padding: '20px',
                boxSizing: 'border-box',
            });
            dialog.innerHTML = `<h2 style="margin:0 0 10px;font-size:17px;font-weight:750;">${escapeHtml(options.title || '确认操作')}</h2>
                <p style="margin:0;color:#3f3f3f;font-size:14px;line-height:1.6;white-space:pre-wrap;">${escapeHtml(message)}</p>
                <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:20px;">
                    <button id="exporter-confirm-cancel" type="button" style="padding:9px 14px;border:1px solid #d9d9d9;border-radius:8px;background:#fff;color:#0d0d0d;cursor:pointer;">${escapeHtml(options.cancelText || '取消')}</button>
                    <button id="exporter-confirm-ok" type="button" style="padding:9px 14px;border:1px solid #0d0d0d;border-radius:8px;background:#0d0d0d;color:#fff;cursor:pointer;font-weight:650;">${escapeHtml(options.okText || '确认')}</button>
                </div>`;
            const close = (value) => {
                overlay.remove();
                resolve(value);
            };
            dialog.querySelector('#exporter-confirm-cancel').onclick = () => close(false);
            dialog.querySelector('#exporter-confirm-ok').onclick = () => close(true);
            overlay.onclick = (event) => { if (event.target === overlay) close(false); };
            overlay.appendChild(dialog);
            document.body.appendChild(overlay);
            dialog.querySelector('#exporter-confirm-ok').focus();
        });
    }

    async function ensureAccessToken() {
        if (accessToken) return accessToken;
        try {
            const session = await (await fetch('/api/auth/session?unstable_client=true')).json();
            if (session.accessToken) { accessToken = session.accessToken; return accessToken; }
        } catch (_) {}
        showExporterNotice('无法获取 Access Token。请刷新页面或打开任意一个对话后再试。', 'error');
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
        return getConversationResourceParts(convData).filter(part => part.content_type === 'image_asset_pointer');
    }

    function getConversationResourceParts(convData) {
        const parts = [];
        Object.values(convData?.mapping || {}).forEach(node => {
            const message = node?.message;
            const messageParts = message?.content?.parts;
            if (Array.isArray(messageParts)) {
                messageParts.forEach(part => {
                    if (part?.content_type === 'image_asset_pointer' && part.asset_pointer) parts.push(part);
                    if (part?.file_id || part?.asset_pointer || part?.download_url || part?.url) parts.push(part);
                });
            }
            const attachments = message?.metadata?.attachments || message?.metadata?.files || [];
            if (Array.isArray(attachments)) {
                attachments.forEach(attachment => {
                    if (!attachment || typeof attachment !== 'object') return;
                    if (attachment.file_id || attachment.id || attachment.asset_pointer || attachment.download_url || attachment.url) {
                        attachment.__local_export_attachment = true;
                        parts.push(attachment);
                    }
                });
            }
        });
        return Array.from(new Set(parts));
    }

    function getAssetFileId(assetPointer) {
        return String(assetPointer || '').replace(/^sediment:\/\//, '').replace(/^file-service:\/\//, '');
    }

    function getResourceFileId(part) {
        return getAssetFileId(part.asset_pointer || part.file_id || part.fileId || part.id || part.file?.id || '');
    }

    function getResourceOriginalName(part, fallback) {
        return sanitizeFilename(part.name || part.filename || part.file_name || part.fileName || part.title || fallback || 'asset');
    }

    function getResourceMimeType(part, blob) {
        return part.mime_type || part.mimeType || part.content_type_mime || blob?.type || 'application/octet-stream';
    }

    function getExtensionFromMime(mimeType) {
        const map = {
            'image/png': 'png',
            'image/jpeg': 'jpg',
            'image/webp': 'webp',
            'image/gif': 'gif',
            'application/pdf': 'pdf',
            'text/plain': 'txt',
            'text/csv': 'csv',
            'application/json': 'json',
            'application/zip': 'zip',
        };
        return map[String(mimeType || '').toLowerCase()] || '';
    }

    function getResourceExtension(part, mimeType) {
        const name = getResourceOriginalName(part, '');
        const match = name.match(/\.([a-z0-9]{1,10})$/i);
        return (match?.[1] || getExtensionFromMime(mimeType) || 'bin').toLowerCase();
    }

    function normalizeChatGptUrl(url) {
        if (!url || String(url).startsWith('sediment://') || String(url).startsWith('file-service://')) return '';
        return new URL(url, location.origin).href;
    }

    function getResourceCandidateUrls(part) {
        const fileId = getResourceFileId(part);
        const conversationId = part.__conversation_id || '';
        return [
            part.download_url,
            part.downloadUrl,
            part.url,
            part.metadata?.asset_pointer_link,
            part.metadata?.watermarked_asset_pointer,
            part.metadata?.download_url,
            part.metadata?.downloadUrl,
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

    function getImageAssetCandidateUrls(part) {
        return getResourceCandidateUrls(part);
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

    async function parseBlobJson(blob) {
        try {
            return JSON.parse(await blob.text());
        } catch (_) {
            return null;
        }
    }

    function getFilenameFromUrl(url) {
        try {
            const parsed = new URL(url, location.origin);
            const fn = parsed.searchParams.get('fn');
            if (fn) return sanitizeFilename(fn);
            const name = parsed.pathname.split('/').filter(Boolean).pop() || '';
            return sanitizeFilename(decodeURIComponent(name));
        } catch (_) {
            return '';
        }
    }

    async function unwrapChatGptDownloadBlob(result, headers, depth = 0) {
        if (!result?.blob || depth > 2) return result;
        const json = await parseBlobJson(result.blob);
        const downloadUrl = json?.download_url || json?.downloadUrl || json?.url;
        if (!downloadUrl || json?.status === 'error') return result;
        const follow = await gmGetBlob(normalizeChatGptUrl(downloadUrl), headers);
        if (!follow.ok) return result;
        follow.fileName = json.file_name || json.filename || getFilenameFromUrl(downloadUrl);
        follow.mimeType = json.mime_type || follow.blob?.type || '';
        follow.fileSizeBytes = json.file_size_bytes || follow.blob?.size || 0;
        follow.metadataSourceUrl = result.url;
        return unwrapChatGptDownloadBlob(follow, headers, depth + 1);
    }

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('图片读取失败'));
            reader.readAsDataURL(blob);
        });
    }

    function dataUrlToBlob(dataUrl) {
        const match = String(dataUrl || '').match(/^data:([^;,]+)?(;base64)?,(.*)$/);
        if (!match) throw new Error('data URL 格式无效');
        const mimeType = match[1] || 'application/octet-stream';
        const body = match[2] ? atob(match[3]) : decodeURIComponent(match[3]);
        const bytes = new Uint8Array(body.length);
        for (let i = 0; i < body.length; i++) bytes[i] = body.charCodeAt(i);
        return new Blob([bytes], { type: mimeType });
    }

    async function sha256BlobHex(blob) {
        const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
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
        return `${baseDir}/${assetPath.replace(/\.[a-z0-9]+\.data-url\.txt$/i, '.png')}`;
    }

    function buildCloudResourceObjectKey(jsonObjectKey, kind, hash, name, mimeType) {
        const baseDir = jsonObjectKey.replace(/\/[^/]*$/, '');
        const folder = kind === 'image' ? 'assets/images' : 'assets/files';
        const extension = getResourceExtension({ filename: name }, mimeType);
        const cleanName = sanitizeNamePart(name || `${kind}.${extension}`) || `${kind}.${extension}`;
        const withoutExt = cleanName.replace(/\.[a-z0-9]{1,10}$/i, '');
        return `${baseDir}/${folder}/${hash.slice(0, 12)}-${withoutExt}.${extension}`;
    }

    async function fetchResourceBlob(part, workspaceId) {
        const headers = {};
        if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
        if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;
        const errors = [];
        for (const url of getResourceCandidateUrls(part)) {
            const result = await gmGetBlob(url, headers);
            if (!result.ok) {
                errors.push({ url, status: result.status, message: String(result.message || '').slice(0, 240) });
                continue;
            }
            const unwrapped = await unwrapChatGptDownloadBlob(result, headers);
            if (unwrapped.blob?.size > 0) return {
                blob: unwrapped.blob,
                sourceUrl: unwrapped.url,
                metadataSourceUrl: unwrapped.metadataSourceUrl || '',
                fileName: unwrapped.fileName || '',
                mimeType: unwrapped.mimeType || '',
                fileSizeBytes: unwrapped.fileSizeBytes || unwrapped.blob.size,
            };
            errors.push({ url, status: result.status, message: '响应为空文件' });
        }
        part.metadata = part.metadata || {};
        part.metadata.local_export = part.metadata.local_export || {};
        part.metadata.local_export.fetch_errors = errors;
        return null;
    }

    async function fetchImageAssetDataUrl(part, workspaceId) {
        const fetched = await fetchResourceBlob(part, workspaceId);
        if (!fetched) return null;
        const dataUrl = await blobToDataUrl(fetched.blob);
        if (dataUrl.startsWith('data:image/')) return { dataUrl, sourceUrl: fetched.sourceUrl };
        part.metadata = part.metadata || {};
        part.metadata.local_export = part.metadata.local_export || {};
        part.metadata.local_export.fetch_errors = [{ url: fetched.sourceUrl, status: 200, message: '响应不是图片 data-url' }];
        return null;
    }

    async function hydrateConversationResourceAssets(convData, exportEntries, basePath, workspaceId, options = {}) {
        const resourceParts = getConversationResourceParts(convData);
        if (!resourceParts.length) return;
        const convId = sanitizeNamePart(convData.conversation_id || 'conversation');
        const assetHashIndex = options.assetHashIndex || new Map();
        for (let index = 0; index < resourceParts.length; index++) {
            const part = resourceParts[index];
            part.__conversation_id = convData.conversation_id || '';
            part.metadata = part.metadata || {};
            part.metadata.local_export = {
                exported_at: new Date().toISOString(),
                status: 'pointer_only',
            };
            try {
                const fetched = await fetchResourceBlob(part, workspaceId);
                if (!fetched) continue;
                const hash = await sha256BlobHex(fetched.blob);
                const cached = assetHashIndex.get(hash);
                if (cached) {
                    part.metadata.local_export = Object.assign({}, cached, {
                        exported_at: new Date().toISOString(),
                        status: 'deduped_by_hash',
                        duplicate_of: cached.asset_path,
                    });
                    continue;
                }
                const mimeType = fetched.mimeType || getResourceMimeType(part, fetched.blob);
                const extension = getResourceExtension(part, mimeType);
                const originalName = getResourceOriginalName(Object.assign({}, part, { filename: fetched.fileName || part.filename }), `asset-${index + 1}`);
                const fileId = sanitizeNamePart(getResourceFileId(part) || originalName);
                const cleanBasePath = basePath ? `${basePath.replace(/\/$/, '')}/` : '';
                const assetPath = `${cleanBasePath}assets/${convId}/${hash.slice(0, 12)}-${fileId}.${extension}.data-url.txt`;
                const dataUrl = await blobToDataUrl(fetched.blob);
                addExportFile(exportEntries, assetPath, dataUrl);
                part.metadata.local_export.asset_path = assetPath;
                part.metadata.local_export.asset_url = assetPath;
                part.metadata.local_export.status = 'embedded_data_url';
                part.metadata.local_export.source_url = fetched.sourceUrl;
                part.metadata.local_export.hash = hash;
                part.metadata.local_export.hash_algorithm = 'sha256';
                part.metadata.local_export.mime_type = mimeType;
                part.metadata.local_export.original_name = originalName;
                part.metadata.local_export.bytes = fetched.blob.size;
                assetHashIndex.set(hash, Object.assign({}, part.metadata.local_export));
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

    async function hydrateConversationImageAssets(convData, exportEntries, basePath, workspaceId, options = {}) {
        return hydrateConversationResourceAssets(convData, exportEntries, basePath, workspaceId, options);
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

    async function uploadConversationResourcesToCloud(convData, cfg, jsonObjectKey, workspaceId, options = {}) {
        const resourceParts = getConversationResourceParts(convData);
        const assetHashIndex = options.assetHashIndex || new Map();
        const uploaded = [];
        const debug = options.debug || createCurrentPageExportDebug(false);
        debug.log('cloud resource parts discovered', { count: resourceParts.length, jsonObjectKey });

        for (let index = 0; index < resourceParts.length; index++) {
            const part = resourceParts[index];
            if (options.onProgress) options.onProgress(index + 1, resourceParts.length);
            part.__conversation_id = convData.conversation_id || '';
            part.metadata = part.metadata || {};
            part.metadata.local_export = {
                exported_at: new Date().toISOString(),
                status: 'pointer_only',
            };
            try {
                debug.log('cloud resource download start', {
                    index: index + 1,
                    total: resourceParts.length,
                    fileId: getResourceFileId(part),
                    contentType: part.content_type || '',
                });
                const fetched = await fetchResourceBlob(part, workspaceId);
                if (!fetched) continue;
                const mimeType = fetched.mimeType || getResourceMimeType(part, fetched.blob);
                const isImage = String(mimeType).startsWith('image/') || part.content_type === 'image_asset_pointer';
                if (!isImage) {
                    part.metadata.local_export.status = 'skipped_non_image';
                    part.metadata.local_export.mime_type = mimeType;
                    continue;
                }
                const hash = await sha256BlobHex(fetched.blob);
                const cached = assetHashIndex.get(hash);
                if (cached) {
                    part.metadata.local_export = Object.assign({}, cached, {
                        exported_at: new Date().toISOString(),
                        status: 'deduped_by_hash',
                        duplicate_of: cached.cloud_image_object_key,
                    });
                    uploaded.push(Object.assign({ source: 'conversation-api' }, part.metadata.local_export));
                    continue;
                }
                const originalName = fetched.fileName || getResourceOriginalName(part, `image-${index + 1}`);
                const objectKey = buildCloudResourceObjectKey(jsonObjectKey, 'image', hash, originalName, mimeType);
                const result = await cloudUpload(cfg, objectKey, fetched.blob, mimeType || 'application/octet-stream');
                if (!result.ok) throw new Error(result.message || `云端上传失败 (${result.status})`);
                const cloudUrl = buildCloudPublicUrl(cfg, objectKey);
                part.metadata.local_export = {
                    exported_at: new Date().toISOString(),
                    status: 'cloud_uploaded',
                    source_url: fetched.sourceUrl,
                    hash,
                    hash_algorithm: 'sha256',
                    mime_type: mimeType,
                    original_name: originalName,
                    bytes: fetched.blob.size,
                    cloud_image_object_key: objectKey,
                    cloud_image_url: cloudUrl,
                    asset_url: cloudUrl,
                };
                assetHashIndex.set(hash, Object.assign({}, part.metadata.local_export));
                uploaded.push(Object.assign({ source: 'conversation-api' }, part.metadata.local_export));
                debug.log('cloud resource uploaded', { index: index + 1, objectKey, cloudUrl, bytes: fetched.blob.size, mimeType });
            } catch (err) {
                part.metadata.local_export.status = 'cloud_upload_failed';
                part.metadata.local_export.error = err.message || String(err);
                uploaded.push(Object.assign({ source: 'conversation-api' }, part.metadata.local_export));
                debug.error('cloud resource failed', { index: index + 1, error: err.message || String(err), fileId: getResourceFileId(part) });
            } finally {
                delete part.__conversation_id;
            }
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

    function getCurrentConversationIdFromUrl() {
        const match = location.pathname.match(/\/c\/([a-z0-9-]+)/i);
        return match?.[1] || '';
    }

    function sanitizeHtmlString(html) {
        const template = document.createElement('template');
        template.innerHTML = String(html || '');
        template.content.querySelectorAll('script,style,iframe,object,embed,link,meta').forEach(node => node.remove());
        template.content.querySelectorAll('*').forEach(node => {
            Array.from(node.attributes).forEach(attr => {
                const name = attr.name.toLowerCase();
                const value = attr.value || '';
                if (name.startsWith('on')) node.removeAttribute(attr.name);
                if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(value)) node.removeAttribute(attr.name);
            });
        });
        return template.innerHTML;
    }

    function getCurrentPageMessageNodes() {
        const nodes = Array.from(document.querySelectorAll('[data-message-author-role]'));
        if (nodes.length) return nodes;
        return Array.from(document.querySelectorAll('main article')).filter(node => node.innerText?.trim());
    }

    function extractCurrentPageMessages() {
        return getCurrentPageMessageNodes().map((node, index) => ({
            index,
            role: node.getAttribute('data-message-author-role') || node.getAttribute('data-testid') || 'unknown',
            text: (node.innerText || '').trim(),
            html: sanitizeHtmlString(node.innerHTML || ''),
        })).filter(item => item.text || item.html);
    }

    function extractCssUrls(value) {
        const urls = [];
        const text = String(value || '');
        const re = /url\((['"]?)(.*?)\1\)/g;
        let match;
        while ((match = re.exec(text))) {
            if (match[2]) urls.push(match[2]);
        }
        return urls;
    }

    function isLikelyImageUrl(url) {
        const value = String(url || '').split('?')[0].toLowerCase();
        return value.startsWith('data:image/') ||
            value.startsWith('blob:') ||
            /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i.test(value) ||
            /\/(image|img|content|download)\b/i.test(String(url || ''));
    }

    function isLikelyFileUrl(url) {
        const value = String(url || '').split('?')[0].toLowerCase();
        return /\.(pdf|docx?|xlsx?|pptx?|csv|txt|zip|rar|7z|json)$/i.test(value) ||
            /\/(download|content|files?)\b/i.test(String(url || ''));
    }

    function collectCurrentPageDomAssets(options = {}) {
        const assets = [];
        const seen = new Set();
        const pushAsset = (asset) => {
            const key = asset.canvas ? `canvas:${assets.length}` : `${asset.kind}:${asset.url}`;
            if (!asset.canvas && seen.has(key)) return;
            if (!asset.canvas) seen.add(key);
            if (assets.length < CURRENT_PAGE_DOM_ASSET_LIMIT) assets.push(asset);
        };
        const scopes = getCurrentPageMessageNodes();
        if (!scopes.length) scopes.push(document.querySelector('main') || document.body);
        scopes.forEach(scope => {
            scope.querySelectorAll('img[src]').forEach((node, index) => {
                pushAsset({ kind: 'image', sourceType: 'img', url: node.currentSrc || node.src, name: node.alt || `image-${index + 1}` });
            });
            scope.querySelectorAll('canvas').forEach((canvas, index) => {
                pushAsset({ kind: 'image', sourceType: 'canvas', canvas, name: `canvas-${index + 1}.png` });
            });
            scope.querySelectorAll('a[href]').forEach((node, index) => {
                const href = node.href || node.getAttribute('href') || '';
                if (!href || href.startsWith('javascript:') || href.startsWith('#')) return;
                const kind = isLikelyImageUrl(href) ? 'image' : (isLikelyFileUrl(href) ? 'file' : '');
                if (!kind) return;
                pushAsset({ kind, sourceType: 'a[href]', url: href, name: node.download || node.textContent?.trim() || `file-${index + 1}` });
            });
            if (options.includeBackgroundImages === true) {
                Array.from(scope.querySelectorAll('[style*="background"], [class]')).slice(0, 80).forEach((node, index) => {
                    extractCssUrls(getComputedStyle(node).backgroundImage).forEach((url, bgIndex) => {
                        pushAsset({ kind: 'image', sourceType: 'background-image', url, name: `background-${index + 1}-${bgIndex + 1}` });
                    });
                });
            }
        });
        return assets;
    }

    function getZipAssetPath(kind, hash, name, mimeType) {
        const folder = kind === 'image' ? 'assets/images' : 'assets/files';
        const extension = getResourceExtension({ filename: name }, mimeType);
        const cleanName = sanitizeNamePart(name || `${kind}.${extension}`) || `${kind}.${extension}`;
        const withoutExt = cleanName.replace(/\.[a-z0-9]{1,10}$/i, '');
        return `${folder}/${hash.slice(0, 12)}-${withoutExt}.${extension}`;
    }

    async function fetchUrlAsBlob(url) {
        if (String(url || '').startsWith('data:')) return { blob: dataUrlToBlob(url), sourceUrl: url };
        if (String(url || '').startsWith('blob:')) {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`blob URL 读取失败 (${response.status})`);
            return { blob: await response.blob(), sourceUrl: url };
        }
        const result = await gmGetBlob(normalizeChatGptUrl(url), accessToken ? { Authorization: `Bearer ${accessToken}` } : {});
        if (!result.ok) throw new Error(result.message || `下载失败 (${result.status})`);
        const unwrapped = await unwrapChatGptDownloadBlob(result, accessToken ? { Authorization: `Bearer ${accessToken}` } : {});
        return { blob: unwrapped.blob, sourceUrl: unwrapped.url, fileName: unwrapped.fileName || getFilenameFromUrl(url), mimeType: unwrapped.mimeType || unwrapped.blob?.type || '' };
    }

    function canvasToPngBlob(canvas) {
        return new Promise((resolve, reject) => {
            try {
                canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('canvas 导出为空')), 'image/png');
            } catch (err) {
                reject(err);
            }
        });
    }

    async function addBlobToZip(zip, assetIndex, kind, blob, name, sourceUrl, mimeType = '') {
        if (!blob?.size) return null;
        if (blob.size > CURRENT_PAGE_MAX_ASSET_BYTES) {
            return { status: 'skipped_too_large', kind, source_url: sourceUrl || '', bytes: blob.size, mime_type: mimeType || blob.type || '' };
        }
        const hash = await sha256BlobHex(blob);
        const cached = assetIndex.get(hash);
        if (cached) return Object.assign({}, cached, { status: 'deduped_by_hash' });
        const finalMimeType = mimeType || blob.type || 'application/octet-stream';
        const path = getZipAssetPath(kind, hash, name, finalMimeType);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        zip.file(path, bytes, { binary: true, compression: 'STORE' });
        if (Array.isArray(zip.__rawEntries)) zip.__rawEntries.push({ path, bytes });
        const record = { status: 'downloaded', kind, path, source_url: sourceUrl || '', hash, hash_algorithm: 'sha256', bytes: blob.size, mime_type: finalMimeType, original_name: name || '' };
        assetIndex.set(hash, record);
        return record;
    }

    function makeCrc32Table() {
        const table = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            table[i] = c >>> 0;
        }
        return table;
    }

    const CRC32_TABLE = makeCrc32Table();

    function crc32(bytes) {
        let crc = 0xffffffff;
        for (let i = 0; i < bytes.length; i++) crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
        return (crc ^ 0xffffffff) >>> 0;
    }

    function getDosDateTime(date = new Date()) {
        const year = Math.max(1980, date.getFullYear());
        const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
        const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
        return { dosTime, dosDate };
    }

    function writeU16(view, offset, value) {
        view.setUint16(offset, value, true);
    }

    function writeU32(view, offset, value) {
        view.setUint32(offset, value >>> 0, true);
    }

    function normalizeRawZipEntries(entries) {
        const encoder = new TextEncoder();
        const unique = new Map();
        entries.forEach(entry => {
            if (!entry?.path || !entry.bytes) return;
            const cleanPath = String(entry.path).replace(/^\/+/, '');
            if (!cleanPath || cleanPath.endsWith('/')) return;
            const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
            unique.set(cleanPath, { path: cleanPath, nameBytes: encoder.encode(cleanPath), bytes });
        });
        return Array.from(unique.values());
    }

    function buildStoreZipBlob(entries) {
        const normalized = normalizeRawZipEntries(entries);
        const { dosTime, dosDate } = getDosDateTime();
        const localParts = [];
        const centralParts = [];
        let offset = 0;
        normalized.forEach(entry => {
            const crc = crc32(entry.bytes);
            const local = new Uint8Array(30 + entry.nameBytes.length);
            const lv = new DataView(local.buffer);
            writeU32(lv, 0, 0x04034b50);
            writeU16(lv, 4, 20);
            writeU16(lv, 6, 0x0800);
            writeU16(lv, 8, 0);
            writeU16(lv, 10, dosTime);
            writeU16(lv, 12, dosDate);
            writeU32(lv, 14, crc);
            writeU32(lv, 18, entry.bytes.length);
            writeU32(lv, 22, entry.bytes.length);
            writeU16(lv, 26, entry.nameBytes.length);
            writeU16(lv, 28, 0);
            local.set(entry.nameBytes, 30);
            localParts.push(local, entry.bytes);

            const central = new Uint8Array(46 + entry.nameBytes.length);
            const cv = new DataView(central.buffer);
            writeU32(cv, 0, 0x02014b50);
            writeU16(cv, 4, 20);
            writeU16(cv, 6, 20);
            writeU16(cv, 8, 0x0800);
            writeU16(cv, 10, 0);
            writeU16(cv, 12, dosTime);
            writeU16(cv, 14, dosDate);
            writeU32(cv, 16, crc);
            writeU32(cv, 20, entry.bytes.length);
            writeU32(cv, 24, entry.bytes.length);
            writeU16(cv, 28, entry.nameBytes.length);
            writeU16(cv, 30, 0);
            writeU16(cv, 32, 0);
            writeU16(cv, 34, 0);
            writeU16(cv, 36, 0);
            writeU32(cv, 38, 0);
            writeU32(cv, 42, offset);
            central.set(entry.nameBytes, 46);
            centralParts.push(central);

            offset += local.length + entry.bytes.length;
        });
        const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        writeU32(ev, 0, 0x06054b50);
        writeU16(ev, 4, 0);
        writeU16(ev, 6, 0);
        writeU16(ev, 8, normalized.length);
        writeU16(ev, 10, normalized.length);
        writeU32(ev, 12, centralSize);
        writeU32(ev, 16, offset);
        writeU16(ev, 20, 0);
        return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
    }

    function addRawTextZipEntry(zip, path, content) {
        const bytes = new TextEncoder().encode(String(content || ''));
        zip.file(path, bytes, { binary: true, compression: 'STORE' });
        if (Array.isArray(zip.__rawEntries)) zip.__rawEntries.push({ path, bytes });
    }

    async function addConversationResourcesToZip(zip, convData, workspaceId, assetIndex, onProgress = null, debug = createCurrentPageExportDebug(false)) {
        const resources = [];
        const parts = getConversationResourceParts(convData);
        debug.log('conversation resource parts discovered', { count: parts.length });
        for (let index = 0; index < parts.length; index++) {
            if (onProgress) onProgress(index + 1, parts.length);
            const part = parts[index];
            part.__conversation_id = convData.conversation_id || '';
            part.metadata = part.metadata || {};
            try {
                debug.log('conversation resource download start', {
                    index: index + 1,
                    total: parts.length,
                    contentType: part.content_type || '',
                    fileId: getResourceFileId(part),
                    assetPointer: part.asset_pointer || '',
                });
                const fetched = await fetchResourceBlob(part, workspaceId);
                if (!fetched) {
                    part.metadata.local_export = { status: 'pointer_only' };
                    debug.warn('conversation resource pointer only', { index: index + 1, fileId: getResourceFileId(part) });
                    continue;
                }
                const mimeType = fetched.mimeType || getResourceMimeType(part, fetched.blob);
                const kind = String(mimeType).startsWith('image/') || part.content_type === 'image_asset_pointer' ? 'image' : 'file';
                const name = fetched.fileName || getResourceOriginalName(part, `asset-${index + 1}`);
                const record = await addBlobToZip(zip, assetIndex, kind, fetched.blob, name, fetched.sourceUrl, mimeType);
                part.metadata.local_export = Object.assign({ exported_at: new Date().toISOString() }, record || { status: 'fetch_failed' });
                resources.push(Object.assign({ source: 'conversation-api' }, part.metadata.local_export));
                debug.log('conversation resource added', {
                    index: index + 1,
                    status: part.metadata.local_export.status,
                    kind,
                    path: part.metadata.local_export.path || '',
                    bytes: fetched.blob.size,
                    mimeType,
                    sourceUrl: fetched.sourceUrl,
                });
            } catch (err) {
                part.metadata.local_export = { exported_at: new Date().toISOString(), status: 'fetch_failed', error: err.message || String(err) };
                resources.push(Object.assign({ source: 'conversation-api' }, part.metadata.local_export));
                debug.error('conversation resource failed', { index: index + 1, error: err.message || String(err), fileId: getResourceFileId(part) });
            } finally {
                delete part.__conversation_id;
            }
        }
        return resources;
    }

    async function addDomAssetsToZip(zip, assetIndex, options = {}) {
        const records = [];
        const assets = collectCurrentPageDomAssets(options);
        const debug = options.debug || createCurrentPageExportDebug(false);
        debug.log('dom assets discovered', {
            count: assets.length,
            limit: CURRENT_PAGE_DOM_ASSET_LIMIT,
            includeBackgroundImages: options.includeBackgroundImages === true,
            assets: assets.map(item => ({ kind: item.kind, sourceType: item.sourceType, url: item.url || 'canvas', name: item.name || '' })),
        });
        for (let index = 0; index < assets.length; index++) {
            const asset = assets[index];
            if (options.onProgress) options.onProgress(index + 1, assets.length);
            try {
                debug.log('dom asset download start', { index: index + 1, total: assets.length, sourceType: asset.sourceType, kind: asset.kind, url: asset.url || 'canvas' });
                const fetched = asset.canvas
                    ? { blob: await canvasToPngBlob(asset.canvas), sourceUrl: 'canvas', fileName: asset.name, mimeType: 'image/png' }
                    : await fetchUrlAsBlob(asset.url);
                const kind = asset.kind || (String(fetched.mimeType || fetched.blob.type).startsWith('image/') ? 'image' : 'file');
                const record = await addBlobToZip(zip, assetIndex, kind, fetched.blob, fetched.fileName || asset.name, fetched.sourceUrl, fetched.mimeType);
                if (record) records.push(Object.assign({ source: asset.sourceType }, record));
                debug.log('dom asset added', { index: index + 1, status: record?.status || 'empty', kind, path: record?.path || '', bytes: fetched.blob?.size || 0, mimeType: fetched.mimeType || fetched.blob?.type || '' });
            } catch (err) {
                records.push({ source: asset.sourceType, status: 'fetch_failed', url: asset.url || 'canvas', error: err.message || String(err) });
                debug.warn('dom asset failed', { index: index + 1, sourceType: asset.sourceType, url: asset.url || 'canvas', error: err.message || String(err) });
            }
        }
        return records;
    }

    function buildCurrentPageIndexHtml(convData, pageMessages, resources) {
        const messageHtml = pageMessages.map(msg => `<section class="message ${escapeHtml(msg.role)}">
<h2>${escapeHtml(msg.role)}</h2>
<div class="text">${escapeHtml(msg.text)}</div>
<details><summary>Sanitized HTML</summary><div class="html">${msg.html}</div></details>
</section>`).join('\n');
        const resourceHtml = resources.map(item => `<li><code>${escapeHtml(item.status || '')}</code> ${escapeHtml(item.path || item.url || '')}</li>`).join('\n');
        return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(convData.title || 'conversation')}</title>
<style>
body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;line-height:1.65;max-width:980px;margin:32px auto;padding:0 18px;color:#111827;background:#f9fafb}
.message{background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:16px;margin:14px 0}
h1{font-size:26px}h2{font-size:14px;color:#3f3f3f;text-transform:uppercase}.text{white-space:pre-wrap}summary{cursor:pointer;color:#6b7280}
code{background:#f5f5f5;padding:2px 4px;border-radius:4px}
</style>
</head>
<body>
<h1>${escapeHtml(convData.title || 'Conversation')}</h1>
<p><code>${escapeHtml(convData.conversation_id || '')}</code></p>
${messageHtml}
<h2>Assets</h2>
<ul>${resourceHtml}</ul>
</body>
</html>`;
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

    function createCurrentPageExportDebug(enabled) {
        const startedAt = performance.now();
        const emit = (level, message, payload) => {
            if (!enabled) return;
            const elapsedMs = Math.round(performance.now() - startedAt);
            const args = [`${CURRENT_PAGE_EXPORT_DEBUG_PREFIX} +${elapsedMs}ms ${message}`];
            if (payload !== undefined) args.push(payload);
            (console[level] || console.log).apply(console, args);
        };
        return {
            log: (message, payload) => emit('log', message, payload),
            warn: (message, payload) => emit('warn', message, payload),
            error: (message, payload) => emit('error', message, payload),
            timeMs: () => Math.round(performance.now() - startedAt),
        };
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
    function getExportBaseName(mode, accountEmail, workspaceId) {
        return mode === 'team'
            ? `chatgpt_team_backup_${accountEmail}_${workspaceId || 'workspace'}`
            : `chatgpt_personal_backup_${accountEmail}`;
    }

    async function addConversationExportEntries(convData, exportEntries, basePath, workspaceId, assetOptions = {}) {
        const jsonName = generateUniqueFilename(convData);
        const mdName = generateMarkdownFilename(convData);
        const cleanBasePath = basePath ? `${basePath.replace(/\/$/, '')}/` : '';
        if (assetOptions.resourceMode === 'cloud' && assetOptions.cloudCfg && assetOptions.cloudObjectKey) {
            const uploaded = await uploadConversationResourcesToCloud(convData, assetOptions.cloudCfg, assetOptions.cloudObjectKey, workspaceId, assetOptions);
            if (Array.isArray(assetOptions.uploadedResources)) assetOptions.uploadedResources.push(...uploaded);
        } else if (assetOptions.resourceMode === 'embedded') {
            await hydrateConversationResourceAssets(convData, exportEntries, basePath, workspaceId, assetOptions);
        }
        addExportFile(exportEntries, `${cleanBasePath}${jsonName}`, JSON.stringify(convData, null, 2));
        addExportFile(exportEntries, `${cleanBasePath}${mdName}`, convertConversationToMarkdown(convData));
    }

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
            const assetHashIndex = new Map();
            const uploadedResources = [];
            const backupVersion = Number(batchNo || getNextBackupVersion(targetKey));
            const accountEmail = sanitizeNamePart(options.accountEmail || getCurrentAccountEmail() || 'unknown-account');
            const baseName = getExportBaseName(mode, accountEmail, workspaceId);
            const objectKey = buildCloudObjectKey(cloudCfg, baseName, 'json', backupVersion);
            const cloudAssetOptions = hasCompleteCloudConfig(cloudCfg)
                ? { resourceMode: 'cloud', cloudCfg, cloudObjectKey: objectKey, assetHashIndex, uploadedResources }
                : { resourceMode: 'none', assetHashIndex, uploadedResources };

            btn.textContent = '📂 获取项目外对话…';
            const orphanIds = await collectIds(btn, workspaceId, null, cloudCfg);
            for (let i = 0; i < orphanIds.length; i++) {
                btn.textContent = `📥 根目录 (${i + 1}/${orphanIds.length})`;
                const convData = await getConversation(orphanIds[i], workspaceId);
                await addConversationExportEntries(convData, exportEntries, '', workspaceId, cloudAssetOptions);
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
                    await addConversationExportEntries(convData, exportEntries, projectName, workspaceId, cloudAssetOptions);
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
                    const imageAssets = uploadedResources.filter(item => item.status === 'cloud_uploaded');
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
                        imageAssetFoundCount: uploadedResources.length || imageStats.found,
                        imageAssetEmbeddedCount: imageStats.embedded,
                    });
                    markBackupVersionUsed(targetKey, backupVersion);
                    markCloudBackupDone(targetKey, source);
                    if (!silent) showExporterNotice(`导出完成！JSON 导出包已同步上传到${cloudCfg.provider === 'oss' ? '阿里云 OSS' : '腾讯云 COS'}。`, 'success');
                } else {
                    if (!silent) showExporterNotice(`${downloadLocal ? '本地 JSON 导出包已下载，但' : ''}云存储上传失败：${result.message}`, 'warning');
                }
            } else {
                if (!silent) showExporterNotice(downloadLocal ? '导出完成！JSON 导出包已下载。' : '云存储配置不完整，自动备份已跳过。', downloadLocal ? 'success' : 'warning');
            }

            btn.textContent = '✅ 完成';
        } catch (e) {
            console.error('[ChatGPT Exporter] 导出错误:', e);
            if (!silent) showExporterNotice(`导出失败: ${e.message}。详情请查看控制台（F12 → Console）。`, 'error');
            btn.textContent = '⚠️ Error';
        } finally {
            setTimeout(() => { btn.disabled = false; btn.textContent = 'Export Conversations'; }, 3000);
        }
    }

    async function startCurrentConversationExport(workspaceId = null, options = {}) {
        const btn = getExportButton();
        const conversationId = options.conversationId || getCurrentConversationIdFromUrl();
        if (!conversationId) {
            showExporterNotice('当前页面未识别到对话 ID。请打开一个具体对话页面后再试。', 'warning');
            return;
        }
        if (!window.JSZip) {
            showExporterNotice('JSZip 未加载，无法生成本页 ZIP。请刷新页面后重试。', 'error');
            return;
        }
        btn.disabled = true;
        if (!await ensureAccessToken()) {
            btn.disabled = false;
            btn.textContent = 'Export Conversations';
            return;
        }
        try {
            const debug = createCurrentPageExportDebug(options.debug !== false);
            const assetHashIndex = new Map();
            const zip = new JSZip();
            zip.__rawEntries = [];
            debug.log('export start', {
                conversationId,
                workspaceId: workspaceId || '',
                pageUrl: location.href,
                includeBackgroundImages: options.includeBackgroundImages === true,
                domAssetLimit: CURRENT_PAGE_DOM_ASSET_LIMIT,
                maxAssetBytes: CURRENT_PAGE_MAX_ASSET_BYTES,
            });
            btn.textContent = '📥 获取当前对话…';
            const convData = await getConversation(conversationId, workspaceId);
            const pageMessages = extractCurrentPageMessages();
            const resources = [];
            debug.log('conversation fetched', {
                title: convData.title || '',
                conversationId: convData.conversation_id || '',
                pageMessageCount: pageMessages.length,
                mappingNodeCount: Object.keys(convData.mapping || {}).length,
            });

            btn.textContent = '🖼️ 下载会话图片/附件…';
            resources.push(...await addConversationResourcesToZip(zip, convData, workspaceId, assetHashIndex, (done, total) => {
                btn.textContent = `🖼️ 下载会话资源 ${done}/${total}`;
            }, debug));
            btn.textContent = '🧩 扫描消息 DOM 资源…';
            resources.push(...await addDomAssetsToZip(zip, assetHashIndex, {
                includeBackgroundImages: options.includeBackgroundImages === true,
                onProgress: (done, total) => { btn.textContent = `🧩 下载页面资源 ${done}/${total}`; },
                debug,
            }));

            convData.__current_page_export = {
                exported_at: new Date().toISOString(),
                source: options.source || 'manual_current_zip',
                page_url: location.href,
                messages: pageMessages,
                resources,
            };
            addRawTextZipEntry(zip, 'conversation.json', JSON.stringify(convData, null, 2));
            addRawTextZipEntry(zip, 'conversation.md', convertConversationToMarkdown(convData));
            addRawTextZipEntry(zip, 'index.html', buildCurrentPageIndexHtml(convData, pageMessages, resources));
            debug.log('zip entries prepared', zip.__rawEntries.map(entry => entry.path).sort());

            btn.textContent = '📦 生成 ZIP…';
            debug.log('zip generation start', { entryCount: zip.__rawEntries.length, method: 'store-zip-writer' });
            const blob = buildStoreZipBlob(zip.__rawEntries);
            const accountEmail = sanitizeNamePart(options.accountEmail || getCurrentAccountEmail() || 'unknown-account');
            const baseName = getExportBaseName(workspaceId ? 'team' : 'personal', accountEmail, workspaceId);
            const filename = buildCloudObjectKey(loadCloudConfig(), baseName, 'zip', Date.now()).split('/').pop();
            downloadFile(blob, filename);
            debug.log('export completed', {
                filename,
                zipBytes: blob.size,
                resourceCount: resources.length,
                downloadedCount: resources.filter(item => item.status === 'downloaded').length,
                dedupedCount: resources.filter(item => item.status === 'deduped_by_hash').length,
                failedCount: resources.filter(item => item.status === 'fetch_failed').length,
                skippedCount: resources.filter(item => String(item.status || '').startsWith('skipped')).length,
                elapsedMs: debug.timeMs(),
            });
            btn.textContent = '✅ 当前对话完成';
            showExporterNotice('当前对话 ZIP 导出完成，文本、HTML、图片和附件已打包到本地文件。', 'success');
        } catch (e) {
            console.error('[ChatGPT Exporter] 当前对话导出错误:', e);
            showExporterNotice(`当前对话导出失败: ${e.message}。详情请查看控制台（F12 → Console）。`, 'error');
            btn.textContent = '⚠️ Error';
        } finally {
            setTimeout(() => { btn.disabled = false; btn.textContent = 'Export Conversations'; }, 3000);
        }
    }

    async function startCurrentConversationCloudJsonTest(workspaceId = null, options = {}) {
        const btn = getExportButton();
        const conversationId = options.conversationId || getCurrentConversationIdFromUrl();
        if (!conversationId) {
            showExporterNotice('当前页面未识别到对话 ID。请打开一个具体对话页面后再试。', 'warning');
            return;
        }
        const cloudCfg = loadCloudConfig();
        if (!hasCompleteCloudConfig(cloudCfg)) {
            showExporterNotice('云存储配置不完整。请先配置并启用 OSS/COS 的 AK、SK、Bucket。', 'warning');
            return;
        }
        btn.disabled = true;
        if (!await ensureAccessToken()) {
            btn.disabled = false;
            btn.textContent = 'Export Conversations';
            return;
        }
        try {
            const debug = createCurrentPageExportDebug(options.debug !== false);
            const exportEntries = [];
            const assetHashIndex = new Map();
            btn.textContent = '📥 获取当前对话…';
            const convData = await getConversation(conversationId, workspaceId);
            const accountEmail = sanitizeNamePart(options.accountEmail || getCurrentAccountEmail() || 'unknown-account');
            const baseName = getExportBaseName(workspaceId ? 'team' : 'personal', accountEmail, workspaceId);
            const objectKey = buildCloudObjectKey(cloudCfg, baseName, 'json', Date.now());
            debug.log('current cloud json export start', {
                conversationId,
                provider: cloudCfg.provider,
                bucket: cloudCfg.bucket,
                objectKey,
                pageUrl: location.href,
            });

            btn.textContent = '☁️ 上传图片到云端…';
            const uploadedResources = await uploadConversationResourcesToCloud(convData, cloudCfg, objectKey, workspaceId, {
                assetHashIndex,
                debug,
                onProgress: (done, total) => { btn.textContent = `☁️ 上传图片到云端 ${done}/${total}`; },
            });

            convData.__current_page_cloud_json_export = {
                exported_at: new Date().toISOString(),
                source: options.source || 'manual_current_cloud_json',
                page_url: location.href,
                json_object_key: objectKey,
                resources: uploadedResources,
            };
            addExportFile(exportEntries, `${baseName}.json`, JSON.stringify(convData, null, 2));
            addExportFile(exportEntries, `${baseName}.md`, convertConversationToMarkdown(convData));

            btn.textContent = '📄 生成本地 JSON…';
            const filename = objectKey.split('/').pop();
            const blob = downloadJsonExport(exportEntries, filename);
            debug.log('current cloud json export completed', {
                filename,
                localJsonBytes: blob.size,
                uploadedCount: uploadedResources.filter(item => item.status === 'cloud_uploaded').length,
                dedupedCount: uploadedResources.filter(item => item.status === 'deduped_by_hash').length,
                failedCount: uploadedResources.filter(item => item.status === 'cloud_upload_failed').length,
            });
            btn.textContent = '✅ 当前对话完成';
            showExporterNotice('当前对话云端图片版 JSON 导出完成：图片已上传云端，本地 JSON 已写回云端图片地址。', 'success');
        } catch (e) {
            console.error('[ChatGPT Exporter] 当前页云图 JSON 测试错误:', e);
            showExporterNotice(`当前对话云端图片版 JSON 导出失败: ${e.message}。详情请查看控制台（F12 → Console）。`, 'error');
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
        showExporterConfirm(`Chrome 扩展请求导出 ${modeLabel} 对话（来源: ${source}）。是否开始？`, {
            title: '开始导出',
            okText: '开始',
        }).then(confirmed => { if (confirmed) proceed(); });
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
        input: 'width:100%;padding:8px 10px;border:1px solid #d9d9d9;border-radius:7px;font-size:14px;box-sizing:border-box;background:#fff;color:#0d0d0d;',
        btn: (bg = '#0d0d0d') => `padding:9px 18px;border:1px solid ${bg};border-radius:8px;background:${bg};color:#fff;cursor:pointer;font-size:14px;font-weight:600;`,
        ghostBtn: 'padding:10px 16px;border:1px solid #d9d9d9;border-radius:8px;background:#fff;color:#0d0d0d;cursor:pointer;',
        choiceBtn: 'padding:16px;text-align:left;border:1px solid #d9d9d9;border-radius:8px;background:#fff;cursor:pointer;width:100%;color:#0d0d0d;',
    };

    function renderTabButton(id, label, active) {
        return `<button id="${id}" style="flex:1;padding:10px 12px;border:1px solid ${active ? '#0d0d0d' : '#d9d9d9'};border-radius:8px;background:${active ? '#0d0d0d' : '#fff'};color:${active ? '#fff' : '#0d0d0d'};font-size:14px;font-weight:700;cursor:pointer;">${label}</button>`;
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
                    <span style="white-space:nowrap;background:#f5f5f5;color:#0d0d0d;border:1px solid #d9d9d9;border-radius:99px;padding:3px 8px;font-size:12px;font-weight:700;">${provider}</span>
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
            <div style="background:#f7f7f7;border:1px solid #d9d9d9;border-radius:8px;padding:10px 12px;font-size:12px;color:#3f3f3f;margin-bottom:12px;">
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
<div id="cc-provider-hint" style="background:#f7f7f7;border:1px solid #d9d9d9;border-radius:8px;padding:10px 12px;font-size:12px;color:#3f3f3f;margin-bottom:4px;"></div>
<div style="display:flex;justify-content:space-between;align-items:center;margin-top:24px;gap:10px;">
  <button id="cc-test" style="${S.btn()}">🔌 测试连接</button>
  <div style="display:flex;gap:10px;">
    <button id="cc-cancel" style="${S.btn('#6b7280')}">取消</button>
    <button id="cc-save" style="${S.btn()}">保存配置</button>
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
            setMsg('✅ 配置已保存！', '#0d0d0d');
            setTimeout(() => document.body.removeChild(overlay), 1200);
        };

        dialog.querySelector('#cc-test').onclick = async () => {
            const testCfg = Object.assign(readFormConfig(), { enabled: true });
            if (!testCfg.accessKeyId || !testCfg.accessKeySecret || !testCfg.bucket) {
                setMsg('⚠️ 请先填写 AK、SK 和 Bucket 名称。', '#525252');
                return;
            }
            setMsg('🔌 测试上传中…', '#0d0d0d');
            const testContent = `ChatGPT Exporter 连接测试\n时间: ${new Date().toISOString()}\n提供商: ${testCfg.provider}`;
            const objectKey = buildCloudObjectKey(testCfg, 'connection-test', 'txt', 1);
            try {
                const result = await cloudUpload(testCfg, objectKey, testContent, 'text/plain');
                if (result.ok) {
                    setMsg('✅ 连接成功！文件已上传到云存储。', '#0d0d0d');
                } else {
                    setMsg(`❌ 上传失败 (${result.status})：${result.message}`, '#404040');
                }
            } catch (e) {
                setMsg(`❌ 异常：${e.message}`, '#404040');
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
            border: '1px solid #d9d9d9', boxShadow: '0 12px 36px rgba(0,0,0,.18)', width: '560px',
            color: '#0d0d0d', boxSizing: 'border-box', maxHeight: '90vh', overflowY: 'auto',
        });

        const closeDialog = () => document.body.removeChild(overlay);

        const renderStep = (step) => {
            const cloudCfg = loadCloudConfig();
            const cloudBadge = cloudCfg.enabled
                ? `<span style="background:#0d0d0d;color:#fff;font-size:11px;padding:2px 7px;border-radius:99px;margin-left:8px;font-weight:600;">云同步已启用</span>`
                : `<span style="background:#f5f5f5;color:#6b6b6b;font-size:11px;padding:2px 7px;border-radius:99px;margin-left:8px;">仅本地</span>`;

            const tabs = `<div style="display:flex;gap:8px;margin-bottom:18px;">
                ${renderTabButton('export-tab', '导出', step !== 'history')}
                ${renderTabButton('cloud-history-tab', '云端备份历史', step === 'history')}
            </div>`;

            let html = tabs;
            if (step === 'team') {
                const detectedIds = detectAllWorkspaceIds();
                html += `<h2 style="margin-top:0;margin-bottom:20px;font-size:18px;">导出团队空间${cloudBadge}</h2>`;
                if (detectedIds.length > 1) {
                    html += `<div style="background:#f7f7f7;border:1px solid #d9d9d9;border-radius:8px;padding:12px;margin-bottom:20px;">
                        <p style="margin:0 0 12px;font-weight:bold;color:#0d0d0d;">🔎 检测到多个 Workspace，请选择:</p><div id="workspace-id-list">`;
                    detectedIds.forEach((id, i) => {
                        html += `<label style="display:block;margin-bottom:8px;padding:8px;border-radius:6px;cursor:pointer;border:1px solid #ddd;background:#fff;">
                            <input type="radio" name="workspace_id" value="${id}" ${i === 0 ? 'checked' : ''}>
                            <code style="margin-left:8px;font-family:monospace;color:#555;">${id}</code></label>`;
                    });
                    html += `</div></div>`;
                } else if (detectedIds.length === 1) {
                    html += `<div style="background:#f7f7f7;border:1px solid #d9d9d9;border-radius:8px;padding:12px;margin-bottom:20px;">
                        <p style="margin:0 0 8px;font-weight:bold;color:#0d0d0d;">✅ 已自动检测到 Workspace ID:</p>
                        <code id="workspace-id-code" style="background:#f5f5f5;padding:4px 8px;border-radius:4px;font-family:monospace;color:#0d0d0d;word-break:break-all;">${detectedIds[0]}</code></div>`;
                } else {
                    html += `<div style="background:#f7f7f7;border:1px solid #d9d9d9;border-radius:8px;padding:12px;margin-bottom:20px;">
                        <p style="margin:0;color:#3f3f3f;">⚠️ 未能自动检测到 Workspace ID。</p>
                        <p style="margin:8px 0 0;font-size:12px;color:#525252;">请尝试刷新页面或打开一个团队对话，或在下方手动输入。</p></div>
                        <label for="team-id-input" style="display:block;margin-bottom:8px;font-weight:bold;">手动输入 Team Workspace ID:</label>
                        <input type="text" id="team-id-input" placeholder="粘贴您的 Workspace ID (ws-...)" style="${S.input}">`;
                }
                html += `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:24px;">
                    <button id="back-btn" style="${S.ghostBtn}">返回</button>
                    <button id="start-team-export-btn" style="${S.btn()}">开始导出 (JSON)</button></div>`;
            } else if (step === 'history') {
                html += renderCloudBackupHistoryTab();
            } else if (step === 'current') {
                html += `<h2 style="margin-top:0;margin-bottom:20px;font-size:18px;">导出当前对话${cloudBadge}</h2>
                    <div style="display:flex;flex-direction:column;gap:12px;">
                        <button id="current-cloud-json-btn" style="${S.choiceBtn}">
                            <strong style="font-size:16px;">云端图片版 JSON</strong>
                            <p style="margin:4px 0 0;color:#6b6b6b;">图片和附件上传云端，JSON 写回云端地址，本地下载 JSON 包。</p></button>
                        <button id="current-local-zip-btn" style="${S.choiceBtn}">
                            <strong style="font-size:16px;">本地压缩版 ZIP</strong>
                            <p style="margin:4px 0 0;color:#6b6b6b;">只导出当前对话，文本、HTML、图片和附件打包到本地 ZIP。</p></button>
                    </div>
                    <div style="display:flex;justify-content:space-between;margin-top:20px;">
                        <button id="back-btn" style="${S.ghostBtn}">返回</button>
                        <button id="cancel-btn" style="${S.ghostBtn}">取消</button>
                    </div>`;
            } else {
                html += `<h2 style="margin-top:0;margin-bottom:20px;font-size:18px;">选择要导出的空间${cloudBadge}</h2>
                    <div style="display:flex;flex-direction:column;gap:12px;">
                        <button id="select-personal-btn" style="${S.choiceBtn}">
                            <strong style="font-size:16px;">个人空间</strong>
                            <p style="margin:4px 0 0;color:#6b6b6b;">导出您个人账户下的所有对话，JSON 包保持正式格式。</p></button>
                        <button id="select-current-btn" style="${S.choiceBtn}">
                            <strong style="font-size:16px;">当前对话</strong>
                            <p style="margin:4px 0 0;color:#6b6b6b;">只导出当前页面这个对话，可选择云端图片版或本地 ZIP。</p></button>
                        <button id="select-team-btn" style="${S.choiceBtn}">
                            <strong style="font-size:16px;">团队空间</strong>
                            <p style="margin:4px 0 0;color:#6b6b6b;">导出团队空间下的对话，将自动检测 ID。</p></button>
                        <button id="cloud-config-btn" style="${S.choiceBtn}font-weight:600;">
                            云存储配置（OSS / COS）…</button>
                    </div>
                    <div style="display:flex;justify-content:flex-end;margin-top:20px;">
                        <button id="cancel-btn" style="${S.ghostBtn}">取消</button></div>`;
            }
            dialog.innerHTML = html;

            dialog.querySelector('#export-tab').onclick = () => renderStep('initial');
            dialog.querySelector('#cloud-history-tab').onclick = () => renderStep('history');

            if (step === 'initial') {
                dialog.querySelector('#select-personal-btn').onclick = () => { closeDialog(); startExportProcess('personal', null, { source: 'manual' }); };
                dialog.querySelector('#select-current-btn').onclick = () => renderStep('current');
                dialog.querySelector('#select-team-btn').onclick = () => renderStep('team');
                dialog.querySelector('#cancel-btn').onclick = closeDialog;
                dialog.querySelector('#cloud-config-btn').onclick = () => { closeDialog(); showCloudConfigDialog(); };
            } else if (step === 'history') {
                const rows = loadCloudBackupHistory();
                dialog.querySelector('#cancel-btn').onclick = closeDialog;
                dialog.querySelector('#cloud-history-clear').onclick = async () => {
                    const confirmed = await showExporterConfirm('确认清空云端备份历史记录？此操作不会删除云端文件。', {
                        title: '清空历史',
                        okText: '清空',
                    });
                    if (!confirmed) return;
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
            } else if (step === 'current') {
                dialog.querySelector('#back-btn').onclick = () => renderStep('initial');
                dialog.querySelector('#cancel-btn').onclick = closeDialog;
                dialog.querySelector('#current-cloud-json-btn').onclick = () => { closeDialog(); startCurrentConversationCloudJsonTest(null, { source: 'manual_current_cloud_json' }); };
                dialog.querySelector('#current-local-zip-btn').onclick = () => { closeDialog(); startCurrentConversationExport(null, { source: 'manual_current_zip' }); };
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
                    if (!workspaceId) {
                        showExporterNotice('请选择或输入一个有效的 Team Workspace ID。', 'warning');
                        return;
                    }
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
        if (!document.getElementById('gpt-rescue-btn')) {
            const b = document.createElement('button');
            b.id = 'gpt-rescue-btn';
            b.textContent = 'Export Conversations';
            Object.assign(b.style, {
                position: 'fixed', bottom: '24px', right: '24px', zIndex: '99997',
                padding: '10px 14px', borderRadius: '8px', border: 'none', cursor: 'pointer',
                fontWeight: 'bold', background: '#0d0d0d', color: '#fff', fontSize: '14px',
                boxShadow: '0 3px 12px rgba(0,0,0,.15)', userSelect: 'none',
            });
            b.onclick = showExportDialog;
            document.body.appendChild(b);
        }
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
        exportCurrentConversation: (workspaceId = null, options = {}) => startCurrentConversationExport(workspaceId, options),
        exportCurrentConversationCloudJson: (workspaceId = null, options = {}) => startCurrentConversationCloudJsonTest(workspaceId, options),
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
                case 'EXPORT_CURRENT_CONVERSATION': api.exportCurrentConversation(data.payload?.workspaceId, data.payload || {}); break;
                case 'EXPORT_CURRENT_CONVERSATION_CLOUD_JSON': api.exportCurrentConversationCloudJson(data.payload?.workspaceId, data.payload || {}); break;
                case 'START_MANUAL_EXPORT': api.startManualExport(data.payload?.mode, data.payload?.workspaceId); break;
                default: console.warn('[ChatGPT Exporter] 未知命令:', data.action);
            }
        } catch (err) {
            console.error('[ChatGPT Exporter] 处理命令失败:', err);
        }
    });

})();
