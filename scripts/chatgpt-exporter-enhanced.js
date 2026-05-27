// ==UserScript==
// @name         ChatGPT Universal Exporter (Enhanced - Auto Backup & Cloud Sync)
// @version      2.0.0
// @description  自动每日备份 + 阿里云OSS/腾讯云COS同步 + 备份历史记录查看
// @author       huhu (enhanced)
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js
// @require      https://cdnjs.cloudflare.com/ajax/libs/crypto-js/4.1.1/crypto-js.min.js
// @grant        none
// @license      MIT
// @namespace    https://github.com/huhusmang/ChatGPT-Exporter
// ==/UserScript==

/* ============================================================
    v2.0.0 新增功能
    ------------------------------------------------------------
    • [自动备份] 每日首次访问时自动检测并触发全量备份
    • [云存储]   支持阿里云 OSS / 腾讯云 COS 上传同步
    • [设置面板] 可配置云存储凭据与路径模板
    • [历史记录] 查看所有备份记录及云端下载链接
    ========================================================== */

(function () {
    'use strict';

    // ========================================================
    // 区域 1：配置与全局变量
    // ========================================================
    const BASE_DELAY = 600;
    const JITTER = 400;
    const PAGE_LIMIT = 100;
    const STORAGE_KEY_BACKUP_LOG = 'chatgpt_exporter_backup_log';
    const STORAGE_KEY_CLOUD_CONFIG = 'chatgpt_exporter_cloud_config';
    const STORAGE_KEY_LAST_BACKUP_DATE = 'chatgpt_exporter_last_backup_date';

    let accessToken = null;
    let capturedWorkspaceIds = new Set();

    // ========================================================
    // 区域 2：持久化存储工具（localStorage 封装）
    // ========================================================
    const Store = {
        get(key, defaultVal = null) {
            try {
                const v = localStorage.getItem(key);
                return v ? JSON.parse(v) : defaultVal;
            } catch { return defaultVal; }
        },
        set(key, val) {
            try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
        },
        getCloudConfig() {
            return this.get(STORAGE_KEY_CLOUD_CONFIG, {
                provider: 'cos',  // 'oss' | 'cos'
                enabled: false,
                // 阿里云 OSS
                oss: { region: '', bucket: '', accessKeyId: '', accessKeySecret: '' },
                // 腾讯云 COS
                cos: { region: '', bucket: '', secretId: '', secretKey: '' },
                // 路径模板，支持 {year} {month} {day} {md5} {ext} {filename}
                pathTemplate: '/backup/ai/chatgpt/sessions/{year}/{month}-{day}-{md5}.{ext}'
            });
        },
        saveCloudConfig(cfg) { this.set(STORAGE_KEY_CLOUD_CONFIG, cfg); },
        getBackupLog() { return this.get(STORAGE_KEY_BACKUP_LOG, []); },
        addBackupLog(entry) {
            const log = this.getBackupLog();
            log.unshift(entry); // 最新在前
            if (log.length > 200) log.splice(200); // 最多保留200条
            this.set(STORAGE_KEY_BACKUP_LOG, log);
        },
        getLastBackupDate() { return this.get(STORAGE_KEY_LAST_BACKUP_DATE, null); },
        setLastBackupDate(date) { this.set(STORAGE_KEY_LAST_BACKUP_DATE, date); }
    };

    // ========================================================
    // 区域 3：网络拦截（原有逻辑保留）
    // ========================================================
    (function interceptNetwork() {
        const rawFetch = window.fetch;
        window.fetch = async function (resource, options) {
            tryCaptureToken(options?.headers);
            if (options?.headers?.['ChatGPT-Account-Id']) {
                const id = options.headers['ChatGPT-Account-Id'];
                if (id && !capturedWorkspaceIds.has(id)) {
                    capturedWorkspaceIds.add(id);
                }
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
        const h = typeof header === 'string' ? header
            : header instanceof Headers ? header.get('Authorization')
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
        return null;
    }

    // ========================================================
    // 区域 4：辅助工具函数
    // ========================================================
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const jitter = () => BASE_DELAY + Math.random() * JITTER;
    const sanitizeFilename = name => name.replace(/[\/\\?%*:|"<>]/g, '-').trim();
    const todayStr = () => new Date().toISOString().slice(0, 10);

    function getOaiDeviceId() {
        const match = document.cookie.match(/oai-did=([^;]+)/);
        return match ? match[1] : null;
    }

    function md5Short(str) {
        // 使用 CryptoJS（@require 已引入），取前8位
        try {
            return CryptoJS.MD5(str).toString().slice(0, 8);
        } catch {
            return Date.now().toString(36).slice(-8);
        }
    }

    function generateUniqueFilename(convData) {
        const convId = convData.conversation_id || '';
        const shortId = convId.includes('-') ? convId.split('-').pop() : (convId || Date.now().toString(36));
        let baseName = convData.title;
        if (!baseName || baseName.trim().toLowerCase() === 'new chat') baseName = 'Untitled_Conversation';
        return `${sanitizeFilename(baseName)}_${shortId}.json`;
    }

    function generateMarkdownFilename(convData) {
        const n = generateUniqueFilename(convData);
        return n.endsWith('.json') ? `${n.slice(0, -5)}.md` : `${n}.md`;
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
                const isHidden = msg.metadata?.is_visually_hidden_from_conversation || msg.metadata?.is_contextual_answers_system_message;
                if (author && author !== 'system' && !isHidden) {
                    const content = msg.content;
                    if (content?.content_type === 'text' && Array.isArray(content.parts)) {
                        const rawText = content.parts.map(p => typeof p === 'string' ? p : (p?.text ?? '')).filter(Boolean).join('\n');
                        const cleaned = cleanMessageContent(rawText);
                        if (cleaned) messages.push({ role: author, content: cleaned, create_time: msg.create_time || null });
                    }
                }
            }
            if (Array.isArray(node.children)) node.children.forEach(childId => traverse(childId));
        };

        if (rootId) traverse(rootId);
        else mappingKeys.forEach(traverse);
        return messages;
    }

    function convertConversationToMarkdown(convData) {
        const messages = extractConversationMessages(convData);
        if (messages.length === 0) return '# Conversation\nNo visible messages exported.\n';
        const lines = [];
        messages.forEach(msg => {
            lines.push(msg.role === 'user' ? '# User' : '# Assistant');
            lines.push(msg.content);
            lines.push('');
        });
        return lines.join('\n').trim() + '\n';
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

    // 解析路径模板
    function resolveCloudPath(template, filename, ext) {
        const now = new Date();
        const year = now.getFullYear().toString();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        const hash = md5Short(filename + now.getTime());
        return template
            .replace(/{year}/g, year)
            .replace(/{month}/g, month)
            .replace(/{day}/g, day)
            .replace(/{md5}/g, hash)
            .replace(/{ext}/g, ext)
            .replace(/{filename}/g, filename)
            .replace(/^\//, ''); // 去掉开头 /，OSS/COS key不需要
    }

    // ========================================================
    // 区域 5：云存储上传（OSS / COS）
    // ========================================================

    /**
     * 腾讯云 COS 签名上传（使用浏览器端 HMAC-SHA1）
     * 采用简单签名 v5 put-object
     */
    async function uploadToCOS(blob, objectKey, cfg) {
        const { region, bucket, secretId, secretKey } = cfg;
        const host = `${bucket}.cos.${region}.myqcloud.com`;
        const url = `https://${host}/${objectKey}`;

        // 构建签名
        const now = Math.floor(Date.now() / 1000);
        const expire = now + 3600;
        const keyTime = `${now};${expire}`;

        const signKey = CryptoJS.HmacSHA1(keyTime, secretKey).toString();
        const httpString = `put\n/${objectKey}\n\nhost=${host}\n`;
        const hashHttpString = CryptoJS.SHA1(httpString).toString();
        const stringToSign = `sha1\n${keyTime}\n${hashHttpString}\n`;
        const signature = CryptoJS.HmacSHA1(stringToSign, signKey).toString();

        const authorization = `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${keyTime}&q-key-time=${keyTime}&q-header-list=host&q-url-param-list=&q-signature=${signature}`;

        const resp = await fetch(url, {
            method: 'PUT',
            headers: {
                'Host': host,
                'Authorization': authorization,
                'Content-Type': blob.type || 'application/octet-stream'
            },
            body: blob
        });

        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`COS上传失败 [${resp.status}]: ${text.slice(0, 200)}`);
        }
        return url;
    }

    /**
     * 阿里云 OSS 签名上传（HMAC-SHA1，PUT Object）
     */
    async function uploadToOSS(blob, objectKey, cfg) {
        const { region, bucket, accessKeyId, accessKeySecret } = cfg;
        const host = `${bucket}.oss-${region}.aliyuncs.com`;
        const url = `https://${host}/${objectKey}`;

        const date = new Date().toUTCString();
        const contentType = blob.type || 'application/octet-stream';
        const stringToSign = `PUT\n\n${contentType}\n${date}\n/${bucket}/${objectKey}`;
        const signature = CryptoJS.HmacSHA1(stringToSign, accessKeySecret).toString(CryptoJS.enc.Base64);
        const authorization = `OSS ${accessKeyId}:${signature}`;

        const resp = await fetch(url, {
            method: 'PUT',
            headers: {
                'Host': host,
                'Date': date,
                'Authorization': authorization,
                'Content-Type': contentType
            },
            body: blob
        });

        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`OSS上传失败 [${resp.status}]: ${text.slice(0, 200)}`);
        }
        return url;
    }

    async function uploadToCloud(blob, filename, ext) {
        const cfg = Store.getCloudConfig();
        if (!cfg.enabled) return null;

        const objectKey = resolveCloudPath(cfg.pathTemplate, filename, ext);
        let url = null;

        try {
            if (cfg.provider === 'cos') {
                url = await uploadToCOS(blob, objectKey, cfg.cos);
            } else if (cfg.provider === 'oss') {
                url = await uploadToOSS(blob, objectKey, cfg.oss);
            }
        } catch (e) {
            console.warn('[ChatGPT Exporter] 云端上传失败:', e.message);
            return { error: e.message, objectKey };
        }

        return { url, objectKey };
    }

    // ========================================================
    // 区域 6：API 调用函数（原有逻辑）
    // ========================================================
    async function getProjects(workspaceId) {
        if (!workspaceId) return [];
        const deviceId = getOaiDeviceId();
        const headers = { 'Authorization': `Bearer ${accessToken}`, 'ChatGPT-Account-Id': workspaceId };
        if (deviceId) headers['oai-device-id'] = deviceId;
        const r = await fetch('/backend-api/gizmos/snorlax/sidebar', { headers });
        if (!r.ok) return [];
        const data = await r.json();
        const projects = [];
        data.items?.forEach(item => {
            if (item?.gizmo?.id && item?.gizmo?.display?.name)
                projects.push({ id: item.gizmo.id, title: item.gizmo.display.name });
        });
        return projects;
    }

    async function collectIds(progressCb, workspaceId, gizmoId) {
        const all = new Set();
        const deviceId = getOaiDeviceId();
        const headers = { 'Authorization': `Bearer ${accessToken}` };
        if (deviceId) headers['oai-device-id'] = deviceId;
        if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;

        if (gizmoId) {
            let cursor = '0';
            do {
                const r = await fetch(`/backend-api/gizmos/${gizmoId}/conversations?cursor=${cursor}`, { headers });
                if (!r.ok) throw new Error(`列举项目对话列表失败 (${r.status})`);
                const j = await r.json();
                j.items?.forEach(it => all.add(it.id));
                cursor = j.cursor;
                await sleep(jitter());
            } while (cursor);
        } else {
            for (const is_archived of [false, true]) {
                let offset = 0, has_more = true, page = 0;
                do {
                    progressCb?.(`📂 ${is_archived ? '已归档' : '活跃'} 对话 第${++page}页`);
                    const r = await fetch(`/backend-api/conversations?offset=${offset}&limit=${PAGE_LIMIT}&order=updated${is_archived ? '&is_archived=true' : ''}`, { headers });
                    if (!r.ok) throw new Error(`列举对话列表失败 (${r.status})`);
                    const j = await r.json();
                    if (j.items?.length > 0) {
                        j.items.forEach(it => all.add(it.id));
                        has_more = j.items.length === PAGE_LIMIT;
                        offset += j.items.length;
                    } else { has_more = false; }
                    await sleep(jitter());
                } while (has_more);
            }
        }
        return Array.from(all);
    }

    async function getConversation(id, workspaceId) {
        const deviceId = getOaiDeviceId();
        const headers = { 'Authorization': `Bearer ${accessToken}` };
        if (deviceId) headers['oai-device-id'] = deviceId;
        if (workspaceId) headers['ChatGPT-Account-Id'] = workspaceId;
        const r = await fetch(`/backend-api/conversation/${id}`, { headers });
        if (!r.ok) throw new Error(`获取对话失败 ${id} (${r.status})`);
        const j = await r.json();
        j.__fetched_at = new Date().toISOString();
        return j;
    }

    // ========================================================
    // 区域 7：导出核心流程（增强版，支持云同步 + 日志）
    // ========================================================
    async function startExportProcess(mode, workspaceId, silent = false) {
        if (!await ensureAccessToken()) {
            if (!silent) alert('无法获取 Access Token，请刷新页面后重试。');
            return false;
        }

        const btn = document.getElementById('gpt-rescue-btn');
        const setStatus = (txt) => { if (btn) btn.textContent = txt; };

        const zipFiles = [];  // [{filename, blob, ext}]
        const backupEntries = [];  // 用于写日志

        try {
            setStatus('📂 获取对话列表…');
            const orphanIds = await collectIds(setStatus, workspaceId, null);

            for (let i = 0; i < orphanIds.length; i++) {
                setStatus(`📥 获取对话 (${i + 1}/${orphanIds.length})`);
                const convData = await getConversation(orphanIds[i], workspaceId);

                const jsonName = generateUniqueFilename(convData);
                const mdName = generateMarkdownFilename(convData);
                const jsonBlob = new Blob([JSON.stringify(convData, null, 2)], { type: 'application/json' });
                const mdBlob = new Blob([convertConversationToMarkdown(convData)], { type: 'text/markdown' });

                zipFiles.push({ filename: jsonName, blob: jsonBlob, ext: 'json', folder: '' });
                zipFiles.push({ filename: mdName, blob: mdBlob, ext: 'md', folder: '' });
                await sleep(jitter());
            }

            setStatus('🔍 获取项目列表…');
            const projects = await getProjects(workspaceId);
            for (const project of projects) {
                const projectConvIds = await collectIds(setStatus, workspaceId, project.id);
                for (let i = 0; i < projectConvIds.length; i++) {
                    setStatus(`📥 ${project.title.substring(0, 12)} (${i + 1}/${projectConvIds.length})`);
                    const convData = await getConversation(projectConvIds[i], workspaceId);
                    const jsonName = generateUniqueFilename(convData);
                    const mdName = generateMarkdownFilename(convData);
                    const jsonBlob = new Blob([JSON.stringify(convData, null, 2)], { type: 'application/json' });
                    const mdBlob = new Blob([convertConversationToMarkdown(convData)], { type: 'text/markdown' });
                    zipFiles.push({ filename: jsonName, blob: jsonBlob, ext: 'json', folder: sanitizeFilename(project.title) });
                    zipFiles.push({ filename: mdName, blob: mdBlob, ext: 'md', folder: sanitizeFilename(project.title) });
                    await sleep(jitter());
                }
            }

            // 打包 ZIP
            setStatus('📦 生成 ZIP 文件…');
            const zip = new JSZip();
            for (const f of zipFiles) {
                const path = f.folder ? `${f.folder}/${f.filename}` : f.filename;
                zip.file(path, f.blob);
            }
            const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
            const date = todayStr();
            const zipName = mode === 'team'
                ? `chatgpt_team_backup_${workspaceId}_${date}.zip`
                : `chatgpt_personal_backup_${date}.zip`;

            // 下载本地
            if (!silent) downloadFile(zipBlob, zipName);

            // 云端上传 ZIP
            setStatus('☁️ 上传至云端…');
            const cloudCfg = Store.getCloudConfig();
            let cloudResult = null;
            if (cloudCfg.enabled) {
                cloudResult = await uploadToCloud(zipBlob, zipName, 'zip');
            }

            // 记录日志
            const logEntry = {
                id: Date.now().toString(36),
                date: new Date().toISOString(),
                mode,
                workspaceId: workspaceId || 'personal',
                filename: zipName,
                fileCount: zipFiles.length,
                convCount: Math.floor(zipFiles.length / 2),
                size: zipBlob.size,
                cloudProvider: cloudCfg.enabled ? cloudCfg.provider : null,
                cloudUrl: cloudResult?.url || null,
                cloudKey: cloudResult?.objectKey || null,
                cloudError: cloudResult?.error || null,
                silent
            };
            Store.addBackupLog(logEntry);
            Store.setLastBackupDate(todayStr());

            if (!silent) {
                const cloudMsg = cloudResult?.url
                    ? `\n☁️ 已同步至云端：${cloudResult.url}`
                    : cloudResult?.error
                    ? `\n⚠️ 云端同步失败：${cloudResult.error}`
                    : '';
                alert(`✅ 导出完成！共 ${logEntry.convCount} 个对话。${cloudMsg}`);
            }

            setStatus('✅ 完成');
            setTimeout(() => { if (btn) btn.textContent = 'Export Conversations'; }, 3000);
            return true;

        } catch (e) {
            console.error('[ChatGPT Exporter] 导出失败:', e);
            if (!silent) alert(`导出失败: ${e.message}`);
            setStatus('⚠️ Error');
            setTimeout(() => { if (btn) btn.textContent = 'Export Conversations'; }, 3000);
            return false;
        }
    }

    // ========================================================
    // 区域 8：每日自动备份检测
    // ========================================================
    function checkAndAutoBackup() {
        const lastDate = Store.getLastBackupDate();
        const today = todayStr();
        if (lastDate === today) {
            console.log('[ChatGPT Exporter] 今日已备份，跳过自动备份。');
            return;
        }

        console.log('[ChatGPT Exporter] 今日尚未备份，5秒后启动自动备份…');
        showAutoBackupToast();

        // 延迟 5 秒等 token 捕获完成
        setTimeout(async () => {
            if (!await ensureAccessToken()) return;
            await startExportProcess('personal', null, true);
            showNotification('✅ 自动备份完成', '今日 ChatGPT 对话已成功备份。点击查看历史记录。');
        }, 5000);
    }

    function showAutoBackupToast() {
        const toast = document.createElement('div');
        toast.id = 'gpt-auto-backup-toast';
        Object.assign(toast.style, {
            position: 'fixed', bottom: '80px', right: '24px', zIndex: '99999',
            background: 'linear-gradient(135deg, #10a37f, #0d8a6a)',
            color: '#fff', padding: '12px 18px', borderRadius: '10px',
            fontSize: '13px', fontFamily: 'sans-serif', boxShadow: '0 4px 16px rgba(0,0,0,.2)',
            maxWidth: '280px', lineHeight: '1.5',
            animation: 'slideInRight 0.3s ease'
        });
        toast.innerHTML = `
            <div style="font-weight:bold;margin-bottom:4px;">🤖 自动备份中…</div>
            <div style="opacity:.85;font-size:12px;">今日尚未备份，正在后台静默导出所有对话。</div>
        `;
        const style = document.createElement('style');
        style.textContent = `@keyframes slideInRight{from{opacity:0;transform:translateX(20px)}to{opacity:1;transform:translateX(0)}}`;
        document.head.appendChild(style);
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 8000);
    }

    function showNotification(title, body) {
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            new Notification(title, { body, icon: 'https://chatgpt.com/favicon.ico' });
        }
    }

    // ========================================================
    // 区域 9：设置面板 UI
    // ========================================================
    function showSettingsPanel() {
        if (document.getElementById('gpt-settings-overlay')) return;

        const cfg = Store.getCloudConfig();
        const log = Store.getBackupLog();

        const overlay = document.createElement('div');
        overlay.id = 'gpt-settings-overlay';
        Object.assign(overlay.style, {
            position: 'fixed', inset: '0', zIndex: '99999',
            background: 'rgba(0,0,0,0.6)', display: 'flex',
            alignItems: 'center', justifyContent: 'center',
            backdropFilter: 'blur(4px)'
        });

        const panel = document.createElement('div');
        Object.assign(panel.style, {
            background: '#1a1a2e', color: '#e2e8f0',
            width: '640px', maxHeight: '85vh', borderRadius: '16px',
            boxShadow: '0 25px 60px rgba(0,0,0,.5)', fontFamily: '"Segoe UI", system-ui, sans-serif',
            display: 'flex', flexDirection: 'column', overflow: 'hidden',
            border: '1px solid rgba(255,255,255,0.08)'
        });

        // --- 头部 ---
        const header = document.createElement('div');
        Object.assign(header.style, {
            padding: '20px 24px 16px', borderBottom: '1px solid rgba(255,255,255,0.07)',
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            background: 'linear-gradient(135deg, #16213e, #0f3460)'
        });
        header.innerHTML = `
            <div style="display:flex;align-items:center;gap:12px;">
                <div style="width:36px;height:36px;background:linear-gradient(135deg,#10a37f,#0d6e57);border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:18px;">🗄</div>
                <div>
                    <div style="font-size:16px;font-weight:700;color:#fff;">ChatGPT Exporter 设置</div>
                    <div style="font-size:12px;color:#94a3b8;margin-top:2px;">自动备份 & 云端同步</div>
                </div>
            </div>
            <button id="gpt-settings-close" style="background:none;border:none;color:#94a3b8;font-size:20px;cursor:pointer;padding:4px;line-height:1;border-radius:4px;">✕</button>
        `;

        // --- 标签栏 ---
        const tabs = document.createElement('div');
        Object.assign(tabs.style, {
            display: 'flex', padding: '0 24px',
            borderBottom: '1px solid rgba(255,255,255,0.07)',
            background: '#16213e'
        });
        tabs.innerHTML = `
            <button class="settings-tab active-tab" data-tab="cloud" style="padding:14px 16px;background:none;border:none;color:#10a37f;font-size:13px;font-weight:600;cursor:pointer;border-bottom:2px solid #10a37f;margin-bottom:-1px;">☁️ 云存储配置</button>
            <button class="settings-tab" data-tab="history" style="padding:14px 16px;background:none;border:none;color:#94a3b8;font-size:13px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px;">📋 备份历史 (${log.length})</button>
            <button class="settings-tab" data-tab="auto" style="padding:14px 16px;background:none;border:none;color:#94a3b8;font-size:13px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px;">⚙️ 自动备份</button>
        `;

        // --- 内容区 ---
        const content = document.createElement('div');
        Object.assign(content.style, { flex: '1', overflowY: 'auto', padding: '24px' });

        // 云存储面板
        const cloudPanel = document.createElement('div');
        cloudPanel.id = 'tab-cloud';
        cloudPanel.innerHTML = buildCloudConfigHTML(cfg);

        // 历史记录面板
        const historyPanel = document.createElement('div');
        historyPanel.id = 'tab-history';
        historyPanel.style.display = 'none';
        historyPanel.innerHTML = buildHistoryHTML(log);

        // 自动备份面板
        const autoPanel = document.createElement('div');
        autoPanel.id = 'tab-auto';
        autoPanel.style.display = 'none';
        autoPanel.innerHTML = buildAutoBackupHTML();

        content.appendChild(cloudPanel);
        content.appendChild(historyPanel);
        content.appendChild(autoPanel);

        // --- 底部按钮 ---
        const footer = document.createElement('div');
        Object.assign(footer.style, {
            padding: '16px 24px', borderTop: '1px solid rgba(255,255,255,0.07)',
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            background: '#16213e'
        });
        footer.innerHTML = `
            <button id="gpt-settings-test" style="padding:9px 16px;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.12);border-radius:8px;color:#94a3b8;font-size:13px;cursor:pointer;">🔌 测试云端连接</button>
            <div style="display:flex;gap:10px;">
                <button id="gpt-settings-cancel" style="padding:9px 18px;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.12);border-radius:8px;color:#94a3b8;font-size:13px;cursor:pointer;">取消</button>
                <button id="gpt-settings-save" style="padding:9px 18px;background:linear-gradient(135deg,#10a37f,#0d8a6a);border:none;border-radius:8px;color:#fff;font-size:13px;font-weight:600;cursor:pointer;">💾 保存设置</button>
            </div>
        `;

        panel.appendChild(header);
        panel.appendChild(tabs);
        panel.appendChild(content);
        panel.appendChild(footer);
        overlay.appendChild(panel);
        document.body.appendChild(overlay);

        // --- 事件绑定 ---
        const closePanel = () => overlay.remove();
        overlay.onclick = e => { if (e.target === overlay) closePanel(); };
        document.getElementById('gpt-settings-close').onclick = closePanel;
        document.getElementById('gpt-settings-cancel').onclick = closePanel;

        // 标签切换
        panel.querySelectorAll('.settings-tab').forEach(btn => {
            btn.onclick = () => {
                panel.querySelectorAll('.settings-tab').forEach(b => {
                    Object.assign(b.style, { color: '#94a3b8', borderBottom: '2px solid transparent' });
                });
                Object.assign(btn.style, { color: '#10a37f', borderBottom: '2px solid #10a37f' });
                cloudPanel.style.display = 'none';
                historyPanel.style.display = 'none';
                autoPanel.style.display = 'none';
                const tab = btn.getAttribute('data-tab');
                document.getElementById(`tab-${tab}`).style.display = 'block';
            };
        });

        // 云服务商切换
        panel.addEventListener('change', e => {
            if (e.target.name === 'cloud-provider') {
                const v = e.target.value;
                panel.querySelectorAll('.cloud-provider-fields').forEach(el => { el.style.display = 'none'; });
                const target = panel.querySelector(`.cloud-fields-${v}`);
                if (target) target.style.display = 'block';
            }
        });

        // 保存
        document.getElementById('gpt-settings-save').onclick = () => {
            const newCfg = readCloudConfigFromForm(panel, cfg);
            Store.saveCloudConfig(newCfg);
            showToast('✅ 设置已保存');
            closePanel();
        };

        // 测试连接
        document.getElementById('gpt-settings-test').onclick = async () => {
            const newCfg = readCloudConfigFromForm(panel, cfg);
            if (!newCfg.enabled) { showToast('⚠️ 请先启用云端同步', 'warn'); return; }
            const testBtn = document.getElementById('gpt-settings-test');
            testBtn.textContent = '测试中…';
            testBtn.disabled = true;
            try {
                const testBlob = new Blob(['chatgpt-exporter-test-' + Date.now()], { type: 'text/plain' });
                let result;
                if (newCfg.provider === 'cos') result = await uploadToCOS(testBlob, 'chatgpt-exporter-test.txt', newCfg.cos);
                else result = await uploadToOSS(testBlob, 'chatgpt-exporter-test.txt', newCfg.oss);
                showToast('✅ 连接成功！测试文件已上传。');
            } catch (e) {
                showToast(`❌ 连接失败: ${e.message}`, 'error');
            } finally {
                testBtn.textContent = '🔌 测试云端连接';
                testBtn.disabled = false;
            }
        };
    }

    function buildCloudConfigHTML(cfg) {
        const cosActive = cfg.provider === 'cos';
        const ossActive = cfg.provider === 'oss';
        return `
            <div style="margin-bottom:20px;">
                <label style="display:flex;align-items:center;gap:12px;cursor:pointer;padding:14px;background:rgba(16,163,127,0.08);border:1px solid rgba(16,163,127,0.2);border-radius:10px;">
                    <input type="checkbox" id="cloud-enabled" ${cfg.enabled ? 'checked' : ''} style="width:16px;height:16px;accent-color:#10a37f;">
                    <div>
                        <div style="font-weight:600;font-size:14px;color:#e2e8f0;">启用云端同步</div>
                        <div style="font-size:12px;color:#94a3b8;margin-top:2px;">备份后自动上传 ZIP 文件至云端存储</div>
                    </div>
                </label>
            </div>

            <div style="margin-bottom:20px;">
                <div style="font-size:13px;color:#94a3b8;margin-bottom:10px;font-weight:500;">选择云服务商</div>
                <div style="display:flex;gap:10px;">
                    <label style="flex:1;display:flex;align-items:center;gap:8px;padding:12px;background:${cosActive ? 'rgba(16,163,127,0.12)' : 'rgba(255,255,255,0.04)'};border:1px solid ${cosActive ? '#10a37f' : 'rgba(255,255,255,0.1)'};border-radius:8px;cursor:pointer;">
                        <input type="radio" name="cloud-provider" value="cos" ${cosActive ? 'checked' : ''} style="accent-color:#10a37f;">
                        <div>
                            <div style="font-size:13px;font-weight:600;color:#e2e8f0;">腾讯云 COS</div>
                            <div style="font-size:11px;color:#64748b;">对象存储（推荐）</div>
                        </div>
                    </label>
                    <label style="flex:1;display:flex;align-items:center;gap:8px;padding:12px;background:${ossActive ? 'rgba(16,163,127,0.12)' : 'rgba(255,255,255,0.04)'};border:1px solid ${ossActive ? '#10a37f' : 'rgba(255,255,255,0.1)'};border-radius:8px;cursor:pointer;">
                        <input type="radio" name="cloud-provider" value="oss" ${ossActive ? 'checked' : ''} style="accent-color:#10a37f;">
                        <div>
                            <div style="font-size:13px;font-weight:600;color:#e2e8f0;">阿里云 OSS</div>
                            <div style="font-size:11px;color:#64748b;">对象存储</div>
                        </div>
                    </label>
                </div>
            </div>

            <!-- 腾讯云 COS 配置 -->
            <div class="cloud-provider-fields cloud-fields-cos" style="display:${cosActive ? 'block' : 'none'};margin-bottom:20px;">
                <div style="font-size:13px;color:#94a3b8;margin-bottom:12px;font-weight:500;">腾讯云 COS 配置</div>
                ${buildFieldRow('cos-region', '地域 Region', cfg.cos.region, 'ap-guangzhou', 'text')}
                ${buildFieldRow('cos-bucket', 'Bucket 名称', cfg.cos.bucket, 'my-bucket-1234567890', 'text')}
                ${buildFieldRow('cos-secret-id', 'SecretId', cfg.cos.secretId, 'AKIDxxxxxxxx', 'password')}
                ${buildFieldRow('cos-secret-key', 'SecretKey', cfg.cos.secretKey, '请输入 SecretKey', 'password')}
            </div>

            <!-- 阿里云 OSS 配置 -->
            <div class="cloud-provider-fields cloud-fields-oss" style="display:${ossActive ? 'block' : 'none'};margin-bottom:20px;">
                <div style="font-size:13px;color:#94a3b8;margin-bottom:12px;font-weight:500;">阿里云 OSS 配置</div>
                ${buildFieldRow('oss-region', '地域 Region', cfg.oss.region, 'cn-hangzhou', 'text')}
                ${buildFieldRow('oss-bucket', 'Bucket 名称', cfg.oss.bucket, 'my-bucket', 'text')}
                ${buildFieldRow('oss-access-key-id', 'AccessKey ID', cfg.oss.accessKeyId, 'LTAI5t...', 'password')}
                ${buildFieldRow('oss-access-key-secret', 'AccessKey Secret', cfg.oss.accessKeySecret, '请输入 Secret', 'password')}
            </div>

            <!-- 路径模板 -->
            <div style="margin-bottom:8px;">
                <div style="font-size:13px;color:#94a3b8;margin-bottom:10px;font-weight:500;">存储路径模板</div>
                <input id="path-template" type="text" value="${cfg.pathTemplate}" placeholder="/backup/ai/chatgpt/sessions/{year}/{month}-{day}-{md5}.{ext}"
                    style="width:100%;padding:10px 12px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:8px;color:#e2e8f0;font-size:13px;font-family:monospace;box-sizing:border-box;outline:none;">
                <div style="font-size:11px;color:#64748b;margin-top:6px;">
                    可用变量：<code style="color:#10a37f">{year}</code> <code style="color:#10a37f">{month}</code> <code style="color:#10a37f">{day}</code> <code style="color:#10a37f">{md5}</code> <code style="color:#10a37f">{ext}</code> <code style="color:#10a37f">{filename}</code>
                </div>
            </div>
        `;
    }

    function buildFieldRow(id, label, value, placeholder, type) {
        return `
            <div style="margin-bottom:12px;">
                <div style="font-size:12px;color:#64748b;margin-bottom:6px;">${label}</div>
                <input id="${id}" type="${type}" value="${value || ''}" placeholder="${placeholder}"
                    style="width:100%;padding:9px 12px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:7px;color:#e2e8f0;font-size:13px;box-sizing:border-box;outline:none;" autocomplete="off">
            </div>
        `;
    }

    function buildHistoryHTML(log) {
        if (log.length === 0) {
            return `<div style="text-align:center;padding:60px 0;color:#64748b;">
                <div style="font-size:40px;margin-bottom:16px;">📭</div>
                <div style="font-size:15px;">暂无备份记录</div>
                <div style="font-size:13px;margin-top:8px;color:#475569;">手动导出或等待今日自动备份完成后记录将显示在此。</div>
            </div>`;
        }

        const rows = log.map(entry => {
            const dt = new Date(entry.date);
            const dateStr = `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')} ${String(dt.getHours()).padStart(2,'0')}:${String(dt.getMinutes()).padStart(2,'0')}`;
            const sizeStr = entry.size > 1024 * 1024
                ? `${(entry.size / 1024 / 1024).toFixed(1)} MB`
                : `${(entry.size / 1024).toFixed(0)} KB`;
            const cloudBadge = entry.cloudUrl
                ? `<a href="${entry.cloudUrl}" target="_blank" style="color:#10a37f;font-size:11px;text-decoration:none;background:rgba(16,163,127,0.12);padding:3px 7px;border-radius:4px;border:1px solid rgba(16,163,127,0.3);">☁️ 云端</a>`
                : entry.cloudError
                ? `<span style="color:#f87171;font-size:11px;background:rgba(248,113,113,0.1);padding:3px 7px;border-radius:4px;border:1px solid rgba(248,113,113,0.2);" title="${entry.cloudError}">⚠️ 云端失败</span>`
                : `<span style="color:#475569;font-size:11px;">— 仅本地</span>`;
            const typeBadge = entry.silent
                ? `<span style="color:#94a3b8;font-size:11px;background:rgba(148,163,184,0.1);padding:2px 7px;border-radius:4px;">🤖 自动</span>`
                : `<span style="color:#60a5fa;font-size:11px;background:rgba(96,165,250,0.1);padding:2px 7px;border-radius:4px;">👤 手动</span>`;
            return `
                <div style="padding:14px 0;border-bottom:1px solid rgba(255,255,255,0.06);display:grid;grid-template-columns:1fr auto;gap:8px;align-items:start;">
                    <div>
                        <div style="font-size:13px;color:#cbd5e1;font-weight:500;margin-bottom:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${entry.filename}</div>
                        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                            <span style="font-size:12px;color:#64748b;">${dateStr}</span>
                            <span style="color:#475569;font-size:11px;">•</span>
                            <span style="font-size:12px;color:#64748b;">${entry.convCount} 个对话</span>
                            <span style="color:#475569;font-size:11px;">•</span>
                            <span style="font-size:12px;color:#64748b;">${sizeStr}</span>
                        </div>
                    </div>
                    <div style="display:flex;gap:6px;align-items:center;flex-shrink:0;">
                        ${typeBadge}
                        ${cloudBadge}
                    </div>
                </div>
            `;
        }).join('');

        return `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
                <div style="font-size:13px;color:#94a3b8;">共 ${log.length} 条备份记录</div>
                <button id="clear-log-btn" style="padding:6px 12px;background:rgba(248,113,113,0.1);border:1px solid rgba(248,113,113,0.2);border-radius:6px;color:#f87171;font-size:12px;cursor:pointer;">🗑 清除记录</button>
            </div>
            <div id="history-list">${rows}</div>
        `;
    }

    function buildAutoBackupHTML() {
        const lastDate = Store.getLastBackupDate();
        const today = todayStr();
        const alreadyBackedUp = lastDate === today;
        return `
            <div style="margin-bottom:20px;padding:16px;background:rgba(16,163,127,0.08);border:1px solid rgba(16,163,127,0.15);border-radius:10px;">
                <div style="font-size:14px;font-weight:600;color:#e2e8f0;margin-bottom:8px;">📅 每日自动备份状态</div>
                <div style="font-size:13px;color:#94a3b8;line-height:1.6;">
                    今日（${today}）备份状态：
                    ${alreadyBackedUp
                        ? `<span style="color:#10a37f;font-weight:600;">✅ 已完成</span>`
                        : `<span style="color:#f59e0b;font-weight:600;">⏳ 尚未备份</span>`
                    }
                    ${lastDate && lastDate !== today ? `<br>上次备份：${lastDate}` : ''}
                </div>
            </div>

            <div style="margin-bottom:20px;padding:16px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:10px;">
                <div style="font-size:14px;font-weight:600;color:#e2e8f0;margin-bottom:10px;">⚙️ 自动备份说明</div>
                <ul style="margin:0;padding:0 0 0 18px;color:#94a3b8;font-size:13px;line-height:2;">
                    <li>每天首次打开 ChatGPT 网页时自动触发</li>
                    <li>在后台静默运行，不影响正常使用</li>
                    <li>备份完成后显示通知（需允许浏览器通知权限）</li>
                    <li>若配置了云存储，同时自动上传至云端</li>
                    <li>所有备份记录可在「备份历史」标签中查看</li>
                </ul>
            </div>

            <div style="display:flex;gap:12px;">
                <button id="force-backup-now" style="flex:1;padding:12px;background:linear-gradient(135deg,#10a37f,#0d8a6a);border:none;border-radius:8px;color:#fff;font-size:14px;font-weight:600;cursor:pointer;">
                    🚀 立即手动备份
                </button>
                <button id="reset-backup-date" style="padding:12px 16px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);border-radius:8px;color:#94a3b8;font-size:13px;cursor:pointer;" title="重置后下次打开页面将重新触发自动备份">
                    🔄 重置今日记录
                </button>
            </div>
        `;
    }

    function readCloudConfigFromForm(panel, oldCfg) {
        const get = id => panel.querySelector(`#${id}`)?.value?.trim() || '';
        return {
            ...oldCfg,
            enabled: panel.querySelector('#cloud-enabled')?.checked || false,
            provider: panel.querySelector('input[name="cloud-provider"]:checked')?.value || 'cos',
            pathTemplate: get('path-template') || oldCfg.pathTemplate,
            cos: {
                region: get('cos-region'),
                bucket: get('cos-bucket'),
                secretId: get('cos-secret-id'),
                secretKey: get('cos-secret-key')
            },
            oss: {
                region: get('oss-region'),
                bucket: get('oss-bucket'),
                accessKeyId: get('oss-access-key-id'),
                accessKeySecret: get('oss-access-key-secret')
            }
        };
    }

    // 清除记录事件代理（面板内）
    document.addEventListener('click', e => {
        if (e.target.id === 'clear-log-btn') {
            if (confirm('确认清除所有备份记录？（不会删除实际文件）')) {
                Store.set(STORAGE_KEY_BACKUP_LOG, []);
                document.getElementById('history-list').innerHTML = '<div style="text-align:center;color:#64748b;padding:30px 0;">记录已清除</div>';
                showToast('🗑 备份记录已清除');
            }
        }
        if (e.target.id === 'force-backup-now') {
            const overlay = document.getElementById('gpt-settings-overlay');
            if (overlay) overlay.remove();
            startExportProcess('personal', null, false);
        }
        if (e.target.id === 'reset-backup-date') {
            Store.setLastBackupDate(null);
            showToast('🔄 今日备份状态已重置，下次打开页面将重新触发自动备份');
        }
    });

    function showToast(msg, type = 'success') {
        const el = document.createElement('div');
        const colors = { success: '#10a37f', warn: '#f59e0b', error: '#f87171' };
        Object.assign(el.style, {
            position: 'fixed', bottom: '24px', left: '50%', transform: 'translateX(-50%)',
            zIndex: '999999', background: colors[type] || colors.success,
            color: '#fff', padding: '10px 20px', borderRadius: '8px',
            fontSize: '13px', fontFamily: 'sans-serif', boxShadow: '0 4px 16px rgba(0,0,0,.3)',
            whiteSpace: 'nowrap', pointerEvents: 'none'
        });
        el.textContent = msg;
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 3000);
    }

    // ========================================================
    // 区域 10：主按钮 & 导出对话框
    // ========================================================
    function detectAllWorkspaceIds() {
        const foundIds = new Set(capturedWorkspaceIds);
        try {
            const data = JSON.parse(document.getElementById('__NEXT_DATA__').textContent);
            const accounts = data?.props?.pageProps?.user?.accounts;
            if (accounts) Object.values(accounts).forEach(acc => { if (acc?.account?.id) foundIds.add(acc.account.id); });
        } catch {}
        return Array.from(foundIds);
    }

    function showExportDialog() {
        if (document.getElementById('export-dialog-overlay')) return;

        const overlay = document.createElement('div');
        overlay.id = 'export-dialog-overlay';
        Object.assign(overlay.style, {
            position: 'fixed', inset: '0', zIndex: '99998',
            background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(3px)',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
        });

        const dialog = document.createElement('div');
        Object.assign(dialog.style, {
            background: '#1a1a2e', padding: '28px', borderRadius: '14px',
            boxShadow: '0 20px 50px rgba(0,0,0,.4)', width: '420px',
            fontFamily: 'system-ui, sans-serif', color: '#e2e8f0',
            border: '1px solid rgba(255,255,255,0.08)'
        });

        const closeDialog = () => overlay.remove();

        const renderStep = (step) => {
            let html = '';
            if (step === 'initial') {
                html = `
                    <h2 style="margin-top:0;margin-bottom:20px;font-size:17px;color:#fff;">选择导出空间</h2>
                    <div style="display:flex;flex-direction:column;gap:12px;">
                        <button id="select-personal-btn" style="padding:16px;text-align:left;border:1px solid rgba(255,255,255,0.1);border-radius:10px;background:rgba(255,255,255,0.04);cursor:pointer;width:100%;color:#e2e8f0;">
                            <div style="font-size:15px;font-weight:600;">👤 个人空间</div>
                            <div style="margin-top:4px;color:#64748b;font-size:13px;">导出个人账户下的所有对话</div>
                        </button>
                        <button id="select-team-btn" style="padding:16px;text-align:left;border:1px solid rgba(255,255,255,0.1);border-radius:10px;background:rgba(255,255,255,0.04);cursor:pointer;width:100%;color:#e2e8f0;">
                            <div style="font-size:15px;font-weight:600;">👥 团队空间</div>
                            <div style="margin-top:4px;color:#64748b;font-size:13px;">导出团队空间对话，自动检测 Workspace ID</div>
                        </button>
                    </div>
                    <div style="display:flex;justify-content:flex-end;margin-top:20px;">
                        <button id="cancel-btn" style="padding:9px 16px;border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:rgba(255,255,255,0.06);cursor:pointer;color:#94a3b8;font-size:13px;">取消</button>
                    </div>`;
            } else if (step === 'team') {
                const detectedIds = detectAllWorkspaceIds();
                let idsHtml = '';
                if (detectedIds.length > 1) {
                    idsHtml = detectedIds.map((id, i) => `
                        <label style="display:block;margin-bottom:8px;padding:10px;border-radius:7px;cursor:pointer;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.04);">
                            <input type="radio" name="workspace_id" value="${id}" ${i === 0 ? 'checked' : ''} style="accent-color:#10a37f;">
                            <code style="margin-left:8px;font-family:monospace;color:#a5b4fc;font-size:12px;">${id}</code>
                        </label>`).join('');
                } else if (detectedIds.length === 1) {
                    idsHtml = `<div style="background:rgba(16,163,127,0.1);border:1px solid rgba(16,163,127,0.2);border-radius:8px;padding:12px;margin-bottom:12px;">
                        <div style="font-size:12px;color:#10a37f;margin-bottom:6px;font-weight:600;">✅ 自动检测到 Workspace ID</div>
                        <code id="workspace-id-code" style="font-family:monospace;color:#a5b4fc;font-size:12px;word-break:break-all;">${detectedIds[0]}</code>
                    </div>`;
                } else {
                    idsHtml = `<div style="background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.2);border-radius:8px;padding:12px;margin-bottom:12px;">
                        <div style="font-size:12px;color:#f59e0b;margin-bottom:4px;">⚠️ 未自动检测到 ID，请手动输入</div>
                    </div>
                    <input type="text" id="team-id-input" placeholder="粘贴 Workspace ID (ws-...)"
                        style="width:100%;padding:9px 12px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:7px;color:#e2e8f0;font-size:13px;box-sizing:border-box;">`;
                }
                html = `
                    <h2 style="margin-top:0;margin-bottom:16px;font-size:17px;color:#fff;">导出团队空间</h2>
                    ${idsHtml}
                    <div style="display:flex;justify-content:space-between;margin-top:20px;">
                        <button id="back-btn" style="padding:9px 16px;border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:rgba(255,255,255,0.06);cursor:pointer;color:#94a3b8;font-size:13px;">← 返回</button>
                        <button id="start-team-export-btn" style="padding:9px 18px;border:none;border-radius:8px;background:linear-gradient(135deg,#10a37f,#0d8a6a);color:#fff;cursor:pointer;font-weight:600;font-size:13px;">开始导出</button>
                    </div>`;
            }
            dialog.innerHTML = html;
            attachListeners(step);
        };

        const attachListeners = (step) => {
            if (step === 'initial') {
                document.getElementById('select-personal-btn').onclick = () => { closeDialog(); startExportProcess('personal', null); };
                document.getElementById('select-team-btn').onclick = () => renderStep('team');
                document.getElementById('cancel-btn').onclick = closeDialog;
            } else if (step === 'team') {
                document.getElementById('back-btn').onclick = () => renderStep('initial');
                document.getElementById('start-team-export-btn').onclick = () => {
                    let wid = '';
                    const r = dialog.querySelector('input[name="workspace_id"]:checked');
                    if (r) wid = r.value;
                    else wid = (dialog.querySelector('#workspace-id-code')?.textContent || dialog.querySelector('#team-id-input')?.value || '').trim();
                    if (!wid) { alert('请选择或输入有效的 Workspace ID'); return; }
                    closeDialog();
                    startExportProcess('team', wid);
                };
            }
        };

        overlay.appendChild(dialog);
        document.body.appendChild(overlay);
        overlay.onclick = e => { if (e.target === overlay) closeDialog(); };
        renderStep('initial');
    }

    // ========================================================
    // 区域 11：主按钮浮窗（含设置入口）
    // ========================================================
    function addFloatingButtons() {
        if (document.getElementById('gpt-rescue-btn')) return;

        // 主容器
        const container = document.createElement('div');
        container.id = 'gpt-exporter-container';
        Object.assign(container.style, {
            position: 'fixed', bottom: '24px', right: '24px', zIndex: '99997',
            display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '8px'
        });

        // 设置按钮
        const settingsBtn = document.createElement('button');
        settingsBtn.id = 'gpt-settings-btn';
        settingsBtn.title = '设置 & 备份历史';
        settingsBtn.textContent = '⚙️';
        Object.assign(settingsBtn.style, {
            width: '36px', height: '36px', borderRadius: '50%',
            border: '1px solid rgba(16,163,127,0.4)', cursor: 'pointer',
            fontWeight: 'bold', background: '#1a1a2e', color: '#10a37f',
            fontSize: '16px', boxShadow: '0 2px 8px rgba(0,0,0,.2)',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
        });
        settingsBtn.onclick = showSettingsPanel;

        // 主导出按钮
        const exportBtn = document.createElement('button');
        exportBtn.id = 'gpt-rescue-btn';
        exportBtn.textContent = 'Export Conversations';
        Object.assign(exportBtn.style, {
            padding: '10px 14px', borderRadius: '8px', border: 'none', cursor: 'pointer',
            fontWeight: 'bold', background: 'linear-gradient(135deg,#10a37f,#0d8a6a)',
            color: '#fff', fontSize: '14px',
            boxShadow: '0 3px 12px rgba(16,163,127,.35)', userSelect: 'none'
        });
        exportBtn.onclick = showExportDialog;

        container.appendChild(settingsBtn);
        container.appendChild(exportBtn);
        document.body.appendChild(container);
    }

    // ========================================================
    // 区域 12：脚本启动
    // ========================================================
    function init() {
        addFloatingButtons();

        // 请求通知权限
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
            Notification.requestPermission().catch(() => {});
        }

        // 每日备份检查（延迟 3s 等 Token）
        setTimeout(checkAndAutoBackup, 3000);
    }

    setTimeout(init, 2000);

    // 外部 API 保持兼容
    window.ChatGPTExporter = window.ChatGPTExporter || {};
    Object.assign(window.ChatGPTExporter, {
        showDialog: showExportDialog,
        showSettings: showSettingsPanel,
        startManualExport: (mode = 'personal', workspaceId = null) => startExportProcess(mode, workspaceId),
        startScheduledExport: (options = {}) => {
            const { mode = 'personal', workspaceId = null, autoConfirm = false } = options;
            if (autoConfirm) { startExportProcess(mode, workspaceId, true); return; }
            if (confirm(`是否开始导出 ${mode === 'team' ? '团队' : '个人'} 空间对话？`)) startExportProcess(mode, workspaceId);
        }
    });

    document.documentElement.setAttribute('data-chatgpt-exporter-ready', '1');
    window.dispatchEvent(new CustomEvent('CHATGPT_EXPORTER_READY'));

    window.addEventListener('message', event => {
        if (event.source !== window) return;
        const data = event.data || {};
        if (data?.type !== 'CHATGPT_EXPORTER_COMMAND') return;
        const api = window.ChatGPTExporter;
        if (!api) return;
        try {
            switch (data.action) {
                case 'START_SCHEDULED_EXPORT': api.startScheduledExport(data.payload || {}); break;
                case 'OPEN_DIALOG': api.showDialog(); break;
                case 'OPEN_SETTINGS': api.showSettings(); break;
                case 'START_MANUAL_EXPORT': api.startManualExport(data.payload?.mode, data.payload?.workspaceId); break;
                default: console.warn('[ChatGPT Exporter] 未知命令:', data.action);
            }
        } catch (err) { console.error('[ChatGPT Exporter] 处理命令失败:', err); }
    });

})();