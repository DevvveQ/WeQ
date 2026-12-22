import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { bundledQqClientBuildCatalog, resolveQqClientBuild } from '@weq/codec/qq-client-builds';
import {
  deviceBuildEvidence,
  liveDeviceClusterLabel,
  resolveDeviceSourcePresentation,
} from '../src/shared/message_device_source';
import { MessageDeviceBuildEvidence } from '../src/renderer/src/components/MessageDeviceBuildEvidence';

function markup(evidence: ReturnType<typeof deviceBuildEvidence>) {
  return renderToStaticMarkup(
    createElement(
      'table',
      null,
      createElement('tbody', null, createElement(MessageDeviceBuildEvidence, { evidence })),
    ),
  );
}

describe('消息设备详情证据', () => {
  it('显示公开来源、日期、安装包与多版本，粗略实时端簇保留原始构建号', () => {
    const build = resolveQqClientBuild(537266450).build;
    const html = markup(deviceBuildEvidence(build, bundledQqClientBuildCatalog));
    expect(html).toContain('9.9.17-31219 / 9.9.17-31245');
    expect(html).toContain('2025-01-06 / 2025-01-07');
    expect(html).toContain('CattaFish/QQNT-Patcher');
    expect(html).toContain('https://github.com/');
    expect(liveDeviceClusterLabel('android-main')).toBe('Android 主线');
    const coarse = resolveDeviceSourcePresentation({
      fromAppId: 1001,
      fromInstId: 537900123,
      liveCluster: 'android-main',
    });
    expect(coarse?.menuLabel).toBe('Android · 537900123');
    expect(coarse?.fromInstId).toBe('537900123');
    expect(
      markup(
        deviceBuildEvidence(resolveQqClientBuild(537266485).build, bundledQqClientBuildCatalog),
      ),
    ).toContain('APPIMAGE / DEB / RPM');
  });
  it('推断显示规则、锚点、偏移与渠道槽，未收录仍保留原始 ID', () => {
    const evidence = deviceBuildEvidence(
      resolveQqClientBuild(537402558).build,
      bundledQqClientBuildCatalog,
    );
    const html = markup(evidence);
    expect(html).toContain('按同版本渠道块推断');
    expect(html).toContain('537402551');
    expect(html).toContain('+<span');
    expect(html).toContain('>7</span>');
    expect(html).toContain('渠道槽 7');
  });
});
