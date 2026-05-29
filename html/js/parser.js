export function toChatMessages(messages, nextUserText = '') {
  const chatMessages = messages
    .filter(item => item.role === 'user' || item.role === 'assistant')
    .map(item => ({ role: item.role, content: item.content }));
  if (nextUserText) chatMessages.push({ role: 'user', content: nextUserText });
  return chatMessages;
}

export function formatTime(value) {
  if (!value) return '未知时间';
  const ms = Number(value) > 9999999999 ? Number(value) : Number(value) * 1000;
  return new Date(ms).toLocaleString();
}
