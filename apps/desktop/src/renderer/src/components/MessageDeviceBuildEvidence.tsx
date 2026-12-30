import { openExternalLink } from '../lib/openExternalLink';
import type { deviceBuildEvidence } from '../../../shared/message_device_source';
import { NumericText } from './NumericText';

export function MessageDeviceBuildEvidence({
  evidence,
  hideInferenceLabel = false,
}: {
  evidence: ReturnType<typeof deviceBuildEvidence>;
  hideInferenceLabel?: boolean;
}) {
  if (!evidence) return null;
  const { inference } = evidence;
  return (
    <>
      {evidence.versions.length ? (
        <tr>
          <th scope="row">已知版本</th>
          <td>
            <NumericText>{evidence.versions.join(' / ')}</NumericText>
          </td>
        </tr>
      ) : evidence.versionRange?.min ? (
        <tr>
          <th scope="row">
            {evidence.versionRange.max === evidence.versionRange.min ? '推测版本' : '推测版本范围'}
          </th>
          <td>
            <NumericText>
              {evidence.versionRange.max
                ? evidence.versionRange.max === evidence.versionRange.min
                  ? evidence.versionRange.min
                  : `${evidence.versionRange.min}–${evidence.versionRange.max}`
                : `不早于 ${evidence.versionRange.min}`}
            </NumericText>
          </td>
        </tr>
      ) : null}
      {evidence.releaseDates.length ? (
        <tr>
          <th scope="row">公开发布日期</th>
          <td>
            <NumericText>{evidence.releaseDates.join(' / ')}</NumericText>
          </td>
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
      {inference && !hideInferenceLabel ? (
        <tr>
          <th scope="row">推断依据</th>
          <td>{inference.label}</td>
        </tr>
      ) : null}
      {inference && 'anchorId' in inference ? (
        <>
          <tr>
            <th scope="row">同批次锚点</th>
            <td>
              <NumericText>{inference.anchorId}</NumericText>（
              <NumericText>{inference.anchorVersion}</NumericText>）
            </td>
          </tr>
          <tr>
            <th scope="row">相对锚点</th>
            <td>
              <NumericText>
                {inference.offset > 0 ? `+${inference.offset}` : String(inference.offset)}
              </NumericText>
              {inference.channelSlot !== undefined ? (
                <>
                  ，渠道槽 <NumericText>{inference.channelSlot}</NumericText>
                </>
              ) : null}
              {inference.batchSlot !== undefined ? (
                <>
                  ，批次槽 <NumericText>{inference.batchSlot}</NumericText>
                </>
              ) : null}
            </td>
          </tr>
        </>
      ) : null}
    </>
  );
}
