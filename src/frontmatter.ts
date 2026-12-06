export interface ParsedBrief {
  source: string;
  title: string;
  priority: 'normal' | 'urgent';
  body: string;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') {
      try {
        const unescaped = JSON.parse(trimmed);
        if (typeof unescaped === 'string') return unescaped.trim();
      } catch {
        // fallback below
      }
      return trimmed.slice(1, -1).trim();
    }
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1).replace(/''/g, "'").trim();
    }
  }
  return trimmed;
}

/**
 * 解析可选 YAML frontmatter（零依赖）：
 * 支持 source / title / priority，遇到 BOM、CRLF 或残缺分隔符时安全降级为全文正文。
 */
export function parseBriefDocument(raw: string, fallbackTitle: string): ParsedBrief {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let source = '外部工坊';
  let title = fallbackTitle;
  let priority: 'normal' | 'urgent' = 'normal';
  let body = normalized;

  const lines = normalized.split('\n');
  if (lines[0] === '---') {
    let closeLine = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] === '---') {
        closeLine = i;
        break;
      }
    }
    if (closeLine !== -1) {
      const headerLines = lines.slice(1, closeLine);
      body = lines.slice(closeLine + 1).join('\n');
      for (const line of headerLines) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const val = stripQuotes(line.slice(colon + 1));
        if (!val) continue;
        if (key === 'source') {
          source = val;
        } else if (key === 'title') {
          title = val;
        } else if (key === 'priority') {
          priority = val.toLowerCase() === 'urgent' ? 'urgent' : 'normal';
        }
      }
    }
  }

  return {
    source,
    title,
    priority,
    body: body.trim(),
  };
}

/** 生成写往 to-agent/outbox/ 的标准化 Markdown 便签。 */
export function formatOutboxNote(input: {
  source: string;
  title: string;
  createdAt: string;
  target?: string;
  content: string;
}): string {
  const safeVal = (v: string) => v.replace(/[\r\n]+/g, ' ').trim();
  const lines = [
    '---',
    `source: ${JSON.stringify(safeVal(input.source))}`,
    `title: ${JSON.stringify(safeVal(input.title))}`,
    `createdAt: ${JSON.stringify(input.createdAt)}`,
  ];
  if (input.target && input.target.trim()) {
    lines.push(`target: ${JSON.stringify(safeVal(input.target))}`);
  }
  lines.push('---', '', input.content.replace(/\r\n?/g, '\n').trim(), '');
  return lines.join('\n');
}
