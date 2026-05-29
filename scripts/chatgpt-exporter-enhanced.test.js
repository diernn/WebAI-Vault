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
    source.includes('startAutoBackupIfNeeded') && source.includes('manualBackupDone') && source.includes('dailyLimit'),
    '必须支持每日自动备份次数限制，并在手动备份后跳过自动备份'
);

assert(
    source.includes('getBackupTargetKey') && source.includes('team:${workspaceId}') && source.includes("targets = [{ mode: 'personal', workspaceId: null }]"),
    '自动备份状态必须按个人空间和每个团队 workspace 分开记录'
);

assert(
    source.includes('getCurrentBackupSlot') && source.includes('Math.floor(hoursSinceStart / intervalHours) + 1'),
    '自动备份必须按 24/次数 的时间窗口计算当前应完成批次'
);

assert(
    source.includes('completedSlots') && source.includes('for (let slot = 1; slot <= dueSlot; slot++)'),
    '自动备份必须能发现缺失时间窗口并立即补备份'
);

assert(
    source.includes('getCurrentAccountEmail') && source.includes('accountEmail'),
    '保存文件名必须带上当前账号邮箱'
);

console.log('chatgpt-exporter-enhanced tests passed');
