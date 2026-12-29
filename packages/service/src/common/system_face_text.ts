import supplement from '../../../../resources/emoji/supplement.json';
import catalog from '../../../../resources/emoji/emoji_config.json';
import watchFaces from '../../../../resources/emoji/watch_faces.json';
import { classicPanelFaces } from '../account/emoji_panel_catalog';

const descriptions = new Map<string, string>(
  classicPanelFaces.map(([id, name]) => [id, `/${name}`]),
);
for (const { id, desc } of watchFaces) {
  if (!descriptions.has(id)) descriptions.set(id, desc);
}
for (const { QSid, QDes } of catalog) descriptions.set(QSid, QDes);

for (const { id, desc } of supplement) descriptions.set(id, desc);

export function systemFaceLabel(faceId: number | undefined, text?: string) {
  if (faceId == null) return text ? `[${text}]` : '[表情]';
  const label = suppliedSystemFaceText(faceId, text) || bundledSystemFaceText(faceId);
  if (!label) return `[表情${faceId}]`;
  return label.startsWith('[') && label.endsWith(']') ? label : `[${label.replace(/^\//, '')}]`;
}

export function bundledSystemFaceText(faceId: number | string): string | undefined {
  return descriptions.get(String(faceId));
}

export function bundledSystemFaceCatalog(): readonly {
  id: string;
  desc: string;
  hidden: boolean;
}[] {
  return catalog
    .map(({ QSid, QDes, QHide }) => ({
      id: QSid,
      desc: QDes,
      hidden: QHide === '1',
    }))
    .concat(supplement.map(({ id, desc, type }) => ({ id, desc, hidden: type === 5 })))
    .concat(watchFaces.map(({ id, desc }) => ({ id, desc, hidden: true })));
}

export function suppliedSystemFaceText(faceId: number | string, text?: string): string | undefined {
  const description = text?.trim();
  return description && description !== `[表情${faceId}]` ? description : undefined;
}
