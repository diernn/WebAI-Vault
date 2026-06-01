const assert = require('assert');
const {
    extractConversationMessages,
    appendTurnToConversation,
    buildChatCompletionsUrl,
    getAssistantTextFromResponse,
    listPromptFiles,
    validatePromptId,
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

console.log('server tests passed');
