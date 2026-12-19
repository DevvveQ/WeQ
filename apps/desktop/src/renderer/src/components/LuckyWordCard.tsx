import type { ReactNode } from 'react';
import { resourceUrl } from '../lib/resourceUrl';

const CARD_BACKGROUND = resourceUrl('lucky-word/bg-large-card.png');

export function LuckyWordCard({
  imageSrc,
  title,
  desc,
  meta,
  emptyHint,
  extra,
}: {
  imageSrc: string;
  title: string;
  desc: string;
  meta: string[];
  emptyHint: string;
  extra?: ReactNode;
}) {
  return (
    <div className="weq-lucky-word-card" style={{ backgroundImage: `url("${CARD_BACKGROUND}")` }}>
      <div className="weq-lucky-word-card-image">
        {imageSrc ? (
          <img src={imageSrc} alt={title} referrerPolicy="no-referrer" />
        ) : (
          <span className="weq-lucky-word-card-empty">{emptyHint}</span>
        )}
      </div>
      <div className="weq-lucky-word-card-info">
        <strong>{title}</strong>
        {desc ? <p>{desc}</p> : null}
        {meta.length > 0 ? (
          <ul>
            {meta.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        {extra}
      </div>
    </div>
  );
}
