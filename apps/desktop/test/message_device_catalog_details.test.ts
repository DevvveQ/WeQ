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

function plainText(html: string) {
  return html.replace(/<[^>]+>/g, '');
}

describe('消息设备详情证据', () => {
  it('显示公开来源、日期、安装包与多版本，粗略实时端簇保留原始构建号', () => {
    const build = resolveQqClientBuild(537266450).build;
    const html = markup(deviceBuildEvidence(build, bundledQqClientBuildCatalog));
    const text = plainText(html);
    expect(text).toContain('9.9.17-31219 / 9.9.17-31245');
    expect(text).toContain('2025-01-06 / 2025-01-07');
    expect(html).toContain('CattaFish/QQNT-Patcher');
    expect(html).toContain('https://github.com/');
    expect(liveDeviceClusterLabel('android-main')).toBe('Android 主线');
    const coarse = resolveDeviceSourcePresentation({
      fromAppId: 1001,
      fromInstId: 537900123,
      liveCluster: 'android-main',
    });
    expect(coarse?.menuLabel).toBe('Android（537900123）');
    expect(coarse?.fromInstId).toBe('537900123');
    expect(
      markup(
        deviceBuildEvidence(resolveQqClientBuild(537266485).build, bundledQqClientBuildCatalog),
      ),
    ).toContain('APPIMAGE / DEB / RPM');
  });
  it('推断显示规则、锚点、真实相对偏移、批次槽与版本范围，未收录仍保留原始 ID', () => {
    const evidence = deviceBuildEvidence(
      resolveQqClientBuild(537402558).build,
      bundledQqClientBuildCatalog,
    );
    const html = markup(evidence);
    const text = plainText(html);
    expect(text).toContain('按同版本渠道块推断');
    expect(text).toContain('537402551');
    expect(html).toContain('+<span');
    expect(html).toContain('>7</span>');
    expect(text).toContain('渠道槽 7');

    // 跨平台桌面模板：相对锚点为真实差值（537404806 - 537404830 = -24），同时展示批次槽与夹逼版本
    const without537404806 = {
      ...bundledQqClientBuildCatalog,
      entries: Object.fromEntries(
        Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => k !== '537404806'),
      ),
    };
    const win55173Html = markup(
      deviceBuildEvidence(
        resolveQqClientBuild(537404806, without537404806).build,
        without537404806,
      ),
    );
    const win55173Text = plainText(win55173Html);
    expect(win55173Text).toContain('推测版本');
    expect(win55173Text).toContain('9.9.38');
    expect(win55173Text).toContain('537404830');
    expect(win55173Html).toContain('-<span');
    expect(win55173Html).toContain('>24</span>');
    expect(win55173Text).toContain('批次槽 1');

    // 双边区间与仅有下界
    const linux54985Text = plainText(
      markup(
        deviceBuildEvidence(resolveQqClientBuild(537404088).build, bundledQqClientBuildCatalog),
      ),
    );
    expect(linux54985Text).toContain('推测版本范围');
    expect(linux54985Text).toContain('3.2.35–3.2.36');
    expect(linux54985Text).toContain('批次槽 37');

    const tailCatalog = {
      ...bundledQqClientBuildCatalog,
      entries: Object.fromEntries(
        Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => Number(k) <= 537414142),
      ),
    };
    const linuxTailText = plainText(
      markup(deviceBuildEvidence(resolveQqClientBuild(537414142, tailCatalog).build, tailCatalog)),
    );
    expect(linuxTailText).toContain('推测版本范围');
    expect(linuxTailText).toContain('不早于 3.2.36');
  });

  it('未核实的鸿蒙编号不展示版本和同批次锚点', () => {
    for (const fromInstId of [537405563, 537405574]) {
      const source = { fromInstId, fromAppId: 1001 };
      const presentation = resolveDeviceSourcePresentation(source);
      const evidence = deviceBuildEvidence(presentation?.autoBuild);
      const detail = markup(evidence);
      expect(detail).toContain('推断依据');
      expect(detail).not.toMatch(/已知版本|同批次锚点|相对锚点/);
      expect(detail).not.toMatch(/推测版本|9\.2\.90/);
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

    const archivedSupplement = deviceBuildEvidence(
      resolveQqClientBuild(537376500).build,
      bundledQqClientBuildCatalog,
    );
    expect(archivedSupplement?.sources).toEqual([
      {
        key: 'qq-subid-supplement',
        label: 'GuZhi223 补充表（已归档）',
        url: null,
      },
    ]);
    const supplementHtml = markup(archivedSupplement);
    expect(supplementHtml).toContain('GuZhi223 补充表（已归档）');
    expect(supplementHtml).not.toContain('<a ');
  });
});
