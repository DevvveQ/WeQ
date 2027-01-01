import { calendarParts } from '@weq/time';
/**
 * 聊天页门面（无选中会话时的落地页）——「个性装扮」版。
 *
 * 素材全部取自 `settings.homeDress`（bootstrap 阶段写入的快照，见 user_config.ts），
 * 装扮快照只读；头像走本地优先链路并在主页重新聚焦时复核。四层自下而上（部件本体在 components/dressPieces，与他人的
 * 个性主页共用）：
 *
 *   ① 背景：名片装扮。有视频就播视频、否则用静图；两者都无则整层不渲染，透出主题画布。
 *   ② 浮屏：方形小图从上方随机位置旋转下落，同一时刻 2–4 个。没有就不飘。
 *   ③ 头像和挂件，或用户开启的 QQ 秀。
 *   ④ 个性标签默认环绕头像。云离宽窗沿两侧排列，窄窗移到下方。标签、问候语与一言可独立开关。
 * 有背景时整页文字改用亮色 + 阴影（名片多是深色照片），故 `.is-onphoto` 一档。
 */

import {
  type CSSProperties,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { DEFAULT_HOME_SETTINGS } from '@weq/service/home-settings';
import { AvatarOrb, CardBackdrop, ScreenRain, TagRing } from '../components/dressPieces';
import { useTagDrag } from '../components/dressPieces.shared';
import { ProfileLabelAlbumContent, ProfileLabelAlbumPopover } from '../components/ProfileExtras';
import { SelfProfileDisplayProvider } from '../components/ProfileDisplaySettings';
import { dressUrl, qqShowUrl } from '../lib/resourceUrl';
import { useContactQqShow } from '../hooks/useContactCard';
import { useQQWriteSession } from '../hooks/useQQWriteSession';
import { PROFILE_QUERY_OPTIONS } from '../lib/profileQuery';
import { useViewState } from '../state/view';
import { useThemeStore } from '../state/theme';
import { trpc } from '../trpc/client';
import {
  ChatHomeOnThisDayCapsule,
  isOnThisDayHomeEnabled,
} from './on-this-day/ChatHomeOnThisDayCapsule';
import '../styles/home-layout.css';

interface Verse {
  text: string;
  from: string;
}

const EMPTY_VERSES: Verse[] = [];

/** 按当前时刻给中文问候语（全站界面文案用中文，不混英文招呼）。 */
function greetWord(): string {
  const h = calendarParts(Date.now())!.hour;
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 13) return '中午好';
  if (h < 18) return '下午好';
  if (h < 23) return '晚上好';
  return '夜深了';
}

/**
 * 一言打字机。取随机一句逐字打出，云离打完隐藏光标、
 * 句子不再切换。随机性来自后端每次进首页重新洗牌（verses[0] 即随机）。
 */
function HitokotoTicker({ verse, yunli }: { verse: Verse; yunli: boolean }) {
  const [display, setDisplay] = useState('');
  const [showFrom, setShowFrom] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;

    const chars = [...verse.text];
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setDisplay(verse.text);
      setShowFrom(true);
      return undefined;
    }
    setShowFrom(false);
    setDisplay('');
    let i = 0;

    const typeChar = (): void => {
      if (cancelled) return;
      i += 1;
      setDisplay(chars.slice(0, i).join(''));
      if (i < chars.length) {
        timer = setTimeout(typeChar, 58 + Math.random() * 52);
      } else {
        setShowFrom(true);
      }
    };

    timer = setTimeout(typeChar, 280);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [verse.text, verse.from]);

  return (
    <div className="weq-chathome-hitokoto">
      <p className="weq-chathome-verse">
        <span className="weq-chathome-verse-measure" aria-hidden>
          {verse.text}
          <span className="weq-chathome-caret" />
        </span>
        <span>
          {display}
          {(!yunli || !showFrom) && <span className="weq-chathome-caret" aria-hidden />}
        </span>
      </p>
      <p className={`weq-chathome-from${showFrom && verse.from ? ' is-shown' : ''}`}>
        {verse.from && !yunli ? `—— ${verse.from}` : verse.from}
      </p>
    </div>
  );
}

/** 标签按左右交替排列。每侧至多五项，越靠近两端越向头像收拢。 */
function HomeTags({
  tags,
  activeTag,
  onTagClick,
}: {
  tags: string[];
  activeTag?: string;
  onTagClick: (tag: string, anchor: HTMLButtonElement) => void;
}) {
  const dragHandlers = useTagDrag();
  if (!tags.length) return null;
  return (
    <div className="weq-home-tags">
      {tags.map((label, index) => {
        const side = index % 2;
        const count = Math.ceil((tags.length - side) / 2);
        const row = Math.floor(index / 2) - (count - 1) / 2;
        return (
          <button
            type="button"
            key={label}
            title={label}
            className="weq-home-tag"
            style={{ '--tag-row': row, '--tag-inset': row * row } as CSSProperties}
            aria-expanded={activeTag === label}
            {...dragHandlers(
              (target, dx, dy) => {
                target.style.translate = `${dx}px ${dy}px`;
              },
              (target) => target.style.removeProperty('translate'),
              (target) => onTagClick(label, target),
            )}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function HomeTagAlbum({
  uin,
  tag,
  anchor,
  onClose,
}: {
  uin: string;
  tag: string;
  anchor: HTMLButtonElement;
  onClose: () => void;
}) {
  const id = useId();
  const session = useQQWriteSession(`profile-extras:${uin}`, true);
  const input = {
    expectedAccountUin: session.binding?.expectedAccountUin ?? '',
    expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
    uin,
  };
  const query = trpc.account.profileExtras.personalityLabels.useQuery(input, {
    ...PROFILE_QUERY_OPTIONS,
    enabled: session.available,
  });
  const matches =
    query.data?.targetUin === uin ? query.data.labels.filter((label) => label.text === tag) : [];
  const label = matches.length === 1 ? matches[0] : undefined;
  return (
    <ProfileLabelAlbumPopover id={id} title={tag} anchor={anchor} onClose={onClose}>
      {label ? (
        <SelfProfileDisplayProvider key={input.expectedAccountConfigId} uin={uin}>
          <ProfileLabelAlbumContent
            key={label.id}
            input={input}
            online={session.available}
            label={label}
            refresh={query.refetch}
          />
        </SelfProfileDisplayProvider>
      ) : (
        <div className="weq-extras-status" role="status">
          {session.availabilityPending || query.isFetching ? (
            '读取中…'
          ) : !session.available ? (
            '暂不可在线读取'
          ) : query.error ? (
            <>
              <span>读取失败</span>
              <button
                className="weq-set-btn weq-set-btn-soft"
                type="button"
                onClick={() => void query.refetch()}
              >
                重试
              </button>
            </>
          ) : (
            '没有找到对应的标签相册'
          )}
        </div>
      )}
    </ProfileLabelAlbumPopover>
  );
}

function HomeOrbit() {
  return (
    <svg className="weq-home-orbit" viewBox="0 0 360 240" fill="none" aria-hidden="true">
      <g stroke="currentColor" strokeWidth="0.8">
        <circle cx="180" cy="120" r="94" opacity=".26" />
        <circle cx="180" cy="120" r="112" opacity=".36" strokeDasharray="1 6" />
        <ellipse cx="180" cy="120" rx="163" ry="52" transform="rotate(-17 180 120)" opacity=".32" />
      </g>
      <g fill="currentColor">
        <circle cx="26" cy="168" r="3" />
        <circle cx="318" cy="50" r="2" />
        <circle cx="243" cy="190" r="3" />
        <path d="M260 29Q261 40 271 41Q261 42 260 53Q259 42 249 41Q259 40 260 29Z" />
        <path d="M93 58Q94 65 100 66Q94 67 93 74Q92 67 86 66Q92 65 93 58Z" opacity=".7" />
        <path d="M118 192Q119 202 128 203Q119 204 118 214Q117 204 108 203Q117 202 118 192Z" />
      </g>
    </svg>
  );
}

export function ChatHome({
  nickname,
  avatarUrl: selfAvatarUrl = null,
}: {
  nickname: string;
  avatarUrl?: string | null;
}) {
  // 订阅深浅色:被拦截的会员广告占位图按主题换图,主题切换时 URL 要重建重拉。
  useThemeStore((s) => s.resolved);
  const yunli = useThemeStore((s) => s.componentStyle === 'yunli');
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, { refetchOnWindowFocus: false });
  const home = settings.data?.home ?? DEFAULT_HOME_SETTINGS;
  const uin = useViewState((s) => s.openedUin) ?? '';
  const qqShow = useContactQqShow(uin, home.preferQqShow);
  const showSource =
    home.preferQqShow && qqShow.data?.hasShow && qqShow.data.displayStatus === 1 && qqShow.data.url
      ? qqShowUrl(qqShow.data.url, qqShow.data.expiresAt)
      : '';
  const [loadedShow, setLoadedShow] = useState('');
  const [failedShow, setFailedShow] = useState('');
  const qqShowImgRef = useRef<HTMLImageElement>(null);
  // 命中浏览器缓存的 QQ 秀在首帧同步就绪，避免先闪出一帧圆形头像再切回全身秀。
  useLayoutEffect(() => {
    const img = qqShowImgRef.current;
    if (
      showSource &&
      img?.complete &&
      img.naturalWidth > 0 &&
      img.getAttribute('src') === showSource
    ) {
      setLoadedShow(showSource);
    }
  }, [showSource]);
  const showReady = Boolean(showSource && loadedShow === showSource && failedShow !== showSource);
  const dressQuery = trpc.account.getHomeDress.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });
  const dress = dressQuery.data;
  const tags = home.showTags ? [...new Set(dress?.tags)].slice(0, 10) : [];
  const [album, setAlbum] = useState<{
    tag: string;
    anchor: HTMLButtonElement;
    uin: string;
    yunli: boolean;
  } | null>(null);
  const activeAlbum =
    album &&
    album.uin === uin &&
    album.yunli === yunli &&
    album.anchor.isConnected &&
    tags.includes(album.tag)
      ? album
      : null;
  function openAlbum(tag: string, anchor: HTMLButtonElement) {
    setAlbum((current) => (current?.anchor === anchor ? null : { tag, anchor, uin, yunli }));
  }

  const wantHitokoto = home.showHitokoto && !!settings.data?.home;
  const hitokoto = trpc.account.sampleHitokoto.useQuery(
    { count: 40 },
    { enabled: wantHitokoto, refetchOnMount: 'always', refetchOnWindowFocus: false },
  );

  // 每次进入主页都会重新抽样一言；刷新期间先不展示上次访问的缓存句子，避免加载完毕后闪换。
  // 配置刚变更而新抽样尚未返回时，也不能短暂展示已屏蔽的缓存句子。
  const refreshingHitokoto = Boolean(hitokoto.isFetching && !hitokoto.isFetchedAfterMount);
  // 一言关闭、失败或拉取完成后即放行「那年今日」胶囊显示；胶囊自身数据仍并行预取，不串行拖慢。
  const hitokotoSettled =
    !settings.isLoading && (!wantHitokoto || (!hitokoto.isLoading && !refreshingHitokoto));
  const verses = refreshingHitokoto ? EMPTY_VERSES : (hitokoto.data ?? EMPTY_VERSES);
  const visibleVerses = useMemo(() => {
    const blocked = home.blockedWords.map((word) => word.toLowerCase());
    return verses.filter(
      (verse) =>
        !blocked.some((word) => `${verse.text}\n${verse.from}`.toLowerCase().includes(word)),
    );
  }, [verses, home.blockedWords]);
  const name = nickname?.trim() || '';

  const widgetUrl = dressUrl(dress?.widgetUrl ?? '');
  const cardUrl = dressUrl(dress?.cardUrl ?? '');
  const cardVideoUrl = dressUrl(dress?.cardVideoUrl ?? '');
  const screenUrl = dressUrl(dress?.screenUrl ?? '');
  const hasBackdrop = Boolean(cardUrl || cardVideoUrl);

  return (
    <section
      className={`weq-chathome${hasBackdrop ? ' is-onphoto' : ''}${!yunli && tags.length ? ' has-tag-ring' : ''}`}
    >
      <CardBackdrop imageUrl={cardUrl} videoUrl={cardVideoUrl} />
      {screenUrl && <ScreenRain src={screenUrl} />}

      <div className="weq-chathome-content">
        <div className="weq-chathome-inner">
          <div className="weq-chathome-hero">
            <div className="weq-home-portrait">
              <div className="weq-chathome-stage">
                {yunli && !hasBackdrop && <HomeOrbit />}
                {!showReady && (
                  <AvatarOrb
                    avatarUrl={selfAvatarUrl}
                    nickname={name}
                    widgetUrl={widgetUrl}
                    refreshOnFocus
                  />
                )}
                {showSource && failedShow !== showSource && (
                  <img
                    key={showSource}
                    ref={qqShowImgRef}
                    className="weq-chathome-qqshow"
                    src={showSource}
                    alt={name ? `${name}的 QQ 秀` : 'QQ 秀'}
                    hidden={!showReady}
                    draggable={false}
                    onLoad={() => setLoadedShow(showSource)}
                    onError={() => setFailedShow(showSource)}
                  />
                )}
                {!yunli && (
                  <TagRing
                    tags={tags}
                    radiusPad={32}
                    contained
                    activeTag={activeAlbum?.tag}
                    onTagClick={openAlbum}
                  />
                )}
              </div>
              {yunli && (
                <HomeTags tags={tags} activeTag={activeAlbum?.tag} onTagClick={openAlbum} />
              )}
            </div>
            {home.showGreeting && (
              <h1 className="weq-chathome-greet">
                <span className="weq-chathome-greet-hi">{greetWord()}</span>
                {name ? <span className="weq-chathome-greet-name">{name}</span> : null}
              </h1>
            )}
          </div>

          {wantHitokoto && visibleVerses[0] && (
            <HitokotoTicker
              key={`${visibleVerses[0].text}\n${visibleVerses[0].from}`}
              verse={visibleVerses[0]}
              yunli={yunli}
            />
          )}

          <ChatHomeOnThisDayCapsule
            enabled={isOnThisDayHomeEnabled(home)}
            revealReady={hitokotoSettled}
          />
        </div>
      </div>
      {activeAlbum && (
        <HomeTagAlbum
          key={JSON.stringify([uin, activeAlbum.tag])}
          uin={uin}
          tag={activeAlbum.tag}
          anchor={activeAlbum.anchor}
          onClose={() => setAlbum(null)}
        />
      )}
    </section>
  );
}
