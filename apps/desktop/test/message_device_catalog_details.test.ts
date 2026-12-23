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

  it('鸿蒙候选版本只在详情中显示，详情不渲染虚构的同批次锚点', () => {
    for (const fromInstId of [537405211, 537405222, 537405563, 537405574]) {
      const source = { fromInstId, fromAppId: 1001 };
      const presentation = resolveDeviceSourcePresentation(source);
      const evidence = deviceBuildEvidence(presentation?.autoBuild);
      const detail = markup(evidence);
      expect(detail).toContain('推断依据');
      expect(detail).not.toMatch(/已知版本|同批次锚点|相对锚点/);
      if (fromInstId === 537405211 || fromInstId === 537405222) {
        expect(detail).toContain('推测版本');
        expect(detail).toContain('9.2.90');
      } else expect(detail).not.toMatch(/推测版本|9\.2\.90/);
      expect(presentation?.menuLabel).not.toContain('9.2.90');
      expect(presentation?.iconLabel).not.toContain('9.2.90');
    }
  });

  it('已归档的 NapCat 历史参考表保留条目但渲染为纯文本，不带失效外链', () => {
    const build = resolveQqClientBuild(537246140).build;
    expect(build?.platform).toBe('linux');
    expect(build?.versions).toEqual(['3.2.12-28060', '3.2.12-28131']);
    const evidence = deviceBuildEvidence(build, bundledQqClientBuildCatalog);
    expect(evidence?.sources).toEqual([
      {
        key: 'napcat-reference',
        label: 'NapCat 历史参考表（已归档）',
        url: null,
      },
    ]);
    const html = markup(evidence);
    expect(html).toContain('NapCat 历史参考表（已归档）');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
  });
});
