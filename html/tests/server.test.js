const assert = require('assert');
const {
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
    signCloudReadUrl,
    parseCloudListObjectsXml,
    getLocalExportPathForObjectKey,
    normalizeSystemSettings,
} = require('../server');

const conversation = {
    title: '测试会话',
    conversation_id: 'conv-1',
    current_node: 'assistant-1',
    mapping: {
        root: { id: 'root', message: null, parent: null, children: ['user-1'] },
        'user-1': {
            id: 'user-1',
            parent: 'root',
            children: ['assistant-1'],
            message: {
                id: 'user-1',
                author: { role: 'user' },
                content: { content_type: 'text', parts: ['你好'] },
                create_time: 1,
            },
        },
        'assistant-1': {
            id: 'assistant-1',
            parent: 'user-1',
            children: [],
            message: {
                id: 'assistant-1',
                author: { role: 'assistant' },
                content: { content_type: 'text', parts: ['你好，有什么可以帮你？'] },
                create_time: 2,
            },
        },
    },
};

const messages = extractConversationMessages(conversation);
assert.deepStrictEqual(messages.map(item => item.role), ['user', 'assistant']);
assert.strictEqual(messages[0].content, '你好');

const thoughtConversation = {
    title: '思考占位',
    conversation_id: 'conv-thought',
    mapping: {
        root: { id: 'root', message: null, parent: null, children: ['assistant-thought'] },
        'assistant-thought': {
            id: 'assistant-thought',
            parent: 'root',
            children: [],
            message: {
                id: 'assistant-thought',
                author: { role: 'assistant' },
                content: { content_type: 'text', parts: ['Thought for 1m 50s'] },
                create_time: 2,
            },
        },
    },
};
assert.strictEqual(
    extractConversationMessages(thoughtConversation).length,
    0,
    '不可见思考过程占位 Thought for... 不应在本地阅读器展示'
);

const chineseThoughtConversation = JSON.parse(JSON.stringify(thoughtConversation));
chineseThoughtConversation.mapping['assistant-thought'].message.content.parts = ['已思考 5s'];
assert.strictEqual(
    extractConversationMessages(chineseThoughtConversation).length,
    0,
    '不可见思考过程占位 已思考... 不应在本地阅读器展示'
);

const imageConversation = {
    title: '生图会话',
    conversation_id: 'conv-image',
    mapping: {
        root: { id: 'root', message: null, parent: null, children: ['tool-image'] },
        'tool-image': {
            id: 'tool-image',
            parent: 'root',
            children: [],
            message: {
                id: 'tool-image',
                author: { role: 'tool', name: 't2uay3k.sj1i4kz' },
                content: {
                    content_type: 'multimodal_text',
                    parts: [{
                        content_type: 'image_asset_pointer',
                        asset_pointer: 'sediment://file_abc',
                        size_bytes: 123456,
                        width: 1672,
                        height: 941,
                        metadata: {
                            asset_pointer_link: null,
                            local_export: {
                                asset_path: 'assets/conv-image/01-file_abc.data-url.txt',
                                export_file: '2026/06-01-chatgpt_personal_backup_more.handbag.4d_at_icloud.com-4.json',
                                status: 'embedded_data_url',
                            },
                            generation: { gen_id: 'gen-1', orientation: 'landscape' },
                        },
                    }],
                },
                metadata: {},
                create_time: 3,
            },
        },
    },
};

const imageMessages = extractConversationMessages(imageConversation);
assert.strictEqual(imageMessages.length, 1);
assert.strictEqual(imageMessages[0].role, 'assistant');
assert.strictEqual(imageMessages[0].media.length, 1);
assert.strictEqual(imageMessages[0].media[0].assetPointer, 'sediment://file_abc');
assert.strictEqual(imageMessages[0].media[0].width, 1672);
assert(
    imageMessages[0].media[0].url.includes('/api/export-asset?file=2026%2F06-01-chatgpt_personal_backup_more.handbag.4d_at_icloud.com-4.json'),
    '本地导出图片必须通过 /api/export-asset 暴露给前端'
);

const cloudImageConversation = JSON.parse(JSON.stringify(imageConversation));
cloudImageConversation.mapping['tool-image'].message.content.parts[0].metadata.local_export = {
    status: 'cloud_uploaded',
    cloud_image_url: 'https://cdn.example.com/assets/images/generated.png',
    asset_url: 'https://cdn.example.com/assets/images/generated.png',
};
const cloudImageMessages = extractConversationMessages(cloudImageConversation);
assert.strictEqual(
    cloudImageMessages[0].media[0].url,
    'https://cdn.example.com/assets/images/generated.png',
    '云端图片导出必须优先使用 cloud_image_url 渲染'
);

const ossSignedUrl = signCloudReadUrl(
    'https://aimimo.oss-cn-wuhan-lr.aliyuncs.com/backup/ai/chatgpt-export/2026/assets/images/a.png',
    {
        provider: 'oss',
        ...normalizeSystemSettings({
            cloudStorage: {
                enabled: true,
                provider: 'oss',
                accessKeyId: 'test-ak',
                accessKeySecret: 'test-sk',
                bucket: 'aimimo',
                region: 'cn-wuhan-lr',
            },
        }).cloudStorage.configs.oss,
    }
);
assert(ossSignedUrl.includes('OSSAccessKeyId=test-ak'), 'OSS 云端图片 URL 必须追加访问签名');
assert(ossSignedUrl.includes('Expires='), 'OSS 云端图片 URL 必须包含过期时间');
assert(ossSignedUrl.includes('Signature='), 'OSS 云端图片 URL 必须包含签名');

const normalizedCloudSettings = normalizeSystemSettings({
    cloudStorage: {
        activeProvider: 'cos',
        configs: {
            oss: { enabled: true, accessKeyId: 'oss-ak', bucket: 'oss-bucket', region: 'cn-hangzhou' },
            cos: { enabled: true, accessKeyId: 'cos-ak', bucket: 'cos-bucket', region: 'ap-guangzhou' },
        },
    },
});
assert.strictEqual(normalizedCloudSettings.cloudStorage.activeProvider, 'cos');
assert.strictEqual(normalizedCloudSettings.cloudStorage.configs.oss.accessKeyId, 'oss-ak');
assert.strictEqual(normalizedCloudSettings.cloudStorage.configs.cos.accessKeyId, 'cos-ak');
assert.strictEqual(
    normalizedCloudSettings.cloudStorage.configs.cos.pathPrefix,
    'backup/ai/chatgpt-export',
    '云端同步必须默认使用正式导出前缀'
);

const legacyCloudSettings = normalizeSystemSettings({
    cloudStorage: {
        enabled: true,
        provider: 'cos',
        accessKeyId: 'legacy-cos-ak',
        bucket: 'legacy-cos-bucket',
        region: 'ap-guangzhou',
    },
});
assert.strictEqual(legacyCloudSettings.cloudStorage.configs.cos.accessKeyId, 'legacy-cos-ak');
assert.strictEqual(legacyCloudSettings.cloudStorage.configs.oss.accessKeyId, '');

const unsignedOtherHost = signCloudReadUrl(
    'https://cdn.example.com/assets/images/generated.png',
    {
        provider: 'oss',
        ...normalizeSystemSettings({
            cloudStorage: {
                enabled: true,
                provider: 'oss',
                accessKeyId: 'test-ak',
                accessKeySecret: 'test-sk',
                bucket: 'aimimo',
                region: 'cn-wuhan-lr',
            },
        }).cloudStorage.configs.oss,
    }
);
assert.strictEqual(unsignedOtherHost, 'https://cdn.example.com/assets/images/generated.png', '非当前云存储 bucket 的图片 URL 不应被错误签名');

const cosSignedUrl = signCloudReadUrl(
    'https://bucket.cos.ap-guangzhou.myqcloud.com/backup/ai/chatgpt-export/a.png',
    {
        provider: 'cos',
        ...normalizeSystemSettings({
            cloudStorage: {
                enabled: true,
                provider: 'cos',
                accessKeyId: 'cos-ak',
                accessKeySecret: 'cos-sk',
                bucket: 'bucket',
                region: 'ap-guangzhou',
            },
        }).cloudStorage.configs.cos,
    }
);
assert(cosSignedUrl.includes('q-ak=cos-ak'), 'COS 云端图片 URL 必须追加访问签名');
assert(cosSignedUrl.includes('q-signature='), 'COS 云端图片 URL 必须包含签名');

const updated = appendTurnToConversation(conversation, '继续', '可以继续。');
const updatedMessages = extractConversationMessages(updated);
assert.strictEqual(updatedMessages.length, 4);
assert.strictEqual(updatedMessages[2].content, '继续');
assert.strictEqual(updatedMessages[3].content, '可以继续。');
assert.strictEqual(updated.mapping[updated.current_node].author, undefined);

assert.strictEqual(
    buildChatCompletionsUrl('https://api.example.com/v1'),
    'https://api.example.com/v1/chat/completions'
);
assert.strictEqual(
    buildChatCompletionsUrl('https://api.example.com/v1/chat/completions'),
    'https://api.example.com/v1/chat/completions'
);

assert.strictEqual(
    getAssistantTextFromResponse({ choices: [{ message: { content: '完成' } }] }),
    '完成'
);

const prompts = listPromptFiles();
assert(prompts.some(item => item.id === 'summary'), '必须提供一键总结提示词');
assert(prompts.some(item => item.id === 'wechat_article'), '必须提供公众号文章编写提示词');
assert.strictEqual(validatePromptId('summary'), 'summary');
assert.throws(() => validatePromptId('../bad'), /非法提示词 ID/);

const baseConversation = {
    title: '云端会话',
    conversation_id: 'conv-merge',
    update_time: 100,
    current_node: 'assistant-cloud',
    mapping: {
        root: { id: 'root', message: null, parent: null, children: ['user-cloud'] },
        'user-cloud': {
            id: 'user-cloud',
            parent: 'root',
            children: ['assistant-cloud'],
            message: {
                id: 'user-cloud',
                author: { role: 'user' },
                content: { content_type: 'text', parts: ['云端问题'] },
                create_time: 10,
            },
        },
        'assistant-cloud': {
            id: 'assistant-cloud',
            parent: 'user-cloud',
            children: [],
            message: {
                id: 'assistant-cloud',
                author: { role: 'assistant' },
                content: { content_type: 'text', parts: ['云端回答'] },
                create_time: 11,
            },
        },
    },
};

const localConversation = appendTurnToConversation(baseConversation, '本地追问', '本地回答');
localConversation.update_time = 90;
const newerCloudConversation = JSON.parse(JSON.stringify(baseConversation));
newerCloudConversation.title = '云端较新标题';
newerCloudConversation.update_time = 120;

const mergedConversation = mergeConversations(localConversation, newerCloudConversation);
const mergedMessages = extractConversationMessages(mergedConversation);
assert.strictEqual(mergedConversation.title, '云端较新标题');
assert(mergedMessages.some(item => item.content === '本地追问'), '合并云端较新会话时必须保留本地追加聊天');
assert(mergedMessages.some(item => item.content === '本地回答'), '合并云端较新会话时必须保留本地助手回复');
assert.strictEqual(mergedMessages.length, 4, '合并后本地追加链路必须可遍历');

const identity = getExportIdentity({
    name: '05-31-chatgpt_personal_backup_more.handbag.4d_at_icloud.com-1.json',
    id: '2026/05-31-chatgpt_personal_backup_more.handbag.4d_at_icloud.com-1.json',
});
assert.strictEqual(identity.platform, 'chatgpt');
assert.strictEqual(identity.account, 'more.handbag.4d@icloud.com');

const libraries = buildLocalizedLibraries([
    {
        id: '2026/05-31-chatgpt_personal_backup_more.handbag.4d_at_icloud.com-1.json',
        name: '05-31-chatgpt_personal_backup_more.handbag.4d_at_icloud.com-1.json',
        data: {
            files: [{ path: '云端会话.json', content: JSON.stringify(baseConversation) }],
        },
    },
    {
        id: '2026/06-01-chatgpt_personal_backup_more.handbag.4d_at_icloud.com-2.json',
        name: '06-01-chatgpt_personal_backup_more.handbag.4d_at_icloud.com-2.json',
        data: {
            files: [{ path: '云端会话.json', content: JSON.stringify(newerCloudConversation) }],
        },
    },
], () => null);
assert.strictEqual(libraries.length, 1);
assert.strictEqual(libraries[0].id, 'chatgpt/more.handbag.4d@icloud.com');
assert.strictEqual(libraries[0].conversations.length, 1);
assert.strictEqual(libraries[0].conversations[0].conversation.title, '云端较新标题');

const parsedCloudObjects = parseCloudListObjectsXml(`
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>backup/ai/chatgpt-export/2026/06-05-chatgpt_personal_backup_a_at_b.com-1.json</Key>
    <Size>128</Size>
    <LastModified>2026-06-05T01:02:03.000Z</LastModified>
  </Contents>
  <Contents>
    <Key>backup/ai/chatgpt-export/2026/assets/images/a.png</Key>
    <Size>64</Size>
  </Contents>
</ListBucketResult>`);
assert.strictEqual(parsedCloudObjects.objects.length, 2, '必须能解析 OSS/COS XML 对象列表');
assert.strictEqual(parsedCloudObjects.objects[0].key, 'backup/ai/chatgpt-export/2026/06-05-chatgpt_personal_backup_a_at_b.com-1.json');
const localCloudPath = getLocalExportPathForObjectKey(
    normalizeSystemSettings({ cloudStorage: { enabled: true, accessKeyId: 'ak', accessKeySecret: 'sk', bucket: 'bucket' } }).cloudStorage.configs.oss,
    parsedCloudObjects.objects[0].key
);
assert(
    localCloudPath.replace(/\\/g, '/').endsWith('data/backup/ai/chatgpt-export/2026/06-05-chatgpt_personal_backup_a_at_b.com-1.json'),
    '云端 JSON 必须下载到本地正式导出目录，复用现有自动整合流程'
);

let assetStatus = 0;
let assetHeaders = {};
let assetBody = null;
sendDataUrlAsset({
    setHeader(key, value) { assetHeaders[key] = value; },
    writeHead(status, headers) { assetStatus = status; assetHeaders = { ...assetHeaders, ...headers }; },
    end(body) { assetBody = body; },
}, 'data:image/png;base64,aGVsbG8=');
assert.strictEqual(assetStatus, 200);
assert.strictEqual(assetHeaders['Content-Type'], 'image/png');
assert.strictEqual(Buffer.isBuffer(assetBody), true);

console.log('server tests passed');
