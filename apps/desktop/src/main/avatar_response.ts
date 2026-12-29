import { cachedMediaResponse } from './cdn_media_protocol';

/** 头像按实际内容校验；显式换图不复用旧验证结果，过期后未变则只回 304。 */
export function avatarResponse(
  blob: { data: Uint8Array; contentType: string },
  request?: Request,
): Response {
  const refresh = Boolean(
    request && new URL(request.url).searchParams.get('_weq_avatar_remote') === '1',
  );
  return cachedMediaResponse(blob, request, {
    cacheControl: 'private, max-age=300',
    ignoreIfNoneMatch: refresh,
  });
}
