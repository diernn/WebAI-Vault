const fs = require('fs');
const path = require('path');
const assert = require('assert');

const source = fs.readFileSync(path.join(__dirname, 'chatgpt-exporter-enhanced.js'), 'utf8');

assert(
    !source.includes('JSZip'),
    '不应继续依赖 JSZip'
);

assert(
    !source.includes('generateZipBlob') && !source.includes('cloudUploadZip'),
    '不应保留 ZIP 生成或 ZIP 上传分支'
);

assert(
    source.includes('downloadJsonExport'),
    '导出应直接生成 JSON 导出包'
);

assert(
    source.includes('cloudConfigs') && source.includes('activeProvider'),
    '云存储配置必须按 provider 分槽保存，并记录当前 provider'
);

assert(
    source.includes("backupScope: 'incremental'") &&
    source.includes("cc-backup-scope") &&
    source.includes("value=\"incremental\"") &&
    source.includes("value=\"full\""),
    '云存储设置必须提供全量/增量备份选项，且默认增量'
);

assert(
    source.includes('const savedConfigs = rawStore?.configs || rawStore?.cloudConfigs || {};'),
    '保存 cloudConfigs 结构时不能被 normalizeCloudConfigStore 重置为空配置'
);

assert(
    source.includes('hmacSha1Hex') && source.includes('const signKeyHex = await hmacSha1Hex(cfg.accessKeySecret, keyTime);'),
    'COS SignKey 必须按官方要求使用 HMAC-SHA1 hex 字符串'
);

assert(
    source.includes('buildCloudObjectKey') && source.includes('backup/ai/chatgpt-export') && source.includes('${batchNo}'),
    '云端路径必须使用 backup/ai/chatgpt-export/{year}/{month}-{date}-{name}-{num}.ext 格式'
);

assert(
    source.includes('getNextBackupVersion') &&
    source.includes('markBackupVersionUsed') &&
    source.includes("objectKey.split('/').pop()") &&
    !source.includes('const filename = `${baseName}.json`;'),
    '手动本地备份文件名必须与自动云端备份对象名一致，并使用递增版本号'
);

const blobCreateIndex = source.indexOf('const blob = downloadLocal');
const localVersionMarkIndex = source.indexOf('if (downloadLocal) markBackupVersionUsed(targetKey, backupVersion);');
const cloudUploadBranchIndex = source.indexOf('if (hasCompleteCloudConfig(cloudCfg))');
assert(
    blobCreateIndex >= 0 &&
    localVersionMarkIndex > blobCreateIndex &&
    localVersionMarkIndex < cloudUploadBranchIndex,
    '手动本地备份一旦生成下载文件，即使云端上传失败，也必须占用当前版本号，避免下一次复用同名序号'
);

assert(
    source.includes('startAutoBackupIfNeeded') && source.includes('lastCloudBackupAt') && source.includes('dailyLimit'),
    '必须支持按最近一次云端备份时间和每日次数计算自动备份间隔'
);

assert(
    source.includes('getBackupTargetKey') && source.includes('team:${workspaceId}') && source.includes("targets = [{ mode: 'personal', workspaceId: null }]"),
    '自动备份状态必须按个人空间和每个团队 workspace 分开记录'
);

assert(
    source.includes('getAutoBackupIntervalMs') && source.includes('24 * 60 * 60 * 1000 / limit'),
    '自动备份间隔必须按 24 / dailyLimit 小时滚动计算'
);

assert(
    source.includes('isAutoBackupDue') &&
    source.includes('!state.lastCloudBackupAt') &&
    source.includes('Date.now() - lastTime >= intervalMs') &&
    !source.includes('for (let slot = 1; slot <= dueSlot; slot++)'),
    '自动备份必须在首次无记录时立即执行，之后等待完整间隔，不能集中补传'
);

assert(
    source.includes('previousTargetState') &&
    source.includes('lastCloudBackupAt: previousTargetState.lastCloudBackupAt'),
    '最近一次云端备份时间必须跨日期保留，避免午夜后立即重复自动备份'
);

assert(
    source.includes('getCurrentAccountEmail') && source.includes('accountEmail'),
    '保存文件名必须带上当前账号邮箱'
);

assert(
    source.includes('getConversationUpdatedAt') &&
    source.includes('getIncrementalCutoffMs') &&
    source.includes('shouldIncludeConversationItem') &&
    source.includes("cfg?.backupScope !== 'incremental'") &&
    source.includes('24 * 60 * 60 * 1000'),
    '增量备份必须按会话最后更新时间戳筛选最近 24 小时内有更新的对话'
);

assert(
    source.includes('collectIds(btn, workspaceId, null, cloudCfg)') &&
    source.includes('collectIds(btn, workspaceId, project.id, cloudCfg)'),
    '导出流程必须把备份范围配置传入项目外和项目内会话采集'
);

assert(
    source.includes('fetchChatGptJsonWithRetry') &&
    source.includes('for (let attempt = 1; attempt <= maxAttempts; attempt++)') &&
    source.includes('最后错误') &&
    source.includes("if (!silent) alert(`导出失败: ${e.message}。详情请查看控制台（F12 → Console）。`);"),
    'ChatGPT 列表和详情 API 必须对 Failed to fetch 做重试，自动静默备份失败时不能弹窗打断页面'
);

assert(
    source.includes('hydrateConversationImageAssets') &&
    source.includes('image_asset_pointer') &&
    source.includes('local_export') &&
    source.includes('blobToDataUrl') &&
    source.includes('addExportFile(exportEntries, assetPath, dataUrl)'),
    '导出阶段必须解析图片资产指针，并保存可访问 URL 或图片二进制 data URL'
);

assert(
    source.includes('normalizeChatGptUrl') &&
    source.includes('new URL(url, location.origin).href') &&
    source.includes('conversation_id=') &&
    source.includes('fetch_errors'),
    '图片资产下载必须把 ChatGPT 相对地址规范化为绝对地址，并记录抓取失败原因'
);

assert(
    source.includes('dataUrlToPngBlob') &&
    source.includes('uploadCloudImageAssets') &&
    source.includes('buildCloudImageObjectKey') &&
    source.includes("source === 'auto'") &&
    source.includes("cloud_image_object_key") &&
    source.includes("cloud_image_url") &&
    source.includes("image/png") &&
    source.includes('imageAssetCount') &&
    source.includes('imageAssetFoundCount') &&
    source.includes('imageAssetEmbeddedCount'),
    '自动云端备份必须把已抓取的图片资产额外转换为 .png 并上传到同一云端备份目录，同时记录发现/抓取/上传数量'
);

assert(
    source.includes('CLOUD_BACKUP_HISTORY_KEY') &&
    source.includes('loadCloudBackupHistory') &&
    source.includes('appendCloudBackupHistory'),
    '必须持久化云端备份历史记录'
);

assert(
    source.includes('manual_local_plus_cloud') &&
    source.includes('auto_cloud_only') &&
    source.includes('downloadLocal: false'),
    '云端备份历史必须区分手动本地备份同步云端和自动云端备份，自动备份不能下载本地'
);

assert(
    !source.includes("} else {\n                if (source === 'manual') markManualBackupDone(targetKey);"),
    '云配置不完整或未成功上传时，手动本地备份不能阻止当天自动云端备份补跑'
);

assert(
    source.includes('renderCloudBackupHistoryTab') &&
    source.includes('cloud-history-tab') &&
    source.includes('cloud-history-list'),
    '主导出弹窗必须以新 tab 形式列表展示云端备份历史'
);

assert(
    source.includes('cloudBackupHistory') &&
    source.includes('slice(0, CLOUD_BACKUP_HISTORY_LIMIT)'),
    '云端备份历史必须限制保存数量，避免无限增长'
);

console.log('chatgpt-exporter-enhanced tests passed');
