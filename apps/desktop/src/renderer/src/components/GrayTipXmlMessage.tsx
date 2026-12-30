import { useContext, useMemo } from 'react';
import type { Conversation, Message, User } from '../im-template/template/types';
import { DOMParser, type Node } from '@xmldom/xmldom';
import redbagTipIconUrl from '@resources/img/redbag-tip-icon.svg';
import { FaceEmoji } from './FaceEmoji';
import { GrayTipLink } from './GrayTipLink';
import { GrayTipPerson } from './GrayTipPerson';
import { resolveTipImgRef } from './grayTipImg.shared';
import {
  createGrayTipNameResolver,
  createGrayTipPersonKey,
  GrayTipNamesContext,
} from '../lib/grayTipProfile';
import '../styles/gray-tip-message.css';

interface GrayTipXmlMessageProps {
  element: {
    type: 'grayTipXml';
    data?: {
      grayTipXmlContent?: string;
    };
  };
  conversation?: Conversation;
  message?: Message;
  user?: User;
}

const LOCAL_TIP_ICONS: Record<string, string> = {
  'qqwallet_custom_tips_icon.png': redbagTipIconUrl,
};

function getNodeValue(node: Node, attribute: string): string {
  const attributes = (
    node as Node & {
      attributes?: {
        getNamedItem(name: string): { nodeValue?: string | null } | null;
      };
    }
  ).attributes;
  return attributes?.getNamedItem(attribute)?.nodeValue || '';
}

/** `<nor>正文</nor>` 这种把文字写在元素内容里的写法,属性里没有 `txt`。 */
function getNodeText(node: Node): string {
  return (typeof node.textContent === 'string' ? node.textContent : '').trim();
}

export function GrayTipXmlMessage({
  element,
  conversation,
  message,
  user,
}: GrayTipXmlMessageProps) {
  const { grayTipXmlContent } = element.data || {};
  const fallbackNames = useContext(GrayTipNamesContext);

  const content = useMemo(() => {
    if (!grayTipXmlContent) return null;

    const parser = new DOMParser();
    const doc = parser.parseFromString(grayTipXmlContent, 'text/xml');
    const gtip = doc.getElementsByTagName('gtip')[0];
    if (!gtip) return null;

    const personName = createGrayTipNameResolver(conversation, message, user, fallbackNames);

    const personKey = createGrayTipPersonKey();
    const imgOccurrences = new Map<string, number>();
    const nodes = Array.from(gtip.childNodes).map((node, index) => {
      if (node.nodeName === 'qq') {
        const uin = getNodeValue(node, 'uin');
        const uid = getNodeValue(node, 'uid');
        const jp = getNodeValue(node, 'jp');
        const name = personName([uin, uid, jp], [getNodeValue(node, 'nm'), uin, uid, jp]);
        return (
          <GrayTipPerson
            key={personKey([uin, uid, jp], name)}
            identities={[uin, uid, jp]}
            name={name}
            conversation={conversation}
            message={message}
            user={user}
          />
        );
      }
      if (node.nodeName === 'nor') {
        // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
        return <span key={index}>{getNodeValue(node, 'txt') || getNodeText(node)}</span>;
      }
      if (node.nodeName === 'url') {
        return (
          <GrayTipLink
            // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
            key={index}
            text={getNodeValue(node, 'txt') || getNodeText(node)}
            url={getNodeValue(node, 'jp')}
            msgSeq={getNodeValue(node, 'msgseq')}
            conversation={conversation}
            message={message}
            user={user}
          />
        );
      }
      if (node.nodeName === 'face') {
        const faceId = Number(getNodeValue(node, 'id'));
        const rawType = getNodeValue(node, 'type').trim();
        const emojiType = /^[1-9]\d*$/.test(rawType) ? Number(rawType) : undefined;
        return (
          <FaceEmoji
            // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
            key={index}
            element={{ faceId, ...(emojiType !== undefined ? { emojiType } : {}) }}
            size="1.2em"
            className="inline-block align-middle mx-0.5"
          />
        );
      }
      if (node.nodeName === 'img') {
        const img = resolveTipImgRef(getNodeValue(node, 'src'), LOCAL_TIP_ICONS);
        if (!img) return null;
        const occurrence = imgOccurrences.get(img.src) ?? 0;
        imgOccurrences.set(img.src, occurrence + 1);
        return (
          <img
            key={`img-${img.src}-${occurrence}`}
            src={img.src}
            alt={getNodeValue(node, 'alt') || ''}
            className="inline-block h-[1em] mx-1 align-middle"
          />
        );
      }
      return null;
    });

    return <div className="weq-graytip text-center text-xs py-2">{nodes}</div>;
  }, [grayTipXmlContent, conversation, message, user, fallbackNames]);

  return content;
}
