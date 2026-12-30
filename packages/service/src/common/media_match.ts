/**
 * 统一媒体元素（视频 / 泡泡视频 / 文件 / 语音）的类型与 token 匹配。
 *
 * 同时兼容原始 codec `Element`（`{ kind, fileToken, videoToken }`）与
 * 渲染视图 `RenderElement`（`{ type, data: { fileToken, videoToken } }`），
 * 避免 `forward.ts`、`gap_history.ts`、`msg.ts`、`export/media_export.ts` 四处各自维护一套分支。
 */

export type MediaMatchKind = 'video' | 'file' | 'ptt';
export type VideoMediaPart = 'original' | 'cover';

export interface MediaTokenFields {
  fileToken?: string;
  videoToken?: string;
}

export type MediaMatchElementLike =
  | ({ kind?: string } & MediaTokenFields)
  | { type?: string; data?: object };

function elementTag(el: MediaMatchElementLike): string | undefined {
  if ('type' in el && typeof el.type === 'string') return el.type;
  if ('kind' in el && typeof el.kind === 'string') return el.kind;
  return undefined;
}

function elementTokens(el: MediaMatchElementLike): MediaTokenFields {
  if ('data' in el && el.data && typeof el.data === 'object') {
    return el.data as MediaTokenFields;
  }
  return el as MediaTokenFields;
}

export function matchesMediaElementKind(
  el: MediaMatchElementLike | null | undefined,
  kind: MediaMatchKind,
): boolean {
  if (!el) return false;
  const tag = elementTag(el);
  if (kind === 'video') return tag === 'video' || tag === 'bubbleVideo';
  return tag === kind;
}

/**
 * 判断元素是否匹配目标媒体类型与标识：
 * - `kind === 'video'` 同时覆盖 `video` 与 `bubbleVideo`；
 * - `token === ''` 时仅校验类型（兼容省略标识的历史调用）；
 * - `videoPart === 'original'` 只匹配 `fileToken`，`videoPart === 'cover'` 只匹配 `videoToken`，
 *   省略 `videoPart` 时两者皆可命中。
 */
export function matchesMediaElement(
  el: MediaMatchElementLike | null | undefined,
  kind: MediaMatchKind,
  token: string,
  videoPart?: VideoMediaPart,
): boolean {
  if (!el || !matchesMediaElementKind(el, kind)) return false;
  if (!token) return true;
  const tokens = elementTokens(el);
  if (kind === 'video') {
    return (
      (videoPart !== 'cover' && tokens.fileToken === token) ||
      (videoPart !== 'original' && tokens.videoToken === token)
    );
  }
  return tokens.fileToken === token;
}

/** 旧调用未区分原片与封面时，优先原片。封面只在找不到同标识的原片时使用。 */
export function findMatchingMediaElement<T extends MediaMatchElementLike>(
  elements: Iterable<T>,
  kind: MediaMatchKind,
  token: string,
  videoPart?: VideoMediaPart,
): T | undefined {
  let cover: T | undefined;
  for (const el of elements) {
    if (!matchesMediaElement(el, kind, token, videoPart)) continue;
    if (kind === 'video' && !videoPart && token && elementTokens(el).fileToken !== token) {
      cover ??= el;
      continue;
    }
    return el;
  }
  return cover;
}
