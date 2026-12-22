import { openExternalLink } from '../lib/openExternalLink';
import type { deviceBuildEvidence } from '../../../shared/message_device_source';
import { NumericText } from './NumericText';

export function MessageDeviceBuildEvidence({
  evidence,
}: {
  evidence: ReturnType<typeof deviceBuildEvidence>;
}) {
  if (!evidence) return null;
  const { inference } = evidence;
  const hint = inference?.rule === 'harmony-cross-evidence' ? inference.versionHint : null;
  return (
    <>
      {evidence.versions.length ? (
        <tr>
          <th scope="row">已知版本</th>
          <td>{evidence.versions.join(' / ')}</td>
        </tr>
      ) : null}
      {evidence.releaseDates.length ? (
        <tr>
          <th scope="row">公开发布日期</th>
          <td>{evidence.releaseDates.join(' / ')}</td>
        </tr>
      ) : null}
      {evidence.beta ? (
        <tr>
          <th scope="row">发布档位</th>
          <td>灰度版</td>
        </tr>
      ) : null}
      {evidence.packages.length ? (
        <tr>
          <th scope="row">安装包类型</th>
          <td>{evidence.packages.join(' / ')}</td>
        </tr>
      ) : null}
      {evidence.sources.length ? (
        <tr>
          <th scope="row">数据来源</th>
          <td>
            {evidence.sources.map((source, index) => (
              <span key={source.key}>
                {index ? '、' : ''}
                {source.url ? (
                  <a
                    href={source.url}
                    target="_blank"
                    rel="noreferrer"
                    className="weq-message-device-link"
                    onClick={(event) => {
                      event.preventDefault();
                      void openExternalLink(source.url!);
                    }}
                  >
                    {source.label}
                  </a>
                ) : (
                  source.label
                )}
              </span>
            ))}
          </td>
        </tr>
      ) : null}
      {inference ? (
        <tr>
          <th scope="row">推断依据</th>
          <td>{inference.label}</td>
        </tr>
      ) : null}
      {hint ? (
        <tr>
          <th scope="row">推测版本</th>
          <td>
            {hint.version}（可信度{hint.confidence === 'medium' ? '中等' : '中低'}）
          </td>
        </tr>
      ) : null}
      {inference && 'anchorId' in inference ? (
        <>
          <tr>
            <th scope="row">同批次锚点</th>
            <td>
              <NumericText>{inference.anchorId}</NumericText>（{inference.anchorVersion}）
            </td>
          </tr>
          <tr>
            <th scope="row">相对锚点</th>
            <td>
              <NumericText>
                {inference.offset > 0 ? `+${inference.offset}` : String(inference.offset)}
              </NumericText>
              {inference.channelSlot !== undefined ? `，渠道槽 ${inference.channelSlot}` : ''}
            </td>
          </tr>
        </>
      ) : null}
    </>
  );
}
