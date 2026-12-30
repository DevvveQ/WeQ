/**
 * QQ 机器人 markdown 的方言处理。
 *
 * 机器人卡片的 markdownContent 不是标准 markdown，掺了三样 QQ 私货：
 *
 *   `[](%7B%22version%22%3A2%7D)`              —— 版本标记，URL 编码的 {"version":2}
 *   `[@LU](mqqapi://markdown/mention?...)`     —— @ 提及，链到 QQ 私有协议
 *   `![img#900px #383px](https://…)`           —— 图片，尺寸写在 alt 里
 *
 * 前两样交给 streamdown 会被它内置的 rehype-harden 判定为不安全 URL，渲染成
 * 「[blocked]」字样；第三样的尺寸提示不处理的话，18px 的行内小头像会按原图
 * 尺寸铺满整行。所以在喂给 streamdown 之前先把方言翻成标准 markdown。
 */

/** `[](...)` 空文案链接 —— 版本标记之类的元数据，整条丢掉（不误伤 `![](url)` 图片）。 */
const EMPTY_LINK = /(?<!!)\[\]\([^)\n]*\)/g;

/** `[文案](mqqapi://...)` —— QQ 私有协议，只保留文案（不误伤 `![alt](mqqapi://...)`）。 */
const QQ_PROTO_LINK = /(?<!!)\[([^\]\n]*)\]\((?:mqqapi|qqapi|mqqopensdkapi|qagent):\/\/[^)\n]*\)/g;

/** `![img#900px #383px](url)` 里的尺寸提示。 */
const IMG_SIZE_HINT = /#(\d+)px(?:\s+#(\d+)px)?/;
const IMG_SIZE_HINT_GLOBAL = /\s*#\d+px\b/g;

/** 把 QQ 方言翻成标准 markdown。非机器人消息传进来也是安全的（无匹配即原样返回）。 */
export function normalizeBotMarkdown(text: string): string {
  return text
    .replace(EMPTY_LINK, '')
    .replace(QQ_PROTO_LINK, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 把机器人 / 普通 Markdown 转成转发可用的可读纯文本。
 *
 * 官方 QQNT 在 `multi_forward_mgr.cc::BuildSubMsgRecord` →
 * `msg_util.cc::RebuildAdelieElemsForForward` 中同样会把普通 Markdown 转为纯文本节点，
 * 避免普通账号把机器人专属的 `commonElem(serviceType=45)` 塞进 `SsoSendLongMsg` /
 * `PbSendMsg` 后被服务端静默丢弃（回执 `seq = 0`）。
 */
export function markdownToForwardPlainText(content: string, summary?: string): string {
  const normalized = normalizeBotMarkdown((content ?? '').replace(/\r\n?/g, '\n'));
  const codePlaceholders: string[] = [];
  const stashCode = (code: string): string => {
    const token = `\uE000WEQ_MD_CODE_${codePlaceholders.length}\uE001`;
    codePlaceholders.push(code);
    return token;
  };
  const plain = normalized
    // 先把多行代码围栏与行内代码提取到占位符，避免后续标题/链接/强调/转义规则破坏代码正文。
    .replace(
      /(^|\n)[ \t]*```[^\n]*\n(?:([\s\S]*?)\n)?[ \t]*```(?=\n|$)/g,
      (_match, lead: string, body: string | undefined) => `${lead}${stashCode(body ?? '')}`,
    )
    .replace(/(`+)([^`\n]+?)\1/g, (_match, _ticks: string, body: string) => stashCode(body))
    // 图片：去掉尺寸提示和行内小头像占位，保留有意义的 alt。
    .replace(/!\[([^\]\n]*)\]\([^)\n]*\)/g, (_match, rawAlt: string) => {
      const cleaned = rawAlt.replace(IMG_SIZE_HINT_GLOBAL, '').trim();
      if (!cleaned || /^img(?:age)?$/i.test(cleaned)) return '';
      return `[图片: ${cleaned}]`;
    })
    // 普通链接：保留可读文案；http(s) 外链附上地址方便收端点击。
    .replace(/\[([^\]\n]*)\]\(([^)\n]+)\)/g, (_match, rawLabel: string, rawUrl: string) => {
      const label = rawLabel.trim();
      const url = rawUrl.trim();
      if (/^https?:\/\//i.test(url)) {
        if (!label || label === url) return url;
        return `${label} (${url})`;
      }
      return label;
    })
    // 分隔线：不输出裸 --- / ***。
    .replace(/(^|\n)[ \t]*([-*_])(?:[ \t]*\2){2,}[ \t]*(?=\n|$)/g, '$1')
    // 标题与多级引用前缀。
    .replace(/(^|\n)[ \t]*#{1,6}[ \t]+/g, '$1')
    .replace(/(^|\n)[ \t]*(?:>[ \t]?)+/g, '$1')
    // 加粗、删除线与转义符（避免误伤 URL / 标识符里的单下划线）。
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[^\w/])__([^_\n]+)__(?=[^\w/]|$)/g, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
    // 还原受保护的代码正文。
    .replace(
      /\uE000WEQ_MD_CODE_(\d+)\uE001/g,
      (_match, index: string) => codePlaceholders[Number(index)] ?? '',
    )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (plain) return plain;
  const fallback = normalizeBotMarkdown((summary ?? '').replace(/\r\n?/g, '\n')).trim();
  return fallback || '[Markdown]';
}

/**
 * 从图片 alt 里读出 QQ 写的渲染尺寸。
 *
 * QQ 用它区分「卡片大图」和「行内小图标」——同一条消息里 900×383 的是封面，
 * 18×18 的是 @ 提及前面那个头像。没有提示时返回 null，按普通图片渲染。
 */
export function imageSizeHint(alt: string | undefined): { width: number; height?: number } | null {
  if (!alt) return null;
  const m = IMG_SIZE_HINT.exec(alt);
  if (!m) return null;
  const width = Number(m[1]);
  const height = m[2] ? Number(m[2]) : undefined;
  return Number.isFinite(width) && width > 0 ? { width, height } : null;
}
