interface GrayTipTextInput {
  grayTipPlainText?: unknown;
  grayTipXmlContent?: unknown;
  tipJson?: unknown;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function decodeGrayTipXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, code: string) => {
      const number =
        code[0]?.toLowerCase() === 'x' ? Number.parseInt(code.slice(1), 16) : Number(code);
      return Number.isInteger(number) && number > 0 && number <= 0x10ffff
        ? String.fromCodePoint(number)
        : '';
    })
    .replace(/&amp;/g, '&');
}

function xmlAttribute(tag: string, name: string): string {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'));
  return match?.[2] ? decodeGrayTipXmlEntities(match[2]) : '';
}

export function grayTipXmlToText(xml: unknown): string {
  const source = text(xml).match(/<gtip(?=\s|\/?>)[\s\S]*?<\/gtip\s*>/i)?.[0];
  if (!source) return '';
  const parts: string[] = [];
  for (const match of source.matchAll(
    /<(qq|nor|url|img|face)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>|>)/gi,
  )) {
    const tag = match[0];
    const kind = match[1]?.toLowerCase();
    if (kind === 'qq') parts.push(xmlAttribute(tag, 'nm') || xmlAttribute(tag, 'uin') || '某人');
    else if (kind === 'nor' || kind === 'url')
      parts.push(xmlAttribute(tag, 'txt') || decodeGrayTipXmlEntities(match[3] ?? '').trim());
    else if (kind === 'face') parts.push('[表情]');
  }
  return parts.join('').trim();
}

export function grayTipJsonToText(json: unknown): string {
  try {
    const items = record(JSON.parse(text(json))).items;
    if (!Array.isArray(items)) return '';
    return items
      .map((item) => {
        const row = record(item);
        if (row.type === 'qq' || row.type === 'url')
          return text(row.nm) || text(row.txt) || text(row.uin);
        return text(row.txt);
      })
      .join('')
      .trim();
  } catch {
    return '';
  }
}

/** subType=17 还承载群精华等系统提示；只提取可显示正文，不输出跳转或媒体地址。 */
export function grayTipText(data: GrayTipTextInput): string {
  return (
    text(data.grayTipPlainText).trim() ||
    grayTipXmlToText(data.grayTipXmlContent) ||
    grayTipJsonToText(data.tipJson)
  );
}
