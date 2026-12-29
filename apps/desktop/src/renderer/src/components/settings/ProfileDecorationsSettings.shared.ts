export interface ProfileDecorationsSyncResult {
  homeDressUpdated: boolean;
  vipUpdated: boolean;
  homeDressSkipped: boolean;
}

export function describeProfileDecorationsSyncResult(result: ProfileDecorationsSyncResult): {
  ok: boolean;
  message: string;
} {
  if (result.homeDressUpdated && result.vipUpdated) {
    return { ok: true, message: '已同步本人装扮和会员徽章。' };
  }
  if (result.homeDressUpdated) {
    return { ok: true, message: '已同步本人装扮，会员徽章暂未更新。' };
  }
  if (result.vipUpdated) {
    return {
      ok: true,
      message: result.homeDressSkipped
        ? '已同步会员徽章（静态账号不同步装扮）。'
        : '已同步会员徽章，装扮资料暂未更新。',
    };
  }
  return {
    ok: false,
    message: '暂未能同步，请确认当前账号的 QQ 已在线并完成授权后重试。',
  };
}
