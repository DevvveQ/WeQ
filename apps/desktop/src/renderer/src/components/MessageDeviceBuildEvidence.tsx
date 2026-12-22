import { openExternalLink } from '../lib/openExternalLink';
import type { deviceBuildEvidence } from '../../../shared/message_device_source';
import { NumericText } from './NumericText';

export function MessageDeviceBuildEvidence({
  evidence,
}: {
  evidence: ReturnType<typeof deviceBuildEvidence>;
}) {
  if (!evidence) return null;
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
      {evidence.inference ? (
        <>
          <tr>
            <th scope="row">推断依据</th>
            <td>{evidence.inference.label}</td>
          </tr>
          <tr>
            <th scope="row">同批次锚点</th>
            <td>
              <NumericText>{evidence.inference.anchorId}</NumericText>（
              {evidence.inference.anchorVersion}）
            </td>
          </tr>
          <tr>
            <th scope="row">相对锚点</th>
            <td>
              <NumericText>
                {evidence.inference.offset > 0
                  ? `+${evidence.inference.offset}`
                  : String(evidence.inference.offset)}
              </NumericText>
              {evidence.inference.channelSlot !== undefined
                ? `，渠道槽 ${evidence.inference.channelSlot}`
                : ''}
            </td>
          </tr>
        </>
      ) : null}
    </>
  );
}
