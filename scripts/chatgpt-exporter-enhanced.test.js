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

console.log('chatgpt-exporter-enhanced tests passed');
