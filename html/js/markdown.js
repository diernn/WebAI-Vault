const ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ESCAPE_MAP[char]);
}

function renderInline(value, htmlByToken = {}) {
  let html = escapeHtml(value);
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  Object.entries(htmlByToken).forEach(([token, rendered]) => {
    html = html.split(token).join(rendered);
  });
  return html;
}

function citationLabel(index) {
  return String(index + 1);
}

function renderCitationCard(ref, index) {
  const item = ref.items?.find(next => next.url) || {};
  if (!item.url) return '';
  const title = item.title || ref.alt || `引用 ${citationLabel(index)}`;
  const attribution = item.attribution || getSafeUrlHost(item.url) || '联网来源';
  const snippet = item.snippet || '';
  const date = item.pubDate ? `${item.pubDate} — ` : '';
  const body = `
    <span class="web-citation-card" role="tooltip">
      <span class="web-citation-source">${renderInline(attribution)}</span>
      <span class="web-citation-title">${renderInline(title)}</span>
      ${snippet ? `<span class="web-citation-snippet">${renderInline(`${date}${snippet}`)}</span>` : ''}
    </span>
  `;
  const href = item.url;
  const label = `<span class="web-citation-label">${citationLabel(index)}</span>${body}`;
  return `<a class="web-citation" href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${label}</a>`;
}

function getSafeUrlHost(url) {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, '') : '';
  } catch (_) {
    return '';
  }
}

function renderEntityReference(ref) {
  return `<span class="entity-reference">${renderInline(ref.alt || ref.promptText || '引用')}</span>`;
}

function prepareCitationReferences(markdown, contentReferences = []) {
  let text = String(markdown || '');
  const htmlByToken = {};
  let tokenIndex = 0;
  const nextToken = (html) => {
    const token = `@@CHATGPT_REF_${tokenIndex++}@@`;
    htmlByToken[token] = html;
    return token;
  };
  contentReferences.forEach((ref, index) => {
    if (!ref?.matchedText || !text.includes(ref.matchedText)) return;
    const html = ref.type === 'alt_text'
      ? renderEntityReference(ref)
      : renderCitationCard(ref, index);
    text = text.split(ref.matchedText).join(nextToken(html));
  });
  text = text.replace(/citeturn\d+(?:search|view)\d+(?:turn\d+(?:search|view)\d+)*/g, () => {
    return '';
  });
  text = text.replace(/entity\[[^\]]+\]/g, (matched) => {
    try {
      const raw = matched.replace(/^entity/, '').replace(/$/, '');
      const parsed = JSON.parse(raw);
      return nextToken(renderEntityReference({ alt: parsed[1] || parsed[0] || '实体' }));
    } catch (_) {
      return '';
    }
  });
  return { text, htmlByToken };
}

function isTableDivider(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}

function renderTable(lines, startIndex, htmlByToken) {
  const header = splitTableRow(lines[startIndex]);
  const rows = [];
  let index = startIndex + 2;
  while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
    rows.push(splitTableRow(lines[index]));
    index += 1;
  }
  const thead = `<thead><tr>${header.map(cell => `<th>${renderInline(cell, htmlByToken)}</th>`).join('')}</tr></thead>`;
  const tbody = `<tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${renderInline(cell, htmlByToken)}</td>`).join('')}</tr>`).join('')}</tbody>`;
  return { html: `<table>${thead}${tbody}</table>`, nextIndex: index };
}

function renderList(lines, startIndex, ordered, htmlByToken) {
  const tag = ordered ? 'ol' : 'ul';
  const items = [];
  let index = startIndex;
  const pattern = ordered ? /^\s*\d+[.)、]\s*/ : /^\s*[-*+]\s+/;
  while (index < lines.length && pattern.test(lines[index])) {
    items.push(lines[index].replace(pattern, ''));
    index += 1;
  }
  return {
    html: `<${tag}>${items.map(item => `<li>${renderInline(item, htmlByToken)}</li>`).join('')}</${tag}>`,
    nextIndex: index,
  };
}

export function renderMarkdown(markdown, options = {}) {
  const preparedMarkdown = prepareCitationReferences(markdown, options.contentReferences || []);
  const lines = preparedMarkdown.text.replace(/\r\n/g, '\n').split('\n');
  const { htmlByToken } = preparedMarkdown;
  const blocks = [];
  let paragraph = [];

  function flushParagraph() {
    if (!paragraph.length) return;
    blocks.push(`<p>${paragraph.map(line => renderInline(line, htmlByToken)).join('<br>')}</p>`);
    paragraph = [];
  }

  for (let index = 0; index < lines.length;) {
    const line = lines[index];

    if (/^```/.test(line.trim())) {
      flushParagraph();
      const lang = line.trim().slice(3).trim();
      const code = [];
      index += 1;
      while (index < lines.length && !/^```/.test(lines[index].trim())) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      const codeText = escapeHtml(code.join('\n'));
      const langLabel = lang ? escapeHtml(lang) : 'code';
      blocks.push(`<div class="code-block"><div class="code-toolbar"><span>${langLabel}</span><button class="copy-code-button" type="button">复制</button></div><pre><code data-lang="${escapeHtml(lang)}">${codeText}</code></pre></div>`);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      index += 1;
      continue;
    }

    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      flushParagraph();
      blocks.push('<hr>');
      index += 1;
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s*(.+?)\s*#*\s*$/);
    if (heading) {
      flushParagraph();
      const level = heading[1].length;
      blocks.push(`<h${level}>${renderInline(heading[2], htmlByToken)}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      const quotes = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quotes.push(lines[index].replace(/^\s*>\s?/, ''));
        index += 1;
      }
      blocks.push(`<blockquote>${quotes.map(quote => renderInline(quote, htmlByToken)).join('<br>')}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph();
      const rendered = renderList(lines, index, false, htmlByToken);
      blocks.push(rendered.html);
      index = rendered.nextIndex;
      continue;
    }

    if (/^\s*\d+[.)、]\s*/.test(line)) {
      flushParagraph();
      const rendered = renderList(lines, index, true, htmlByToken);
      blocks.push(rendered.html);
      index = rendered.nextIndex;
      continue;
    }

    if (line.includes('|') && index + 1 < lines.length && isTableDivider(lines[index + 1])) {
      flushParagraph();
      const rendered = renderTable(lines, index, htmlByToken);
      blocks.push(rendered.html);
      index = rendered.nextIndex;
      continue;
    }

    paragraph.push(line);
    index += 1;
  }
  flushParagraph();
  return blocks.join('\n');
}
