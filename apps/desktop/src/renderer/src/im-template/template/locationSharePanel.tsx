// @ts-nocheck
/**
 * 位置共享面板 —— 发起 / 维持 / 查看一场实时位置共享。
 *
 * 发起或主动加入后开始上报和查询。推送只触发刷新，退出时立即停止计时并发送 op=3。
 * 在线模式发起时额外补发通知卡。
 *
 * ## 生命周期与防误退
 *
 * 主进程服务**不持有定时器**（见 `@weq/service` 的 `LocationShareService`）：面板挂载
 * 期间负责心跳生命周期。共享进行中允许通过 `collapsed` 收起浮层（保持挂载与心跳，
 * 由聊天顶部状态条提供展开与停止入口）；明确点击停止、切会话、切账号或关窗口时
 * 立即停表并发送 op=3。
 */

import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import { NumericText } from '../../components/NumericText';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  Crosshair,
  Gamepad2,
  Gauge,
  Loader2,
  LocateFixed,
  MapPin,
  Maximize2,
  Navigation,
  Play,
  Search,
  Square,
  Users,
  X,
} from 'lucide-react';
import { cn } from './classNames';
import { client } from '../../trpc/client';
import { Avatar } from './primitives';
import {
  composeLocationAddress,
  type ArkLocationProvider,
  type ArkPlaceSuggestion,
} from './arkCards';
import { LocationShareMap, type MapMember, type MapView } from './locationShareMap';
import {
  distanceMeters,
  fitView,
  formatDistance,
  formatReportAge,
} from './locationShareMap.shared';
import {
  clampJoystickSpeed,
  DEFAULT_JOYSTICK_SPEED,
  describeJoystickSpeed,
  JOYSTICK_SPEEDS,
  offsetLatLng,
  sliderToSpeed,
  speedToSlider,
} from './locationShareJoystick.shared';
import { LocationShareJoystick } from './locationShareJoystick';
import { DEFAULT_CENTER, DEFAULT_ZOOM } from './locationPicker.shared';
import { geolocationErrorMessage, getDeviceLocation } from '../../lib/geolocation';

/** 心跳兜底间隔（服务端没给 interval 时）。 */
const DEFAULT_INTERVAL_SECONDS = 2;
/** 服务端未指定查询间隔时使用的秒数。 */
const DEFAULT_QUERY_SECONDS = 5;
/** 摇杆驱动的重绘节拍（毫秒）：越小越顺滑，但上报仍然按服务端间隔。 */
const JOYSTICK_TICK_MS = 100;
/** 自己的坐标推送节流：摇杆移动时最多每这么多毫秒上报一次。 */
const REPORT_THROTTLE_MS = 900;
/** 地点搜索去抖（毫秒）。 */
const SEARCH_DEBOUNCE_MS = 300;
/** 上次主动选择的起始定位缓存键。 */
const LAST_POINT_STORAGE_KEY = 'weq:location-share:last-point';
/** 上次设定的无极移动速度缓存键（米/秒）。 */
const LAST_SPEED_STORAGE_KEY = 'weq:location-share:speed';
/** 服务端房间已关闭/不存在的错误码（Android 9.5.0 LocationShareViewModel 0x2774）。 */
const ROOM_CLOSED_CODE = 10100;
/** 无极速度滑条分辨率。 */
const SPEED_SLIDER_STEPS = 1000;

export type LocationSharePhase = 'idle' | 'starting' | 'active';

export interface LocationSharePanelProps {
  /** 浮层根节点（外部点击判定用，与其余 composer 面板同构）。 */
  panelRef?: React.RefObject<HTMLDivElement | null>;
  /** c2c = 私聊，group = 群聊。 */
  scene: 'c2c' | 'group';
  /** 私聊：对端 QQ 号。群聊：群号。 */
  peer: number;
  /** 自己的 QQ 号。 */
  selfUin: number;
  expectedAccountConfigId?: string;
  /** 自己的显示名 / 头像（地图上自己的标记）。 */
  selfName: string;
  selfAvatarUrl?: string | null;
  selfUid?: string;
  /** 会话标题（面板头部）。 */
  conversationName: string;
  /** 会话成员（群成员或私聊对端，用来把 uin 映射成昵称 / 头像）。 */
  members?: Array<{
    identityValue: string;
    displayName: string;
    avatarUrl: string | null;
    id: string;
  }>;
  /** 地点搜索与逆地址解析能力（与发送位置面板共用）。 */
  location?: ArkLocationProvider;
  /** 共享实时推送事件（宿主可附带本地接收时间 `receivedAt` 避免客户端/服务端时钟差）。 */
  event?: import('@weqbot/protocol').LocationShareEvent & { receivedAt?: number };
  /** 入口意图：从他人卡片 / 状态条进入时突出加入动作。 */
  entryMode?: 'open' | 'join';
  /** 收起浮层但保持共享与心跳继续运行。 */
  collapsed?: boolean;
  /** 同步给宿主：当前是否在共享中以及参与人数（用于聊天顶部状态条）。 */
  onActiveChange?: (state: { active: boolean; memberCount: number }) => void;
  /** 同步给宿主：idle 态静默探查或房态终结后的权威房间快照（用于校准顶部横幅人数与显隐）。 */
  onRoomProbeChange?: (probe: {
    checkedAt: number;
    active: boolean;
    memberCount: number;
    memberUins: number[];
  }) => void;
  /** 暴露给宿主的显式停止句柄（顶部状态条「停止共享」按钮调用）。 */
  stopRef?: React.MutableRefObject<(() => void) | null>;
  /** 发送「发起了位置共享」卡片；由宿主转交 MessageSendService。 */
  onSendCard?: () => void | Promise<void>;
  /** 关闭 / 收起面板。 */
  onClose?: () => void;
  disabled?: boolean;
  disabledHint?: string;
}

interface RoomMemberSnapshot {
  uin: number;
  longitude: number;
  latitude: number;
  joinedAt: number;
  reportedAt: number;
}

/** 面板内的一次会话状态。 */
interface ShareSession {
  /** 我自己当前的坐标（选点 / 搜索 / 摇杆会改它）。 */
  self: { longitude: number; latitude: number };
  /** 服务端要求的下次上报间隔（秒）。 */
  interval: number;
  /** 服务端返回的房间状态（1 进行中 / 2 已结束）。 */
  status: number;
  /** 最近一次拉到的成员（含自己）。 */
  members: RoomMemberSnapshot[];
  /** 最近一次成功上报的时间（毫秒），用于「上次上报」提示。 */
  lastReportAt: number;
  /** 最近一次错误（展示用，成功一次就清）。 */
  error: string | null;
}

type SavedStartPoint = {
  longitude: number;
  latitude: number;
  label?: string;
};

function readSavedStartPoint(): SavedStartPoint | null {
  try {
    const raw = window.localStorage.getItem(LAST_POINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedStartPoint>;
    if (
      typeof parsed.longitude !== 'number' ||
      typeof parsed.latitude !== 'number' ||
      !Number.isFinite(parsed.longitude) ||
      !Number.isFinite(parsed.latitude) ||
      Math.abs(parsed.longitude) > 180 ||
      Math.abs(parsed.latitude) > 85 ||
      (parsed.longitude === 0 && parsed.latitude === 0)
    ) {
      return null;
    }
    return {
      longitude: parsed.longitude,
      latitude: parsed.latitude,
      label:
        typeof parsed.label === 'string' && parsed.label.trim() ? parsed.label.trim() : undefined,
    };
  } catch {
    return null;
  }
}

function saveStartPoint(point: SavedStartPoint): void {
  try {
    window.localStorage.setItem(LAST_POINT_STORAGE_KEY, JSON.stringify(point));
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

function readSavedSpeed(): number {
  try {
    const raw = window.localStorage.getItem(LAST_SPEED_STORAGE_KEY);
    if (!raw) return DEFAULT_JOYSTICK_SPEED;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0
      ? clampJoystickSpeed(parsed)
      : DEFAULT_JOYSTICK_SPEED;
  } catch {
    return DEFAULT_JOYSTICK_SPEED;
  }
}

function saveSpeed(metersPerSecond: number): void {
  try {
    window.localStorage.setItem(
      LAST_SPEED_STORAGE_KEY,
      String(clampJoystickSpeed(metersPerSecond)),
    );
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

function createInitialSession(saved: SavedStartPoint | null): ShareSession {
  return {
    self: saved
      ? { longitude: saved.longitude, latitude: saved.latitude }
      : { longitude: DEFAULT_CENTER.lng, latitude: DEFAULT_CENTER.lat },
    interval: DEFAULT_INTERVAL_SECONDS,
    status: 1,
    members: [],
    lastReportAt: 0,
    error: null,
  };
}

/** uin → 展示信息（昵称 / 头像）。 */
type MemberInfo = { name: string; avatarUrl: string | null; uid?: string };

/** 视角跟随目标：`'self'` 跟随自己，数字 uin 跟随某成员，`null` 自由视角。 */
type FollowTarget = 'self' | number | null;

/** 参与成员栏条目（包含尚未上报坐标的等待成员）。 */
interface ParticipantRow {
  id: string;
  uin: number;
  name: string;
  avatarUrl: string | null;
  seed: string;
  isSelf: boolean;
  hasCoords: boolean;
  longitude: number;
  latitude: number;
  ageSeconds?: number;
  stale: boolean;
  distanceLabel: string | null;
}

function hasValidCoords(member: { longitude: number; latitude: number }): boolean {
  return (
    Number.isFinite(member.longitude) &&
    Number.isFinite(member.latitude) &&
    (member.longitude !== 0 || member.latitude !== 0)
  );
}

export function LocationSharePanel({
  panelRef,
  scene,
  peer,
  selfUin,
  expectedAccountConfigId,
  selfName,
  selfAvatarUrl,
  selfUid,
  conversationName,
  members,
  location,
  event,
  entryMode = 'open',
  collapsed = false,
  onActiveChange,
  onRoomProbeChange,
  stopRef,
  onSendCard,
  onClose,
  disabled,
  disabledHint,
}: LocationSharePanelProps) {
  const initialSaved = useMemo(() => readSavedStartPoint(), []);
  const [phase, setPhase] = useState<LocationSharePhase>('idle');
  const [startingMode, setStartingMode] = useState<'start' | 'join'>('start');
  const [session, setSession] = useState<ShareSession>(() => createInitialSession(initialSaved));
  const [hasCustomStart, setHasCustomStart] = useState<boolean>(() => Boolean(initialSaved));
  const [selfLabel, setSelfLabel] = useState<string>(() => initialSaved?.label ?? '');
  const [speedMps, setSpeedMps] = useState<number>(() => readSavedSpeed());
  const [view, setView] = useState<MapView>(() => ({
    lng: initialSaved?.longitude ?? DEFAULT_CENTER.lng,
    lat: initialSaved?.latitude ?? DEFAULT_CENTER.lat,
    zoom: DEFAULT_ZOOM,
  }));
  const [followTarget, setFollowTarget] = useState<FollowTarget>('self');
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [waitingTargetUin, setWaitingTargetUin] = useState<number | null>(null);
  const [pickEnabled, setPickEnabled] = useState(false);
  const [showJoystick, setShowJoystick] = useState(false);
  const [joinExpired, setJoinExpired] = useState(false);
  const [cardWarning, setCardWarning] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [locating, setLocating] = useState(false);
  const [locateError, setLocateError] = useState<string | null>(null);
  const locateSeqRef = useRef(0);

  // 地点搜索（idle 选初始点 + active 选点时快速跳转共用）
  const [searchKeyword, setSearchKeyword] = useState('');
  const [suggestions, setSuggestions] = useState<ArkPlaceSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(-1);
  const searchSeqRef = useRef(0);

  // idle 态打开面板或收到新推送后自动静默探查房间状态（不再把「查房间」暴露为手动按钮）
  const [roomProbe, setRoomProbe] = useState<{
    loading: boolean;
    checked: boolean;
    checkedAt: number;
    active: boolean;
    members: RoomMemberSnapshot[];
  }>({ loading: false, checked: false, checkedAt: 0, active: false, members: [] });
  const probeSeqRef = useRef(0);
  const lastProbedEventTsRef = useRef(0);
  const mountedEventRef = useRef(event);
  const eventRef = useRef(event);
  eventRef.current = event;
  const skipNextIdleProbeRef = useRef(false);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  useEffect(
    () => () => {
      locateSeqRef.current += 1;
    },
    [],
  );

  const clearSearch = useCallback(() => {
    setSearchKeyword('');
    setSuggestions([]);
    setSearchError(null);
    setActiveSuggestionIndex(-1);
  }, []);

  const resetRoomProbe = useCallback((markEmptyChecked = false) => {
    probeSeqRef.current++;
    setRoomProbe({
      loading: false,
      checked: markEmptyChecked,
      checkedAt: markEmptyChecked ? Date.now() : 0,
      active: false,
      members: [],
    });
  }, []);

  const rootRef = useRef<HTMLDivElement>(null);
  useSurfaceRemovalFade(rootRef, { enabled: !collapsed });
  /** 摇杆当前方向（-1..1），`null` = 没在移动。 */
  const moveRef = useRef<{ x: number; y: number } | null>(null);
  const mapSizeRef = useRef<{ width: number; height: number }>({ width: 440, height: 260 });
  const addressCacheRef = useRef<Map<string, string | null>>(new Map());
  const autoFittedRef = useRef(false);
  const userMovedMapRef = useRef(false);
  /** 每轮上报后的「下一次该报」计时。 */
  const nextReportRef = useRef(0);
  const lastReportSentRef = useRef(0);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startingRef = useRef<symbol | null>(null);
  // 每轮共享独立持有请求状态。退出后忽略旧回包，速度和跟随切换不会重置网络节拍。
  const activeRef = useRef<{
    querying: boolean;
    reporting: boolean;
    nextQuery: number;
    refresh: boolean;
    lastQuery: number;
    startEvent: LocationSharePanelProps['event'];
    startEventTs: number;
  } | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const viewRef = useRef(view);
  viewRef.current = view;
  const followTargetRef = useRef(followTarget);
  followTargetRef.current = followTarget;
  const speedMpsRef = useRef(speedMps);
  speedMpsRef.current = speedMps;

  const updateSpeedMps = useCallback((next: number) => {
    const clamped = clampJoystickSpeed(next);
    speedMpsRef.current = clamped;
    setSpeedMps(clamped);
    saveSpeed(clamped);
  }, []);

  /** uin → 昵称 / 头像。成员表优先，自己单独覆盖。 */
  const memberInfoByUin = useMemo(() => {
    const map = new Map<number, MemberInfo>();
    for (const member of members ?? []) {
      const uin = Number(member.identityValue);
      if (Number.isSafeInteger(uin) && uin > 0) {
        map.set(uin, {
          name: member.displayName,
          avatarUrl: member.avatarUrl,
          uid: member.id,
        });
      }
    }
    map.set(selfUin, { name: selfName, avatarUrl: selfAvatarUrl ?? null, uid: selfUid });
    return map;
  }, [members, selfUin, selfName, selfAvatarUrl, selfUid]);

  /** 懒解析大概地址（按 ~11m 网格缓存，避免重复请求）。 */
  const resolveAddress = useCallback(
    async (longitude: number, latitude: number): Promise<string | null> => {
      if (!location) return null;
      const key = `${latitude.toFixed(4)},${longitude.toFixed(4)}`;
      if (addressCacheRef.current.has(key)) {
        return addressCacheRef.current.get(key) ?? null;
      }
      try {
        const resolved = await location.reverse(latitude, longitude);
        const text =
          composeLocationAddress(resolved.title, resolved.address) || resolved.region || null;
        addressCacheRef.current.set(key, text);
        return text;
      } catch {
        return null;
      }
    },
    [location],
  );

  // ─────────────────────────── 地点搜索 ───────────────────────────

  useEffect(() => {
    const seq = ++searchSeqRef.current;
    setSuggestions([]);
    setSearchError(null);
    setActiveSuggestionIndex(-1);
    setSearching(false);
    const keyword = searchKeyword.trim();
    if (!location || !keyword) return;
    const timer = setTimeout(() => {
      setSearching(true);
      const current = viewRef.current;
      location
        .suggest(keyword, { latitude: current.lat, longitude: current.lng })
        .then((rows) => {
          if (seq !== searchSeqRef.current) return;
          const valid = rows.filter(
            (row) => Number.isFinite(row.latitude) && Number.isFinite(row.longitude),
          );
          setSuggestions(valid);
          setActiveSuggestionIndex(valid.length > 0 ? 0 : -1);
        })
        .catch((error) => {
          if (seq !== searchSeqRef.current) return;
          setSuggestions([]);
          setSearchError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (seq === searchSeqRef.current) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      searchSeqRef.current++;
    };
  }, [searchKeyword, location]);

  // ─────────────────────────── 启动 / 停止 ───────────────────────────

  const stopTicking = useCallback(() => {
    if (tickRef.current !== null) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
  }, []);

  /** 上报一次（内部使用；会更新 session）。 */
  const doReport = useCallback(
    async (position: { longitude: number; latitude: number }) => {
      const run = activeRef.current;
      if (!run || run.reporting) return;
      run.reporting = true;
      const sentAt = Date.now();
      try {
        const reply = await client.account.locationShareReport.mutate({
          scene,
          peer,
          selfUin,
          expectedAccountConfigId,
          longitude: position.longitude,
          latitude: position.latitude,
        });
        if (activeRef.current !== run) return;
        lastReportSentRef.current = sentAt;
        nextReportRef.current =
          sentAt + Math.max(1, reply.interval || DEFAULT_INTERVAL_SECONDS) * 1000;
        setSession((current) => ({
          ...current,
          interval: reply.interval || DEFAULT_INTERVAL_SECONDS,
          lastReportAt: Date.now(),
          error: reply.ok ? null : reply.message || `上报失败（${reply.code}）`,
        }));
      } catch (error) {
        if (activeRef.current !== run) return;
        setSession((current) => ({
          ...current,
          error: error instanceof Error ? error.message : String(error),
        }));
      } finally {
        run.reporting = false;
      }
    },
    [scene, peer, selfUin, expectedAccountConfigId],
  );

  /** 拉一次成员坐标。 */
  const doQuery = useCallback(async () => {
    const run = activeRef.current;
    if (!run || run.querying) return;
    run.querying = true;
    const mode = run.refresh ? 1 : 0;
    run.refresh = false;
    run.lastQuery = Date.now();
    run.nextQuery = run.lastQuery + DEFAULT_QUERY_SECONDS * 1000;
    try {
      const room = await client.account.locationShareQuery.query({
        scene,
        peer,
        selfUin,
        expectedAccountConfigId,
        mode,
      });
      if (activeRef.current !== run) return;
      if (room.code === 10102) {
        run.refresh = false;
        run.nextQuery = Date.now() + DEFAULT_QUERY_SECONDS * 1000;
        return;
      }
      if (room.ok === false) throw Error(room.message || `查询失败（${room.code}）`);
      run.nextQuery = run.lastQuery + Math.max(1, room.interval || DEFAULT_QUERY_SECONDS) * 1000;
      setSession((current) => ({
        ...current,
        status: room.status,
        members: room.members,
      }));
      // 若正在跟随某个其他成员，同步视角到其最新位置。
      const target = followTargetRef.current;
      if (typeof target === 'number') {
        const hit = room.members.find((m) => m.uin === target && hasValidCoords(m));
        if (hit) {
          setView((v) => ({ ...v, lng: hit.longitude, lat: hit.latitude }));
        }
      }
      // 房间已结束（停上报超时）→ 回到 idle，别让用户以为还在共享。
      if (room.status === 2 && phaseRef.current === 'active') {
        startingRef.current = null;
        activeRef.current = null;
        stopTicking();
        skipNextIdleProbeRef.current = true;
        setJoinExpired(true);
        setCardWarning(null);
        resetRoomProbe(true);
        clearSearch();
        setShowJoystick(false);
        setPickEnabled(false);
        setSelectedMemberId(null);
        setWaitingTargetUin(null);
        setPhase('idle');
      }
    } catch (error) {
      if (activeRef.current !== run) return;
      setSession((current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      run.querying = false;
    }
  }, [scene, peer, selfUin, expectedAccountConfigId, stopTicking, resetRoomProbe, clearSearch]);

  /** 后台静默探查当前房间状态，用于自动决定主按钮为「开始共享」还是「加入位置共享」。 */
  const probeRoomSilently = useCallback(() => {
    if (disabledRef.current || collapsedRef.current || phaseRef.current !== 'idle') return;
    const seq = ++probeSeqRef.current;
    const startedAt = Date.now();
    setRoomProbe((prev) => ({ ...prev, loading: true }));
    void client.account.locationShareQuery
      .query({
        scene,
        peer,
        selfUin,
        expectedAccountConfigId,
        mode: 1,
      })
      .then((room) => {
        if (seq !== probeSeqRef.current || phaseRef.current !== 'idle') return;
        if (!room || room.code === 10102 || room.ok === false) {
          setRoomProbe((prev) => ({ ...prev, loading: false }));
          return;
        }
        const membersList = Array.isArray(room.members) ? room.members : [];
        const isRoomActive = room.status === 1 && membersList.length > 0;
        if (isRoomActive) setJoinExpired(false);
        setRoomProbe({
          loading: false,
          checked: true,
          checkedAt: startedAt,
          active: isRoomActive,
          members: isRoomActive ? membersList : [],
        });
      })
      .catch(() => {
        if (seq !== probeSeqRef.current) return;
        setRoomProbe((prev) => ({ ...prev, loading: false }));
      });
  }, [scene, peer, selfUin, expectedAccountConfigId]);

  // 面板在 idle 态展开时自动静默探查一次；刚主动停止/结束回 idle 时跳过首轮避免重复查询或撞残留。
  useEffect(() => {
    if (disabled || collapsed || phase !== 'idle') return;
    if (skipNextIdleProbeRef.current) {
      skipNextIdleProbeRef.current = false;
      return;
    }
    probeRoomSilently();
  }, [disabled, collapsed, phase, probeRoomSilently]);

  /**
   * 心跳循环。
   *
   * 用单个 100ms 的 tick 同时驱动「摇杆移动」与「按服务端间隔上报 / 定期查询」：
   * 两个独立定时器会让「摇杆停下但心跳还在跑」这类状态很难对齐。
   * 速度经 `speedMpsRef` 读取，拖动无极滑条时不会重置定时器。
   */
  const startTicking = useCallback(() => {
    stopTicking();

    tickRef.current = setInterval(() => {
      const run = activeRef.current;
      if (!run || phaseRef.current !== 'active') return;
      const now = Date.now();
      const current = sessionRef.current;

      // ① 摇杆位移：按无极速度（米/秒）换算经纬度增量。
      const move = moveRef.current;
      if (move && (move.x !== 0 || move.y !== 0)) {
        const seconds = JOYSTICK_TICK_MS / 1000;
        const meters = speedMpsRef.current * seconds;
        // 屏幕 y 向下为正，地理上「向上」= 北。
        const next = offsetLatLng(
          current.self.latitude,
          current.self.longitude,
          -move.y * meters,
          move.x * meters,
        );
        setSession((prev) => ({ ...prev, self: next }));
        if (followTargetRef.current === 'self') {
          setView((v) => ({ ...v, lng: next.longitude, lat: next.latitude }));
        }
      }

      // ② 上报：到点才发，且摇杆移动时也不高于 REPORT_THROTTLE_MS。
      const intervalMs = Math.max(1000, current.interval * 1000);
      if (
        !run.reporting &&
        now >= nextReportRef.current &&
        now - lastReportSentRef.current >= REPORT_THROTTLE_MS
      ) {
        nextReportRef.current = now + intervalMs;
        const position = sessionRef.current.self;
        void doReport(position);
      }

      if (!run.querying && (now >= run.nextQuery || (run.refresh && now - run.lastQuery >= 1000))) {
        void doQuery();
      }
    }, JOYSTICK_TICK_MS);
  }, [doReport, doQuery, stopTicking]);

  useEffect(() => {
    if (phase !== 'active') return;
    startTicking();
    return stopTicking;
  }, [phase, startTicking, stopTicking]);

  // 浮层展开且处于共享中时，每秒刷新一次相对时间展示（如「3s 前上报」「15 秒前更新」）。
  useEffect(() => {
    if (phase !== 'active' || collapsed) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [phase, collapsed]);

  // 浮层收起时停止盲目摇杆位移并退出选点态。
  useEffect(() => {
    if (!collapsed) return;
    moveRef.current = null;
    setPickEnabled(false);
    clearSearch();
  }, [collapsed, clearSearch]);

  // 共享进行中退出选点模式时清空地点搜索，避免下次再开或退回 idle 冒出陈旧词条。
  useEffect(() => {
    if (phase === 'active' && !pickEnabled) {
      clearSearch();
    }
  }, [phase, pickEnabled, clearSearch]);

  const leave = useCallback(
    async (position: ShareSession['self']) => {
      try {
        const result = await client.account.locationShareStop.mutate({
          scene,
          peer,
          selfUin,
          expectedAccountConfigId,
          ...position,
        });
        if (!result.ok) throw Error(result.message || String(result.code));
      } catch (error) {
        if (!activeRef.current && !startingRef.current)
          setSession((current) => ({
            ...current,
            error: `已停止上报，退出未确认：${String(error)}`,
          }));
      }
    },
    [scene, peer, selfUin, expectedAccountConfigId],
  );

  const finish = useCallback(
    (notify: boolean) => {
      startingRef.current = null;
      stopTicking();
      moveRef.current = null;
      if (!activeRef.current) return;
      activeRef.current = null;
      if (notify) void leave(sessionRef.current.self);
    },
    [stopTicking, leave],
  );

  useEffect(() => {
    if (!event) return;
    const eventTime = event.receivedAt ?? event.timestampMs;
    if (activeRef.current) {
      if (
        event === activeRef.current.startEvent ||
        event.timestampMs < activeRef.current.startEventTs
      ) {
        return;
      }
      if (event.operation === 4 || (event.operation === 3 && event.operatorUin === selfUin)) {
        finish(false);
        skipNextIdleProbeRef.current = true;
        setJoinExpired(true);
        setCardWarning(null);
        resetRoomProbe(true);
        clearSearch();
        setShowJoystick(false);
        setPickEnabled(false);
        setSelectedMemberId(null);
        setWaitingTargetUin(null);
        setPhase('idle');
      } else {
        activeRef.current.refresh = true;
      }
      return;
    }
    if (mountedEventRef.current === event) {
      mountedEventRef.current = undefined;
      lastProbedEventTsRef.current = Math.max(lastProbedEventTsRef.current, eventTime);
      return;
    }
    mountedEventRef.current = undefined;
    if (event.operation === 4) {
      setJoinExpired(true);
      resetRoomProbe(true);
      return;
    }
    // idle 态收到更新的房间推送时重置过期标记，并在有更新事件时静默刷新房间成员。
    if (event.operation !== 3 && event.operatorUin !== selfUin) {
      setJoinExpired(false);
    }
    if (eventTime > lastProbedEventTsRef.current) {
      lastProbedEventTsRef.current = eventTime;
      setRoomProbe((prev) => {
        if (prev.loading || (prev.checked && eventTime > prev.checkedAt)) {
          queueMicrotask(() => probeRoomSilently());
        }
        return prev;
      });
    }
  }, [event, selfUin, finish, resetRoomProbe, clearSearch, probeRoomSilently]);

  // 关闭面板或切换目标时，迟到的建房回执不能再触发通知卡或新心跳。
  useLayoutEffect(() => {
    const close = () => finish(true);
    window.addEventListener('pagehide', close);
    return () => {
      window.removeEventListener('pagehide', close);
      close();
    };
  }, [finish]);

  const handleStart = useCallback(
    async (join = false) => {
      if (disabled || startingRef.current || phaseRef.current !== 'idle') return;
      const request = Symbol();
      startingRef.current = request;
      // 取消在途静默探查并同步清除 loading，避免建房失败退回 idle 后顶部永久转圈。
      probeSeqRef.current++;
      setRoomProbe((prev) => (prev.loading ? { ...prev, loading: false } : prev));
      setCardWarning(null);
      setStartingMode(join ? 'join' : 'start');
      setPhase('starting');
      setSession((current) => ({ ...current, error: null }));
      const start = sessionRef.current.self;
      try {
        let actualJoin = join;
        let reply = await client.account.locationShareStart.mutate({
          scene,
          peer,
          selfUin,
          expectedAccountConfigId,
          join: actualJoin,
          longitude: start.longitude,
          latitude: start.latitude,
        });
        if (startingRef.current !== request) {
          if (reply.ok) void leave(start);
          return;
        }
        // 对齐官方 Android LocationShareViewModel 兜底：进房遇到 10100（房间已关闭）时，
        // 先作废旧房态快照；聊天主入口自动转建房，历史共享卡片入口提示已结束并切换为「开始共享」。
        if (!reply.ok && actualJoin && reply.code === ROOM_CLOSED_CODE) {
          setRoomProbe({
            loading: false,
            checked: true,
            checkedAt: Date.now(),
            active: false,
            members: [],
          });
          if (entryMode !== 'join') {
            actualJoin = false;
            setStartingMode('start');
            reply = await client.account.locationShareStart.mutate({
              scene,
              peer,
              selfUin,
              expectedAccountConfigId,
              join: false,
              longitude: start.longitude,
              latitude: start.latitude,
            });
            if (startingRef.current !== request) {
              if (reply.ok) void leave(start);
              return;
            }
          } else {
            skipNextIdleProbeRef.current = true;
            setJoinExpired(true);
            setSession((current) => ({
              ...current,
              error: '该位置共享已结束，可点击下方按钮重新开始共享',
            }));
            setPhase('idle');
            return;
          }
        }
        if (!reply.ok) {
          skipNextIdleProbeRef.current = true;
          setSession((current) => ({
            ...current,
            error: reply.message || `${actualJoin ? '加入' : '发起'}失败（${reply.code}）`,
          }));
          setPhase('idle');
          return;
        }
        const run = {
          querying: false,
          reporting: false,
          nextQuery: 0,
          lastQuery: 0,
          refresh: true,
          startEvent: eventRef.current,
          startEventTs: eventRef.current?.timestampMs ?? 0,
        };
        activeRef.current = run;
        startingRef.current = null;
        autoFittedRef.current = false;
        userMovedMapRef.current = false;
        setJoinExpired(false);
        resetRoomProbe();
        setFollowTarget('self');
        setSelectedMemberId(null);
        setWaitingTargetUin(null);
        setPickEnabled(false);
        clearSearch();
        setSession((current) => ({
          ...createInitialSession(null),
          self: current.self,
        }));
        setPhase('active');
        nextReportRef.current = 0;
        lastReportSentRef.current = 0;
        setView((v) => ({ ...v, lng: start.longitude, lat: start.latitude }));
        // 发起方补发「发起了位置共享」通知卡；失败不影响已建立的房间，使用独立告警不被后续上报清空。
        if (!actualJoin && reply.sendCard !== false && onSendCard) {
          try {
            await onSendCard();
          } catch (cardError) {
            if (activeRef.current === run) {
              const reason = cardError instanceof Error ? cardError.message : String(cardError);
              setCardWarning(`已开始共享，但通知卡片发送失败（对方可能收不到提醒）：${reason}`);
            }
          }
        }
      } catch (error) {
        if (startingRef.current !== request) return;
        skipNextIdleProbeRef.current = true;
        setSession((current) => ({
          ...current,
          error: error instanceof Error ? error.message : String(error),
        }));
        setPhase('idle');
      } finally {
        if (startingRef.current === request) startingRef.current = null;
      }
    },
    [
      disabled,
      scene,
      peer,
      selfUin,
      expectedAccountConfigId,
      entryMode,
      onSendCard,
      leave,
      resetRoomProbe,
      clearSearch,
    ],
  );

  const handleStop = useCallback(() => {
    finish(true);
    skipNextIdleProbeRef.current = true;
    setJoinExpired(true);
    setCardWarning(null);
    resetRoomProbe(true);
    clearSearch();
    setPhase('idle');
    setShowJoystick(false);
    setPickEnabled(false);
    setSelectedMemberId(null);
    setWaitingTargetUin(null);
  }, [finish, resetRoomProbe, clearSearch]);

  useEffect(() => {
    if (!stopRef) return;
    stopRef.current = handleStop;
    return () => {
      if (stopRef.current === handleStop) stopRef.current = null;
    };
  }, [stopRef, handleStop]);

  // ─────────────────────────── 成员与地图数据 ───────────────────────────

  const active = phase === 'active';

  /** 参与成员完整列表（含尚未上报坐标的等待成员）。 */
  const participants: ParticipantRow[] = useMemo(() => {
    const nowSec = nowMs / 1000;
    const selfPos = session.self;
    const selfRow: ParticipantRow = {
      id: 'self',
      uin: selfUin,
      name: selfName,
      avatarUrl: selfAvatarUrl ?? null,
      seed: selfUid ?? String(selfUin),
      isSelf: true,
      hasCoords: true,
      longitude: selfPos.longitude,
      latitude: selfPos.latitude,
      stale: false,
      distanceLabel: null,
    };
    const others: ParticipantRow[] = [];
    const seen = new Set<number>([selfUin]);
    for (const member of session.members) {
      if (!member.uin || seen.has(member.uin)) continue;
      seen.add(member.uin);
      const info = memberInfoByUin.get(member.uin);
      const positioned = hasValidCoords(member);
      const ageSeconds = member.reportedAt ? Math.max(0, nowSec - member.reportedAt) : undefined;
      const dist = positioned ? distanceMeters(selfPos, member) : null;
      others.push({
        id: String(member.uin),
        uin: member.uin,
        name: info?.name ?? String(member.uin),
        avatarUrl: info?.avatarUrl ?? null,
        seed: info?.uid ?? String(member.uin),
        isSelf: false,
        hasCoords: positioned,
        longitude: member.longitude,
        latitude: member.latitude,
        ageSeconds,
        stale: positioned && (ageSeconds ?? 0) > 60,
        distanceLabel: dist !== null ? formatDistance(dist) : null,
      });
    }
    // 已定位成员排前，尚未上报坐标的等待成员排后。
    others.sort((a, b) => Number(b.hasCoords) - Number(a.hasCoords));
    return [selfRow, ...others];
  }, [
    session.members,
    session.self,
    selfUin,
    selfName,
    selfAvatarUrl,
    selfUid,
    memberInfoByUin,
    nowMs,
  ]);

  useEffect(() => {
    onActiveChange?.({ active, memberCount: active ? participants.length : 0 });
  }, [active, participants.length, onActiveChange]);

  useEffect(() => {
    if (!roomProbe.checked || roomProbe.loading) return;
    onRoomProbeChange?.({
      checkedAt: roomProbe.checkedAt,
      active: roomProbe.active,
      memberCount: roomProbe.active ? roomProbe.members.length : 0,
      memberUins: roomProbe.active ? roomProbe.members.map((m) => m.uin) : [],
    });
  }, [roomProbe, onRoomProbeChange]);

  /** 地图标记：仅画有有效坐标的成员（idle 态同时画自己选的起点 + 探查到的房间成员）。 */
  const mapMembers: MapMember[] = useMemo(() => {
    const result: MapMember[] = [];
    const sourceMembers = active ? participants : [];
    if (active) {
      for (const p of sourceMembers) {
        if (!p.hasCoords) continue;
        result.push({
          id: p.id,
          name: p.name,
          avatarUrl: p.avatarUrl,
          seed: p.seed,
          longitude: p.longitude,
          latitude: p.latitude,
          isSelf: p.isSelf,
          ageSeconds: p.ageSeconds,
          addressHint: p.isSelf ? selfLabel || null : null,
        });
      }
      return result;
    }

    // idle 态：画自己当前预选起点，以及手动探查到的房间成员。
    const nowSec = Date.now() / 1000;
    for (const member of roomProbe.members) {
      if (member.uin === selfUin || !hasValidCoords(member)) continue;
      const info = memberInfoByUin.get(member.uin);
      result.push({
        id: String(member.uin),
        name: info?.name ?? String(member.uin),
        avatarUrl: info?.avatarUrl ?? null,
        seed: info?.uid ?? String(member.uin),
        longitude: member.longitude,
        latitude: member.latitude,
        ageSeconds: member.reportedAt ? Math.max(0, nowSec - member.reportedAt) : undefined,
      });
    }
    result.push({
      id: 'self',
      name: selfName,
      avatarUrl: selfAvatarUrl ?? null,
      seed: selfUid ?? String(selfUin),
      longitude: session.self.longitude,
      latitude: session.self.latitude,
      isSelf: true,
      addressHint: selfLabel || null,
    });
    return result;
  }, [
    active,
    participants,
    roomProbe.members,
    selfUin,
    memberInfoByUin,
    selfName,
    selfAvatarUrl,
    selfUid,
    session.self,
    selfLabel,
  ]);

  // 首次加入/开启共享拿到其他成员坐标后，自动把全部有坐标的成员收进视野。
  useEffect(() => {
    if (!active || autoFittedRef.current || userMovedMapRef.current) return;
    const positioned = participants.filter((p) => p.hasCoords);
    const hasPositionedOther = positioned.some((p) => !p.isSelf);
    if (!hasPositionedOther) return;
    const fitted = fitView(
      positioned.map((m) => ({ longitude: m.longitude, latitude: m.latitude })),
      mapSizeRef.current,
    );
    if (fitted) {
      autoFittedRef.current = true;
      setFollowTarget(null);
      setView(fitted);
    }
  }, [active, participants]);

  // ─────────────────────────── 交互 ───────────────────────────

  const applySelfPoint = useCallback(
    (longitude: number, latitude: number, explicitLabel?: string, recenter = false) => {
      setLocateError(null);
      const nextSelf = { longitude, latitude };
      // 同步更新引用，避免地址解析先于下一次渲染完成时误判位置已经变化。
      sessionRef.current = { ...sessionRef.current, self: nextSelf };
      setSession((current) => ({ ...current, self: nextSelf }));
      setHasCustomStart(true);
      if (explicitLabel !== undefined) {
        setSelfLabel(explicitLabel);
        saveStartPoint({ longitude, latitude, label: explicitLabel });
      } else {
        setSelfLabel('');
        saveStartPoint({ longitude, latitude });
        void resolveAddress(longitude, latitude).then((label) => {
          if (!label) return;
          // 仅在坐标仍是刚点的位置时回填标签。
          const cur = sessionRef.current.self;
          if (
            Math.abs(cur.longitude - longitude) < 1e-5 &&
            Math.abs(cur.latitude - latitude) < 1e-5
          ) {
            setSelfLabel(label);
            saveStartPoint({ longitude, latitude, label });
          }
        });
      }
      if (recenter) {
        setView((v) => ({
          lng: longitude,
          lat: latitude,
          zoom: Math.max(v.zoom, 15),
        }));
      }
      if (phaseRef.current === 'active') {
        lastReportSentRef.current = 0;
        nextReportRef.current = 0;
      }
    },
    [resolveAddress],
  );

  /** 显式点击按钮后获取设备当前位置，更新自己的坐标并立即上报。 */
  const locateCurrentPosition = useCallback(async () => {
    if (disabled || locating) return;
    const seq = ++locateSeqRef.current;
    setLocating(true);
    setLocateError(null);
    try {
      const located = await getDeviceLocation();
      if (seq !== locateSeqRef.current) return;
      applySelfPoint(located.gcj02.longitude, located.gcj02.latitude, undefined, true);
      if (phaseRef.current === 'active') {
        setPickEnabled(false);
        setFollowTarget('self');
        setSelectedMemberId('self');
        setWaitingTargetUin(null);
      }
    } catch (error) {
      if (seq === locateSeqRef.current) setLocateError(geolocationErrorMessage(error));
    } finally {
      if (seq === locateSeqRef.current) setLocating(false);
    }
  }, [disabled, locating, applySelfPoint]);

  const handleJoystickMove = useCallback((dx: number, dy: number) => {
    moveRef.current = dx === 0 && dy === 0 ? null : { x: dx, y: dy };
    if (dx !== 0 || dy !== 0) {
      setSelfLabel('');
    }
  }, []);

  const handleMapPick = useCallback(
    (longitude: number, latitude: number) => {
      applySelfPoint(longitude, latitude, undefined, false);
      if (phaseRef.current === 'active') {
        setPickEnabled(false);
      }
    },
    [applySelfPoint],
  );

  const handleSelectSuggestion = useCallback(
    (suggestion: ArkPlaceSuggestion) => {
      const label =
        composeLocationAddress(suggestion.title, suggestion.address) || suggestion.region;
      applySelfPoint(suggestion.longitude, suggestion.latitude, label, true);
      setSearchKeyword('');
      setSuggestions([]);
      setActiveSuggestionIndex(-1);
      if (phaseRef.current === 'active') {
        setPickEnabled(false);
        setFollowTarget('self');
      }
    },
    [applySelfPoint],
  );

  /** 「看全部」：把所有有坐标的标记收进视野，并同步取消跟随。 */
  const handleFitAll = useCallback(() => {
    userMovedMapRef.current = true;
    setFollowTarget(null);
    const fitted = fitView(
      mapMembers.map((m) => ({ longitude: m.longitude, latitude: m.latitude })),
      mapSizeRef.current,
    );
    if (fitted) setView(fitted);
  }, [mapMembers]);

  /** 「回到我」。 */
  const handleRecenterSelf = useCallback(() => {
    setPickEnabled(false);
    setFollowTarget('self');
    setSelectedMemberId('self');
    setWaitingTargetUin(null);
    setView((v) => ({
      ...v,
      lng: sessionRef.current.self.longitude,
      lat: sessionRef.current.self.latitude,
    }));
  }, []);

  /** 点击参与成员列表中的某人：定位并跟随，或提示等待上报。 */
  const handleSelectParticipant = useCallback((participant: ParticipantRow) => {
    if (!participant.hasCoords) {
      setSelectedMemberId(null);
      setWaitingTargetUin(participant.uin);
      return;
    }
    setWaitingTargetUin(null);
    setPickEnabled(false);
    setSelectedMemberId(participant.id);
    setFollowTarget(participant.isSelf ? 'self' : participant.uin);
    setView((v) => ({
      lng: participant.longitude,
      lat: participant.latitude,
      zoom: Math.max(v.zoom, 15),
    }));
  }, []);

  /** 等待上报的成员拿到坐标或离开房间后，提示自动消失。 */
  const waitingHint = useMemo(() => {
    if (waitingTargetUin === null) return null;
    const hit = participants.find((p) => p.uin === waitingTargetUin);
    if (!hit || hit.hasCoords) return null;
    return `正在等待 ${hit.name} 上报位置…`;
  }, [waitingTargetUin, participants]);

  /** 点击地图上的成员详情卡里的「跟随 / 取消跟随」。 */
  const handleFollowMapMember = useCallback((member: MapMember) => {
    if (member.isSelf) {
      setFollowTarget((cur) => (cur === 'self' ? null : 'self'));
      setView((v) => ({ ...v, lng: member.longitude, lat: member.latitude }));
      return;
    }
    const uin = Number(member.id);
    if (!Number.isSafeInteger(uin)) return;
    setFollowTarget((cur) => (cur === uin ? null : uin));
    setView((v) => ({ ...v, lng: member.longitude, lat: member.latitude }));
  }, []);

  // ─────────────────────────── idle 房间状态摘要 ───────────────────────────

  const eventOperator = event ? memberInfoByUin.get(event.operatorUin) : undefined;
  const eventTime = event ? (event.receivedAt ?? event.timestampMs) : 0;
  // 权威探查已确认房态后，不再让更早的缓存推送覆盖当前结果。
  const eventFresh = Boolean(event && (!roomProbe.checked || eventTime > roomProbe.checkedAt));
  const eventIsActiveInvite = Boolean(
    !joinExpired &&
      eventFresh &&
      event &&
      event.operation !== 3 &&
      event.operation !== 4 &&
      event.operatorUin !== selfUin,
  );
  const hasProbedMembers = roomProbe.active && roomProbe.members.length > 0;
  const idleHasLiveRoom = eventIsActiveInvite || roomProbe.active;
  const primaryWillJoin =
    !joinExpired && (idleHasLiveRoom || (entryMode === 'join' && !roomProbe.checked));

  const idleRoomSummary = useMemo(() => {
    if (hasProbedMembers) {
      return '正在共享位置';
    }
    if (!joinExpired && eventFresh && event) {
      if (event.operation === 4) return '当前暂无进行中的位置共享';
      const who = eventOperator?.name ?? String(event.operatorUin);
      if (event.operation === 1) return `${who} 发起了位置共享`;
      if (event.operation === 2) return `${who} 加入了位置共享`;
      return `${who} 退出了位置共享`;
    }
    if (roomProbe.loading) {
      return '正在检查当前会话共享状态…';
    }
    if (roomProbe.checked && !roomProbe.active) {
      return '当前暂无进行中的位置共享';
    }
    return scene === 'group'
      ? '发起前可先搜地点或点地图选定初始位置'
      : '发起前可先选定初始位置再与对方共享';
  }, [hasProbedMembers, roomProbe, joinExpired, eventFresh, event, eventOperator, scene]);

  const speedInfo = useMemo(() => describeJoystickSpeed(speedMps), [speedMps]);
  const speedSliderValue = Math.round(speedToSlider(speedMps) * SPEED_SLIDER_STEPS);
  const speedSliderPercent = `${(speedSliderValue / SPEED_SLIDER_STEPS) * 100}%`;

  const followedMemberId =
    followTarget === 'self'
      ? 'self'
      : typeof followTarget === 'number'
        ? String(followTarget)
        : null;

  const renderPlaceSearch = (placeholder: string) =>
    location ? (
      <div className={cn('lbs-search-wrap')}>
        <div className={cn('lbs-search')}>
          <Search size={13} strokeWidth={2.1} />
          <input
            type="text"
            value={searchKeyword}
            placeholder={placeholder}
            spellCheck={false}
            disabled={disabled || phase === 'starting'}
            onChange={(e) => setSearchKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                if (suggestions.length === 0) return;
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                setActiveSuggestionIndex(
                  (cur) => (cur + step + suggestions.length) % suggestions.length,
                );
                return;
              }
              if (e.key === 'Enter') {
                if (e.nativeEvent.isComposing) return;
                e.preventDefault();
                const hit = suggestions[activeSuggestionIndex] ?? suggestions[0];
                if (hit) handleSelectSuggestion(hit);
                return;
              }
              if (e.key === 'Escape') {
                if (searchKeyword || suggestions.length > 0) {
                  e.stopPropagation();
                  setSearchKeyword('');
                  setSuggestions([]);
                  setActiveSuggestionIndex(-1);
                }
              }
            }}
          />
          {searching ? <Loader2 size={13} strokeWidth={2.4} className={cn('lbs-spin')} /> : null}
          {searchKeyword ? (
            <button
              type="button"
              className={cn('lbs-search-clear')}
              title="清空搜索"
              aria-label="清空搜索"
              onClick={() => {
                setSearchKeyword('');
                setSuggestions([]);
              }}
            >
              <X size={12} strokeWidth={2.4} />
            </button>
          ) : null}
        </div>
        {suggestions.length > 0 ? (
          <ul className={cn('lbs-suggest')} role="listbox" aria-label="地点搜索建议">
            {suggestions.map((suggestion, index) => (
              <li key={suggestion.id || `${suggestion.title}-${index}`}>
                <button
                  type="button"
                  className={cn('lbs-suggest-item', index === activeSuggestionIndex && 'is-active')}
                  onMouseEnter={() => setActiveSuggestionIndex(index)}
                  onClick={() => handleSelectSuggestion(suggestion)}
                >
                  <span className={cn('lbs-suggest-title')}>
                    <MapPin size={12} strokeWidth={2.1} />
                    {suggestion.title || suggestion.address}
                  </span>
                  <span className={cn('lbs-suggest-addr')}>
                    {suggestion.region}
                    {suggestion.address}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {searchError ? <span className={cn('lbs-search-err')}>{searchError}</span> : null}
      </div>
    ) : null;

  return (
    <div
      className={cn('lbs-panel', active && 'is-active', collapsed && 'is-collapsed')}
      hidden={collapsed}
      ref={(node) => {
        rootRef.current = node;
        if (panelRef) panelRef.current = node;
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && pickEnabled && active) {
          e.stopPropagation();
          setPickEnabled(false);
        }
      }}
    >
      <header className={cn('lbs-header')}>
        <button
          type="button"
          className={cn('lbs-back')}
          title={active ? '收起浮层（保持共享）' : '返回'}
          aria-label={active ? '收起浮层，保持位置共享' : '返回'}
          onClick={onClose}
        >
          {active ? (
            <ChevronDown size={16} strokeWidth={2.2} />
          ) : (
            <ArrowLeft size={16} strokeWidth={2} />
          )}
        </button>
        <div className={cn('lbs-title')}>
          <MapPin size={15} strokeWidth={2.2} />
          <strong>位置共享</strong>
          <span className={cn('lbs-subtitle')}>{conversationName}</span>
        </div>
        <span
          className={cn('lbs-count')}
          title={
            active
              ? `当前房间共 ${participants.length} 人`
              : roomProbe.active
                ? `当前房间共 ${roomProbe.members.length} 人正在共享`
                : '当前暂无共享成员'
          }
        >
          <Users size={13} strokeWidth={2} />
          <span className="weq-number weq-number-inherit">
            {active ? participants.length : roomProbe.active ? roomProbe.members.length : 0}
          </span>
        </span>
      </header>

      {!active ? (
        <div className={cn('lbs-idle')}>
          <div
            className={cn(
              'lbs-room-status',
              idleHasLiveRoom && 'is-live',
              hasProbedMembers && 'has-members',
            )}
          >
            {hasProbedMembers ? (
              <>
                <span className={cn('lbs-room-status-head')}>
                  <span className={cn('lbs-room-status-dot', 'is-live')} aria-hidden />
                  <span className={cn('lbs-room-status-text')}>{idleRoomSummary}</span>
                  {roomProbe.loading ? (
                    <Loader2
                      size={12}
                      strokeWidth={2.2}
                      className={cn('lbs-spin', 'lbs-room-status-spin')}
                    />
                  ) : null}
                </span>
                <div className={cn('lbs-idle-members')} aria-label="当前房间成员">
                  {roomProbe.members.map((m) => {
                    const info = memberInfoByUin.get(m.uin);
                    const name = info?.name ?? String(m.uin);
                    const positioned = hasValidCoords(m);
                    const content = (
                      <>
                        <span className={cn('lbs-idle-member-avatar')}>
                          <Avatar
                            name={name}
                            avatarUrl={info?.avatarUrl ?? null}
                            seed={info?.uid ?? String(m.uin)}
                          />
                        </span>
                        <span className={cn('lbs-idle-member-name')}>{name}</span>
                      </>
                    );
                    return positioned ? (
                      <button
                        key={m.uin}
                        type="button"
                        className={cn('lbs-idle-member-pill')}
                        title={`在预览地图上查看 ${name} 的位置`}
                        onClick={() =>
                          setView((v) => ({
                            lng: m.longitude,
                            lat: m.latitude,
                            zoom: Math.max(v.zoom, 15),
                          }))
                        }
                      >
                        {content}
                      </button>
                    ) : (
                      <span key={m.uin} className={cn('lbs-idle-member-pill')}>
                        {content}
                      </span>
                    );
                  })}
                </div>
              </>
            ) : (
              <>
                <span
                  className={cn('lbs-room-status-dot', idleHasLiveRoom && 'is-live')}
                  aria-hidden
                />
                <span className={cn('lbs-room-status-text')}>{idleRoomSummary}</span>
                {roomProbe.loading ? (
                  <Loader2
                    size={12}
                    strokeWidth={2.2}
                    className={cn('lbs-spin', 'lbs-room-status-spin')}
                  />
                ) : null}
              </>
            )}
          </div>

          {renderPlaceSearch('搜索起始地点（支持地名、街道、小区）')}

          <div className={cn('lbs-idle-map-wrap')}>
            <LocationShareMap
              view={view}
              onViewChange={(next) => setView(next)}
              members={mapMembers}
              selfPosition={session.self}
              onPick={handleMapPick}
              pickEnabled
              pickHint="点击地图选定初始位置"
              onSizeChange={(sz) => {
                if (sz.width > 0 && sz.height > 0) mapSizeRef.current = sz;
              }}
            />
          </div>

          <div className={cn('lbs-start-point', !hasCustomStart && 'is-default')}>
            <MapPin size={13} strokeWidth={2.2} />
            <span className={cn('lbs-start-point-text')}>
              {hasCustomStart ? (
                <>
                  <strong>初始位置：</strong>
                  {selfLabel ||
                    `${session.self.latitude.toFixed(5)}, ${session.self.longitude.toFixed(5)}`}
                </>
              ) : (
                '当前为默认起点（北京天安门），建议先搜地点、使用当前位置或点地图选初始位置'
              )}
            </span>
          </div>

          <div className={cn('lbs-idle-actions')}>
            <button
              type="button"
              className={cn('lbs-idle-locate')}
              disabled={disabled || phase === 'starting' || locating}
              title="使用当前设备位置作为初始位置"
              onClick={() => void locateCurrentPosition()}
            >
              {locating ? (
                <Loader2 size={13} strokeWidth={2.4} className={cn('lbs-spin')} />
              ) : (
                <Navigation size={13} strokeWidth={2.2} />
              )}
              <span>{locating ? '定位中…' : '使用当前位置'}</span>
            </button>
            <button
              type="button"
              className={cn('lbs-primary', primaryWillJoin && 'is-join')}
              disabled={disabled || phase === 'starting'}
              title={disabled ? disabledHint : primaryWillJoin ? '加入位置共享' : '开始共享'}
              onClick={() => void handleStart(primaryWillJoin)}
            >
              <Play size={14} strokeWidth={2.4} />
              {phase === 'starting'
                ? startingMode === 'join'
                  ? '加入中…'
                  : '发起中…'
                : primaryWillJoin
                  ? '加入位置共享'
                  : '开始共享'}
            </button>
          </div>
          {cardWarning ? (
            <div className={cn('lbs-card-warning')} role="alert">
              <span>{cardWarning}</span>
              <button
                type="button"
                className={cn('lbs-card-warning-close')}
                title="关闭提示"
                aria-label="关闭卡片发送失败提示"
                onClick={() => setCardWarning(null)}
              >
                <X size={12} strokeWidth={2.4} />
              </button>
            </div>
          ) : null}
          {locateError ? (
            <span className={cn('lbs-error')} role="alert">
              {locateError}
            </span>
          ) : null}
          {session.error ? <span className={cn('lbs-error')}>{session.error}</span> : null}
          {disabled && disabledHint ? <span className={cn('lbs-hint')}>{disabledHint}</span> : null}
        </div>
      ) : (
        <>
          {pickEnabled ? renderPlaceSearch('搜地点直接移动到该处，或在下方地图点击落点') : null}

          <div className={cn('lbs-map-wrap')}>
            <LocationShareMap
              view={view}
              onViewChange={(next) => {
                const prev = viewRef.current;
                const centerMoved =
                  Math.abs(next.lng - prev.lng) > 1e-7 || Math.abs(next.lat - prev.lat) > 1e-7;
                setView(next);
                userMovedMapRef.current = true;
                // 仅在手动平移/光标锚点缩放改变了中心时取消跟随；点击 +/- 缩放按钮保持跟随当前目标。
                if (centerMoved) {
                  setFollowTarget(null);
                }
              }}
              members={mapMembers}
              selfPosition={session.self}
              selectedMemberId={selectedMemberId}
              followedMemberId={followedMemberId}
              onSelectMember={(member) => {
                setWaitingTargetUin(null);
                setSelectedMemberId(member ? member.id : null);
              }}
              onFollowMember={handleFollowMapMember}
              resolveAddress={resolveAddress}
              onPick={handleMapPick}
              pickEnabled={pickEnabled}
              pickHint="点击地图更新我的位置"
              onCancelPick={() => setPickEnabled(false)}
              onSizeChange={(sz) => {
                if (sz.width > 0 && sz.height > 0) mapSizeRef.current = sz;
              }}
            />
            <div className={cn('lbs-map-actions')} role="toolbar" aria-label="地图操作">
              <button
                type="button"
                className={cn('lbs-map-action', followTarget === 'self' && 'is-on')}
                title="回到我的位置并跟随"
                onClick={handleRecenterSelf}
              >
                <LocateFixed size={13} strokeWidth={2.2} />
                <span>回到我</span>
              </button>
              <button
                type="button"
                className={cn('lbs-map-action')}
                disabled={disabled || locating}
                title={locating ? '正在获取当前位置' : '使用设备当前位置'}
                onClick={() => void locateCurrentPosition()}
              >
                {locating ? (
                  <Loader2 size={13} strokeWidth={2.4} className={cn('lbs-spin')} />
                ) : (
                  <Navigation size={13} strokeWidth={2.2} />
                )}
                <span>{locating ? '定位中' : '当前位置'}</span>
              </button>
              <button
                type="button"
                className={cn('lbs-map-action')}
                title="将所有已定位成员收进视野"
                onClick={handleFitAll}
              >
                <Maximize2 size={13} strokeWidth={2.2} />
                <span>看全部</span>
              </button>
              <button
                type="button"
                className={cn('lbs-map-action', pickEnabled && 'is-on')}
                title={pickEnabled ? '取消选点' : '在地图上选点或搜索更新我的位置'}
                onClick={() => setPickEnabled((on) => !on)}
              >
                <Crosshair size={13} strokeWidth={2.2} />
                <span>{pickEnabled ? '取消选点' : '设位置'}</span>
              </button>
              <button
                type="button"
                className={cn('lbs-map-action', showJoystick && 'is-on')}
                title={showJoystick ? '收起模拟摇杆' : '展开虚拟摇杆模拟移动'}
                onClick={() => {
                  setShowJoystick((on) => {
                    if (on) moveRef.current = null;
                    return !on;
                  });
                }}
              >
                <Gamepad2 size={13} strokeWidth={2.2} />
                <span>摇杆</span>
              </button>
            </div>
          </div>

          <div className={cn('lbs-members-bar')} role="list" aria-label="参与位置共享的成员">
            {participants.map((p) => {
              const isSelected = selectedMemberId === p.id;
              const isFollowed =
                (p.isSelf && followTarget === 'self') || (!p.isSelf && followTarget === p.uin);
              return (
                <button
                  key={p.id}
                  type="button"
                  role="listitem"
                  className={cn(
                    'lbs-member-chip',
                    p.isSelf && 'is-self',
                    !p.hasCoords && 'is-waiting',
                    p.stale && 'is-stale',
                    (isSelected || isFollowed) && 'is-active',
                  )}
                  title={
                    p.isSelf
                      ? `${p.name}（我）— 点击定位`
                      : p.hasCoords
                        ? `${p.name} · ${p.distanceLabel ?? ''} · ${formatReportAge(p.ageSeconds)}`
                        : `${p.name} · 尚未上报位置`
                  }
                  onClick={() => handleSelectParticipant(p)}
                >
                  <span className={cn('lbs-member-chip-avatar')}>
                    <Avatar name={p.name} avatarUrl={p.avatarUrl} seed={p.seed} />
                    <span
                      className={cn(
                        'lbs-member-dot',
                        p.isSelf
                          ? 'is-self'
                          : !p.hasCoords
                            ? 'is-waiting'
                            : p.stale
                              ? 'is-stale'
                              : 'is-live',
                      )}
                      aria-hidden
                    />
                  </span>
                  <span className={cn('lbs-member-chip-info')}>
                    <span className={cn('lbs-member-chip-name')}>
                      {p.name}
                      {p.isSelf ? '（我）' : ''}
                    </span>
                    <span className={cn('lbs-member-chip-sub')}>
                      {p.isSelf
                        ? selfLabel || '我的位置'
                        : !p.hasCoords
                          ? '等待上报…'
                          : p.stale
                            ? '较久未更新'
                            : p.distanceLabel || '已定位'}
                    </span>
                  </span>
                </button>
              );
            })}
            {participants.length === 1 ? (
              <span className={cn('lbs-members-empty')}>等待他人加入共享…</span>
            ) : null}
          </div>

          {waitingHint ? <div className={cn('lbs-waiting-note')}>{waitingHint}</div> : null}

          {showJoystick ? (
            <div className={cn('lbs-controls')} data-no-swipe-back="">
              <LocationShareJoystick onMove={handleJoystickMove} disabled={!active} />
              <div className={cn('lbs-speed-control')}>
                <div className={cn('lbs-speed-head')}>
                  <span className={cn('lbs-speed-title')}>
                    <Gauge size={13} strokeWidth={2.1} />
                    <span>移动速度</span>
                  </span>
                  <span
                    className={cn('lbs-speed-readout')}
                    title={`${speedInfo.kmhText}（${speedInfo.mpsText}）`}
                  >
                    <NumericText>{speedInfo.kmhText}</NumericText>
                    <span className={cn('lbs-speed-tag')}>{speedInfo.label}</span>
                  </span>
                </div>
                <input
                  type="range"
                  className={cn('lbs-speed-slider')}
                  data-no-swipe-back=""
                  aria-label="移动速度"
                  aria-valuetext={`${speedInfo.kmhText}，${speedInfo.label}`}
                  min={0}
                  max={SPEED_SLIDER_STEPS}
                  step={1}
                  value={speedSliderValue}
                  style={
                    {
                      '--weq-range-fill': speedSliderPercent,
                      '--lbs-speed-progress': speedSliderPercent,
                    } as React.CSSProperties
                  }
                  onChange={(e) => {
                    const ratio = Number(e.target.value) / SPEED_SLIDER_STEPS;
                    updateSpeedMps(sliderToSpeed(ratio));
                  }}
                />
                <div className={cn('lbs-speed')} role="group" aria-label="快捷速度预设">
                  {JOYSTICK_SPEEDS.map((item) => {
                    const isMatch =
                      Math.abs(speedMps - item.metersPerSecond) / item.metersPerSecond < 0.08;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={cn('lbs-speed-chip', isMatch && 'is-on')}
                        title={`${item.label}（${(item.metersPerSecond * 3.6).toFixed(0)} km/h）`}
                        onClick={() => updateSpeedMps(item.metersPerSecond)}
                      >
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : null}

          <footer className={cn('lbs-footer')}>
            <span className={cn('lbs-status')}>
              <span className={cn('lbs-live-dot')} aria-hidden />
              {session.status === 2 ? '已结束' : '共享中'}
              <NumericText>
                {session.lastReportAt
                  ? `，${Math.max(0, Math.round((nowMs - session.lastReportAt) / 1000))}s 前上报`
                  : ''}
              </NumericText>
            </span>
            <div className={cn('lbs-footer-actions')}>
              {onClose ? (
                <button
                  type="button"
                  className={cn('lbs-collapse-btn')}
                  title="收起浮层，保持后台位置共享"
                  onClick={onClose}
                >
                  收起
                </button>
              ) : null}
              <button
                type="button"
                className={cn('lbs-stop')}
                title="停止共享"
                onClick={handleStop}
              >
                <Square size={11} strokeWidth={2.6} />
                停止共享
              </button>
            </div>
          </footer>
          {cardWarning ? (
            <div className={cn('lbs-card-warning')} role="alert">
              <span>{cardWarning}</span>
              <button
                type="button"
                className={cn('lbs-card-warning-close')}
                title="关闭提示"
                aria-label="关闭卡片发送失败提示"
                onClick={() => setCardWarning(null)}
              >
                <X size={12} strokeWidth={2.4} />
              </button>
            </div>
          ) : null}
          {locateError ? (
            <span className={cn('lbs-error')} role="alert">
              {locateError}
            </span>
          ) : null}
          {session.error ? <span className={cn('lbs-error')}>{session.error}</span> : null}
        </>
      )}
    </div>
  );
}
