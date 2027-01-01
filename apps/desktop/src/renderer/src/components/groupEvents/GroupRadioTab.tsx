/**
 * 群聊事件「电台」页签：双人电台播客脚本、云端 TTS（含 3 秒音色复刻）与浏览器双声调朗读无缝闭环。
 * - 纯本地 0 AI 串词 / AI 双人互动脚本双档切换；
 * - 两位主播角色名与声线配置（复用已配 TTS 及 3 秒音色复刻角色；无 TTS 时明确提示并自动启用浏览器双声调朗读）；
 * - 精致播放器：波形/电平动效、播放/暂停、倍速、拖动进度、当前发言主播高亮；
 * - 实时同步高亮滚动字幕：点击任意带锚点字幕直跳群内原消息；
 * - 导出音频文件、.lrc 与 .srt 同步字幕。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AudioLines,
  Download,
  FileText,
  Headphones,
  Loader2,
  MapPin,
  Mic,
  Pause,
  Play,
  Radio,
  RefreshCw,
  SkipBack,
  SkipForward,
  Sparkles,
  Volume2,
  WandSparkles,
} from 'lucide-react';
import type {
  GenerationMode,
  GroupEvent,
  GroupRadioScript,
  GroupRadioSynthesisResult,
  RadioScriptLine,
  RadioTtsOptionsResult,
  RadioVoiceSelection,
} from '@weq/service';
import { trpc } from '../../trpc/client';
import { cn } from '../../im-template/template/classNames';
import { EmptyState } from '../EmptyState';
import { useToastApi } from '../Toast.shared';
import { requestOpenSettings } from '../../lib/callSettingsBridge';
import type { ResolvedRange } from '../GroupEventsDialog.shared';
import {
  base64ToBlobUrl,
  base64ToUint8Array,
  formatRadioClock,
  mergeSegmentsToWavBlob,
  safeFileStem,
  triggerDownloadBlob,
  triggerDownloadText,
} from './radioAudioPlayer';

export interface GroupRadioTabProps {
  groupId: string;
  groupName: string;
  events: readonly GroupEvent[];
  filterRange: ResolvedRange;
  textConfigured: boolean;
  onLocateSource: (messageKey: string) => void;
  onGoTimeline: () => void;
  onCloseDialog: () => void;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;
const WAVE_BAR_KEYS = Array.from({ length: 22 }, (_, i) => `wave-bar-${i}`);

interface BrowserVoiceConfig {
  voiceUri: string;
  pitch: number;
}

/** 构造声线选项编码，便于单下拉清晰区分云端预置音色、3 秒音色复刻角色与浏览器朗读。 */
function encodeVoiceChoice(sel: RadioVoiceSelection): string {
  if (sel.providerId === 'browser') return 'browser';
  if (sel.personaId) return `clone:${sel.providerId ?? ''}:${sel.personaId}`;
  if (sel.providerId) return `tts:${sel.providerId}:${sel.voice ?? ''}`;
  return 'auto';
}

function decodeVoiceChoice(value: string): RadioVoiceSelection {
  if (value === 'browser') return { providerId: 'browser' };
  if (value.startsWith('clone:')) {
    const [, providerId, personaId] = value.split(':');
    return {
      ...(providerId ? { providerId } : {}),
      ...(personaId ? { personaId } : {}),
    };
  }
  if (value.startsWith('tts:')) {
    const first = value.indexOf(':');
    const second = value.indexOf(':', first + 1);
    const providerId = value.slice(first + 1, second);
    const voice = value.slice(second + 1);
    return {
      ...(providerId ? { providerId } : {}),
      ...(voice ? { voice } : {}),
    };
  }
  return {};
}

function pickDefaultBrowserVoices(voices: readonly SpeechSynthesisVoice[]): [string, string] {
  const zh = voices.filter((v) => /zh|cmn|yue/i.test(v.lang));
  const pool = zh.length > 0 ? zh : [...voices];
  const first = pool[0]?.voiceURI ?? '';
  const second = pool[1]?.voiceURI ?? first;
  return [first, second];
}

export function GroupRadioTab({
  groupId,
  groupName,
  events,
  filterRange,
  textConfigured,
  onLocateSource,
  onGoTimeline,
  onCloseDialog,
}: GroupRadioTabProps) {
  const toast = useToastApi();
  const [mode, setMode] = useState<GenerationMode>('local');
  const [hostAName, setHostAName] = useState('阿南');
  const [hostBName, setHostBName] = useState('小北');
  const [script, setScript] = useState<GroupRadioScript | null>(null);
  const [synthesis, setSynthesis] = useState<GroupRadioSynthesisResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 云端声线选择
  const [hostAVoice, setHostAVoice] = useState<RadioVoiceSelection>({});
  const [hostBVoice, setHostBVoice] = useState<RadioVoiceSelection>({});
  const [voiceInitialized, setVoiceInitialized] = useState(false);

  // 浏览器 SpeechSynthesis 双声调配置
  const [browserVoices, setBrowserVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [browserVoiceA, setBrowserVoiceA] = useState<BrowserVoiceConfig>({
    voiceUri: '',
    pitch: 0.94,
  });
  const [browserVoiceB, setBrowserVoiceB] = useState<BrowserVoiceConfig>({
    voiceUri: '',
    pitch: 1.14,
  });

  // 播放状态
  const [playing, setPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [activeLineIdx, setActiveLineIdx] = useState(0);
  const [waveTick, setWaveTick] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(
    () =>
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
  );
  const [exportingAudio, setExportingAudio] = useState(false);

  // 音频播放引用
  const singleAudioRef = useRef<HTMLAudioElement | null>(null);
  const singleAudioUrlRef = useRef<string | null>(null);
  const segmentUrlsRef = useRef<string[]>([]);
  const segmentIndexRef = useRef<number>(0);
  const speechSessionRef = useRef(0);
  const speechLineStartWallRef = useRef(0);
  const lineRefs = useRef<Map<number, HTMLLIElement>>(new Map());

  const ttsOptionsQuery = trpc.account.groupEvents.listRadioTtsOptions.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });
  const ttsOptions: RadioTtsOptionsResult | undefined = ttsOptionsQuery.data;
  const hasCloudTts = ttsOptions?.hasCloudTts === true;

  const generateMutation = trpc.account.groupEvents.generateRadioScript.useMutation();
  const synthesizeMutation = trpc.account.groupEvents.synthesizeRadio.useMutation();
  const generateRef = useRef(generateMutation.mutateAsync);
  generateRef.current = generateMutation.mutateAsync;

  // 读取浏览器本地语音列表
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const sync = () => {
      const list = window.speechSynthesis.getVoices();
      if (list.length === 0) return;
      setBrowserVoices(list);
      const [uriA, uriB] = pickDefaultBrowserVoices(list);
      setBrowserVoiceA((prev) => (prev.voiceUri ? prev : { ...prev, voiceUri: uriA }));
      setBrowserVoiceB((prev) => (prev.voiceUri ? prev : { ...prev, voiceUri: uriB }));
    };
    sync();
    window.speechSynthesis.addEventListener?.('voiceschanged', sync);
    return () => {
      window.speechSynthesis.removeEventListener?.('voiceschanged', sync);
    };
  }, []);

  // 初始化云端 TTS 默认声线（优先自动错开两位主播音色）
  useEffect(() => {
    if (!ttsOptions || voiceInitialized) return;
    setVoiceInitialized(true);
    if (!ttsOptions.hasCloudTts) {
      setHostAVoice({ providerId: 'browser' });
      setHostBVoice({ providerId: 'browser' });
      return;
    }
    const fixedProviders = ttsOptions.providers.filter((p) => p.supportsFixedVoice);
    const first = fixedProviders[0] ?? ttsOptions.providers[0];
    if (!first) return;
    const voiceA = first.defaultVoice || first.presetVoices[0]?.id || '';
    const altVoice = first.presetVoices.find((v) => v.id !== voiceA)?.id;
    const secondProvider = fixedProviders[1] ?? first;
    setHostAVoice({ providerId: first.id, voice: voiceA });
    setHostBVoice({
      providerId: secondProvider.id,
      voice:
        secondProvider.id === first.id
          ? (altVoice ?? voiceA)
          : secondProvider.defaultVoice || secondProvider.presetVoices[0]?.id || '',
    });
  }, [ttsOptions, voiceInitialized]);

  const activeLines: RadioScriptLine[] = useMemo(
    () => (synthesis?.lines?.length ? synthesis.lines : (script?.lines ?? [])),
    [synthesis, script],
  );
  const totalDurationMs = useMemo(
    () => synthesis?.totalDurationMs ?? script?.totalDurationMs ?? 0,
    [synthesis, script],
  );
  const activeLrc = synthesis?.lrc ?? script?.lrc ?? '';
  const activeSrt = synthesis?.srt ?? script?.srt ?? '';
  const isCloudAudioReady =
    synthesis?.engine === 'cloud-tts' &&
    Boolean(synthesis.audioBase64 || (synthesis.segments && synthesis.segments.length > 0));

  // 清理 ObjectURL 与语音播放
  const stopAllPlayback = useCallback(() => {
    speechSessionRef.current += 1;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* 忽略 */
      }
    }
    if (singleAudioRef.current) {
      singleAudioRef.current.pause();
    }
    setPlaying(false);
  }, []);

  const revokeAudioUrls = useCallback(() => {
    if (singleAudioUrlRef.current) {
      URL.revokeObjectURL(singleAudioUrlRef.current);
      singleAudioUrlRef.current = null;
    }
    for (const u of segmentUrlsRef.current) URL.revokeObjectURL(u);
    segmentUrlsRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      stopAllPlayback();
      revokeAudioUrls();
    };
  }, [stopAllPlayback, revokeAudioUrls]);

  // 跟踪系统减少动态效果偏好
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReducedMotion(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  // 监听播放波形动画（减少动态效果时保持静态电平，不启定时器）
  useEffect(() => {
    if (!playing || reducedMotion) return;
    const timer = window.setInterval(() => {
      setWaveTick((t) => (t + 1) % 10000);
    }, 110);
    return () => window.clearInterval(timer);
  }, [playing, reducedMotion]);

  // 字幕同步居中滚动
  useEffect(() => {
    const el = lineRefs.current.get(activeLineIdx);
    if (el && playing) {
      el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'nearest' });
    }
  }, [activeLineIdx, playing, reducedMotion]);

  const requestRange = useMemo(
    () => (filterRange.kind === 'bounded' ? { from: filterRange.from, to: filterRange.to } : {}),
    [filterRange],
  );
  const eventIds = useMemo(() => events.map((e) => e.id), [events]);
  const eventSignature = useMemo(
    () => `${groupId}:${requestRange.from ?? 0}:${requestRange.to ?? 0}:${eventIds.join(',')}`,
    [groupId, requestRange.from, requestRange.to, eventIds],
  );

  const runGenerateScript = useCallback(
    async (targetMode: GenerationMode) => {
      if (events.length === 0) return;
      stopAllPlayback();
      revokeAudioUrls();
      setSynthesis(null);
      setErrorMsg(null);
      setCurrentTimeMs(0);
      setActiveLineIdx(0);
      try {
        const result = await generateRef.current({
          groupId,
          groupName,
          from: requestRange.from,
          to: requestRange.to,
          eventIds,
          mode: targetMode,
          hostAName: hostAName.trim() || '阿南',
          hostBName: hostBName.trim() || '小北',
        });
        setScript(result);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [
      events.length,
      groupId,
      groupName,
      requestRange.from,
      requestRange.to,
      eventIds,
      hostAName,
      hostBName,
      stopAllPlayback,
      revokeAudioUrls,
    ],
  );

  // 首次进入或事件变化自动生成本地 0 AI 串词
  const lastSigRef = useRef('');
  useEffect(() => {
    if (events.length === 0) {
      setScript(null);
      setSynthesis(null);
      return;
    }
    if (lastSigRef.current === eventSignature) return;
    lastSigRef.current = eventSignature;
    setMode('local');
    void runGenerateScript('local');
  }, [events.length, eventSignature, runGenerateScript]);

  // 触发云端 TTS 合成
  const runSynthesize = async () => {
    if (!script || script.lines.length === 0 || synthesizeMutation.isPending) return;
    stopAllPlayback();
    revokeAudioUrls();
    setErrorMsg(null);
    try {
      const res = await synthesizeMutation.mutateAsync({
        groupId,
        groupName,
        title: script.title,
        hostAName: script.hostAName,
        hostBName: script.hostBName,
        lines: script.lines,
        hostAVoice,
        hostBVoice,
      });
      setSynthesis(res);
      setCurrentTimeMs(0);
      setActiveLineIdx(0);

      if (res.engine === 'cloud-tts') {
        if (res.audioBase64 && res.mimeType) {
          singleAudioUrlRef.current = base64ToBlobUrl(res.audioBase64, res.mimeType);
        } else if (res.segments?.length) {
          segmentUrlsRef.current = res.segments.map((s) =>
            base64ToBlobUrl(s.audioBase64, s.mimeType),
          );
        }
        toast.push({
          tone: 'success',
          title: '双人电台音频合成完成',
          detail: `共合成 ${res.synthesizedCount} 句，总时长 ${formatRadioClock(res.totalDurationMs)}。`,
        });
      } else if (res.fallbackReason) {
        toast.push({
          tone: 'info',
          title: '已切换浏览器双声调朗读',
          detail: res.fallbackReason,
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  // 按时间点匹配当前高亮字幕行
  const findLineIndexAtMs = useCallback(
    (ms: number): number => {
      if (activeLines.length === 0) return 0;
      for (let i = activeLines.length - 1; i >= 0; i -= 1) {
        if (ms >= activeLines[i]!.startMs) return i;
      }
      return 0;
    },
    [activeLines],
  );

  // 浏览器原生 SpeechSynthesis 双声调连续朗读
  const speakFromLine = useCallback(
    (startIndex: number, rate: number) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        toast.push({ tone: 'error', title: '当前浏览器不支持语音朗读' });
        return;
      }
      const lines = activeLines;
      if (startIndex < 0 || startIndex >= lines.length) {
        setPlaying(false);
        return;
      }
      const sessionId = ++speechSessionRef.current;
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* 忽略 */
      }
      setPlaying(true);

      const speakOne = (idx: number) => {
        if (speechSessionRef.current !== sessionId) return;
        const line = lines[idx];
        if (!line) {
          setPlaying(false);
          setCurrentTimeMs(totalDurationMs);
          return;
        }
        setActiveLineIdx(idx);
        setCurrentTimeMs(line.startMs);
        speechLineStartWallRef.current = performance.now();

        const utter = new SpeechSynthesisUtterance(line.text);
        utter.lang = 'zh-CN';
        utter.rate = rate;
        const cfg = line.speaker === 'A' ? browserVoiceA : browserVoiceB;
        utter.pitch = cfg.pitch;
        const matchedVoice = browserVoices.find((v) => v.voiceURI === cfg.voiceUri);
        if (matchedVoice) utter.voice = matchedVoice;

        utter.onend = () => {
          if (speechSessionRef.current !== sessionId) return;
          setCurrentTimeMs(line.endMs);
          if (idx + 1 < lines.length) {
            window.setTimeout(() => speakOne(idx + 1), 160);
          } else {
            setPlaying(false);
          }
        };
        utter.onerror = (ev) => {
          if (speechSessionRef.current !== sessionId) return;
          if (ev.error === 'canceled' || ev.error === 'interrupted') return;
          setPlaying(false);
        };
        window.speechSynthesis.speak(utter);
      };

      speakOne(startIndex);
    },
    [activeLines, browserVoiceA, browserVoiceB, browserVoices, toast, totalDurationMs],
  );

  // 浏览器朗读时的平滑进度条推进
  useEffect(() => {
    if (!playing || isCloudAudioReady) return;
    const timer = window.setInterval(() => {
      const line = activeLines[activeLineIdx];
      if (!line) return;
      const elapsed = (performance.now() - speechLineStartWallRef.current) * playbackRate;
      const next = Math.min(line.endMs, line.startMs + elapsed);
      setCurrentTimeMs(next);
    }, 120);
    return () => window.clearInterval(timer);
  }, [playing, isCloudAudioReady, activeLines, activeLineIdx, playbackRate]);

  // 播放云端音频（支持单完整音频或异构多段无缝连续播放）
  const playCloudFromMs = useCallback(
    (targetMs: number, rate: number) => {
      if (synthesis?.engine !== 'cloud-tts') return;
      if (!singleAudioRef.current) {
        singleAudioRef.current = new Audio();
      }
      const audio = singleAudioRef.current;

      // 单文件合并音频路径
      if (singleAudioUrlRef.current) {
        if (audio.src !== singleAudioUrlRef.current) {
          audio.src = singleAudioUrlRef.current;
        }
        audio.playbackRate = rate;
        audio.currentTime = Math.max(0, targetMs / 1000);
        audio.ontimeupdate = () => {
          const ms = audio.currentTime * 1000;
          setCurrentTimeMs(ms);
          setActiveLineIdx(findLineIndexAtMs(ms));
        };
        audio.onended = () => {
          setPlaying(false);
          setCurrentTimeMs(totalDurationMs);
        };
        audio.onerror = () => setPlaying(false);
        setPlaying(true);
        void audio.play().catch(() => setPlaying(false));
        return;
      }

      // 异构多段音频无缝续播路径
      const segments = synthesis.segments ?? [];
      if (segments.length === 0 || segmentUrlsRef.current.length === 0) return;
      const startSegIdx = Math.max(
        0,
        segments.findIndex((s) => targetMs <= s.endMs),
      );

      const playSegment = (segIdx: number, offsetSec: number) => {
        const seg = segments[segIdx];
        const url = segmentUrlsRef.current[segIdx];
        if (!seg || !url) {
          setPlaying(false);
          setCurrentTimeMs(totalDurationMs);
          return;
        }
        segmentIndexRef.current = segIdx;
        setActiveLineIdx(segIdx);
        audio.src = url;
        audio.playbackRate = rate;
        audio.currentTime = Math.max(0, offsetSec);
        audio.ontimeupdate = () => {
          setCurrentTimeMs(seg.startMs + audio.currentTime * 1000);
        };
        audio.onended = () => {
          if (segIdx + 1 < segments.length) {
            playSegment(segIdx + 1, 0);
          } else {
            setPlaying(false);
            setCurrentTimeMs(totalDurationMs);
          }
        };
        audio.onerror = () => setPlaying(false);
        setPlaying(true);
        void audio.play().catch(() => setPlaying(false));
      };

      const seg = segments[startSegIdx]!;
      playSegment(startSegIdx, Math.max(0, (targetMs - seg.startMs) / 1000));
    },
    [synthesis, findLineIndexAtMs, totalDurationMs],
  );

  const handleTogglePlay = () => {
    if (activeLines.length === 0) return;
    if (playing) {
      stopAllPlayback();
      return;
    }
    const resumeMs = currentTimeMs >= totalDurationMs - 200 ? 0 : currentTimeMs;
    const resumeIdx = currentTimeMs >= totalDurationMs - 200 ? 0 : activeLineIdx;
    if (isCloudAudioReady) {
      playCloudFromMs(resumeMs, playbackRate);
    } else {
      speakFromLine(resumeIdx, playbackRate);
    }
  };

  const handleSeekMs = (nextMs: number) => {
    const clamped = Math.max(0, Math.min(nextMs, totalDurationMs));
    const idx = findLineIndexAtMs(clamped);
    setCurrentTimeMs(clamped);
    setActiveLineIdx(idx);
    if (!playing) return;
    if (isCloudAudioReady) {
      playCloudFromMs(clamped, playbackRate);
    } else {
      speakFromLine(idx, playbackRate);
    }
  };

  const handleJumpLinePlay = (idx: number) => {
    const line = activeLines[idx];
    if (!line) return;
    setActiveLineIdx(idx);
    setCurrentTimeMs(line.startMs);
    if (isCloudAudioReady) {
      playCloudFromMs(line.startMs, playbackRate);
    } else {
      speakFromLine(idx, playbackRate);
    }
  };

  const handleChangeSpeed = (nextRate: number) => {
    setPlaybackRate(nextRate);
    if (playing) {
      if (isCloudAudioReady && singleAudioRef.current) {
        singleAudioRef.current.playbackRate = nextRate;
      } else {
        speakFromLine(activeLineIdx, nextRate);
      }
    }
  };

  const handleDownloadAudio = async () => {
    if (synthesis?.engine !== 'cloud-tts') {
      toast.push({
        tone: 'info',
        title: '当前为浏览器实时朗读模式',
        detail: '配置云端 TTS 并点击「合成播客音频」后即可保存完整音频文件。',
      });
      return;
    }
    const stem = safeFileStem(`${groupName}_双人电台`);
    if (synthesis.audioBase64 && synthesis.mimeType) {
      const ext = synthesis.format === 'wav' ? 'wav' : 'mp3';
      triggerDownloadBlob(
        new Blob([base64ToUint8Array(synthesis.audioBase64)], { type: synthesis.mimeType }),
        `${stem}.${ext}`,
      );
      toast.push({ tone: 'success', title: `已保存音频 ${stem}.${ext}` });
      return;
    }
    if (synthesis.segments?.length) {
      setExportingAudio(true);
      try {
        const wavBlob = await mergeSegmentsToWavBlob(synthesis.segments);
        triggerDownloadBlob(wavBlob, `${stem}.wav`);
        toast.push({ tone: 'success', title: `已合并并保存音频 ${stem}.wav` });
      } catch (err) {
        toast.push({
          tone: 'error',
          title: '合并音频失败',
          detail: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setExportingAudio(false);
      }
    }
  };

  const handleDownloadLrc = () => {
    if (!activeLrc) return;
    const stem = safeFileStem(`${groupName}_双人电台`);
    triggerDownloadText(activeLrc, `${stem}.lrc`, 'text/plain;charset=utf-8');
    toast.push({ tone: 'success', title: `已导出 ${stem}.lrc` });
  };

  const handleDownloadSrt = () => {
    if (!activeSrt) return;
    const stem = safeFileStem(`${groupName}_双人电台`);
    triggerDownloadText(activeSrt, `${stem}.srt`, 'application/x-subrip;charset=utf-8');
    toast.push({ tone: 'success', title: `已导出 ${stem}.srt` });
  };

  if (events.length === 0) {
    return (
      <div className="weq-ge-page" role="tabpanel" aria-label="双人电台">
        <EmptyState
          compact
          icon={<Radio />}
          title="还没有可播报的群聊事件"
          body="先在「时间线」整理聊天记录，再回来生成双人播客电台与同步字幕。"
          action={
            <button
              type="button"
              className="weq-set-btn weq-set-btn-primary"
              onClick={onGoTimeline}
            >
              去时间线整理
            </button>
          }
        />
      </div>
    );
  }

  const currentLine = activeLines[activeLineIdx];
  const activeSpeaker = currentLine?.speaker ?? 'A';

  const renderCloudVoiceSelect = (
    label: string,
    value: RadioVoiceSelection,
    onChange: (next: RadioVoiceSelection) => void,
  ) => {
    const encoded = encodeVoiceChoice(value);
    return (
      <label className="weq-ge-radio-voice-select">
        <span>{label}</span>
        <select
          className="weq-set-input"
          value={encoded}
          onChange={(e) => onChange(decodeVoiceChoice(e.target.value))}
        >
          <option value="auto">自动匹配已配音色</option>
          {ttsOptions?.providers
            .filter((p) => p.supportsFixedVoice)
            .map((p) =>
              p.presetVoices.length > 0 ? (
                <optgroup key={p.id} label={`${p.name}（固定音色）`}>
                  {p.presetVoices.map((v) => (
                    <option key={`${p.id}:${v.id}`} value={`tts:${p.id}:${v.id}`}>
                      {p.name}（{v.label}）
                    </option>
                  ))}
                </optgroup>
              ) : (
                <option key={p.id} value={`tts:${p.id}:${p.defaultVoice}`}>
                  {p.name}（默认音色）
                </option>
              ),
            )}
          {ttsOptions && ttsOptions.cloneRoles.length > 0 ? (
            <optgroup label="3 秒音色复刻角色（AgentLab）">
              {ttsOptions.cloneRoles.map((role) => (
                <option
                  key={role.personaId}
                  value={`clone:${role.preferredProviderId ?? ''}:${role.personaId}`}
                  disabled={!role.ready}
                >
                  {role.name}（{role.refClipCount} 段参考音频{role.ready ? '' : '，需配置复刻 TTS'}
                  ）
                </option>
              ))}
            </optgroup>
          ) : null}
          <option value="browser">浏览器本地双声调朗读</option>
        </select>
      </label>
    );
  };

  return (
    <div className="weq-ge-page weq-ge-ext-page" role="tabpanel" aria-label="双人电台">
      {/* 顶部模式与主播名设置 */}
      <div className="weq-ge-ext-toolbar">
        <div className="weq-ge-ext-toolbar-group">
          <div
            className="weq-ge-tabs weq-ge-quiet-switch"
            role="radiogroup"
            aria-label="电台脚本档位"
          >
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'local'}
              disabled={generateMutation.isPending}
              className={cn('weq-ge-tab', mode === 'local' && 'is-active')}
              onClick={() => {
                setMode('local');
                void runGenerateScript('local');
              }}
            >
              本地串词
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'ai'}
              disabled={generateMutation.isPending}
              className={cn('weq-ge-tab', mode === 'ai' && 'is-active')}
              title={
                textConfigured
                  ? '调用文本模型生成捧哏/逗哏双人互动台词'
                  : '未配置文本模型时自动保留本地串词'
              }
              onClick={() => {
                setMode('ai');
                void runGenerateScript('ai');
              }}
            >
              <Sparkles size={13} aria-hidden />
              AI 双人互动
            </button>
          </div>
        </div>

        <div className="weq-ge-ext-toolbar-group weq-ge-radio-hosts-inputs">
          <label className="weq-ge-host-name-field">
            <span className="weq-ge-host-dot is-a" aria-hidden />
            <input
              type="text"
              className="weq-set-input"
              maxLength={14}
              value={hostAName}
              aria-label="主播 A 名称"
              placeholder="主播 A"
              onChange={(e) => setHostAName(e.target.value)}
            />
          </label>
          <span className="weq-group-events-muted">&amp;</span>
          <label className="weq-ge-host-name-field">
            <span className="weq-ge-host-dot is-b" aria-hidden />
            <input
              type="text"
              className="weq-set-input"
              maxLength={14}
              value={hostBName}
              aria-label="主播 B 名称"
              placeholder="主播 B"
              onChange={(e) => setHostBName(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="weq-set-btn"
            disabled={generateMutation.isPending}
            onClick={() => void runGenerateScript(mode)}
          >
            {generateMutation.isPending ? (
              <Loader2 size={13} className="is-spin" aria-hidden />
            ) : (
              <RefreshCw size={13} aria-hidden />
            )}
            生成脚本
          </button>
        </div>
      </div>

      {script?.aiFallbackReason ? (
        <div className="weq-group-events-banner is-warn" role="status">
          <AlertTriangle size={14} aria-hidden />
          <span>{script.aiFallbackReason}</span>
          {!textConfigured ? (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              onClick={() => {
                onCloseDialog();
                requestOpenSettings('groupEvents');
              }}
            >
              去配置模型
            </button>
          ) : null}
        </div>
      ) : null}

      {errorMsg ? (
        <div className="weq-group-events-banner is-error" role="alert">
          <AlertTriangle size={14} aria-hidden />
          <span>电台操作失败：{errorMsg}</span>
        </div>
      ) : null}

      {/* 声线与语音合成配置区 */}
      <section className="weq-ge-radio-voice-panel" aria-label="声线与语音配置">
        {!hasCloudTts ? (
          <>
            <div className="weq-group-events-banner is-warn" role="status">
              <Volume2 size={14} aria-hidden />
              <span>
                未配置云端 TTS，已自动启用浏览器双声调朗读（支持下方分别选择本地音色与语调）。
              </span>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                onClick={() => {
                  onCloseDialog();
                  requestOpenSettings('apiProviders');
                }}
              >
                去配置 TTS
              </button>
            </div>
            <div className="weq-ge-radio-browser-grid">
              <div className="weq-ge-radio-browser-card">
                <div className="weq-ge-radio-browser-head">
                  <span className="weq-ge-host-dot is-a" aria-hidden />
                  <strong>{hostAName || '主播 A'}（浏览器声线）</strong>
                  <span className="weq-group-events-muted">
                    音调 {browserVoiceA.pitch.toFixed(2)}
                  </span>
                </div>
                <div className="weq-ge-radio-browser-controls">
                  <select
                    className="weq-set-input"
                    aria-label="主播 A 浏览器音色"
                    value={browserVoiceA.voiceUri}
                    onChange={(e) =>
                      setBrowserVoiceA((prev) => ({ ...prev, voiceUri: e.target.value }))
                    }
                  >
                    <option value="">系统默认中文声线</option>
                    {browserVoices.map((v) => (
                      <option key={v.voiceURI} value={v.voiceURI}>
                        {v.name} ({v.lang})
                      </option>
                    ))}
                  </select>
                  <input
                    type="range"
                    min={0.6}
                    max={1.5}
                    step={0.04}
                    aria-label="主播 A 语调"
                    value={browserVoiceA.pitch}
                    onChange={(e) =>
                      setBrowserVoiceA((prev) => ({ ...prev, pitch: Number(e.target.value) }))
                    }
                  />
                </div>
              </div>
              <div className="weq-ge-radio-browser-card">
                <div className="weq-ge-radio-browser-head">
                  <span className="weq-ge-host-dot is-b" aria-hidden />
                  <strong>{hostBName || '主播 B'}（浏览器声线）</strong>
                  <span className="weq-group-events-muted">
                    音调 {browserVoiceB.pitch.toFixed(2)}
                  </span>
                </div>
                <div className="weq-ge-radio-browser-controls">
                  <select
                    className="weq-set-input"
                    aria-label="主播 B 浏览器音色"
                    value={browserVoiceB.voiceUri}
                    onChange={(e) =>
                      setBrowserVoiceB((prev) => ({ ...prev, voiceUri: e.target.value }))
                    }
                  >
                    <option value="">系统默认中文声线</option>
                    {browserVoices.map((v) => (
                      <option key={v.voiceURI} value={v.voiceURI}>
                        {v.name} ({v.lang})
                      </option>
                    ))}
                  </select>
                  <input
                    type="range"
                    min={0.6}
                    max={1.5}
                    step={0.04}
                    aria-label="主播 B 语调"
                    value={browserVoiceB.pitch}
                    onChange={(e) =>
                      setBrowserVoiceB((prev) => ({ ...prev, pitch: Number(e.target.value) }))
                    }
                  />
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="weq-ge-radio-cloud-bar">
            {renderCloudVoiceSelect(`${hostAName || '主播 A'} 音色`, hostAVoice, setHostAVoice)}
            {renderCloudVoiceSelect(`${hostBName || '主播 B'} 音色`, hostBVoice, setHostBVoice)}
            <button
              type="button"
              className="weq-set-btn weq-set-btn-primary weq-ge-radio-synth-btn"
              disabled={!script || synthesizeMutation.isPending}
              onClick={() => void runSynthesize()}
            >
              {synthesizeMutation.isPending ? (
                <Loader2 size={14} className="is-spin" aria-hidden />
              ) : (
                <WandSparkles size={14} aria-hidden />
              )}
              {synthesizeMutation.isPending
                ? '正在分段合成…'
                : isCloudAudioReady
                  ? '重新合成音频'
                  : '合成播客音频'}
            </button>
          </div>
        )}
        {synthesis?.fallbackReason ? (
          <p className="weq-ge-inline-note is-warn">
            <AlertTriangle size={12} aria-hidden />
            <span>{synthesis.fallbackReason}</span>
          </p>
        ) : null}
      </section>

      {/* 精致电台播客播放器 */}
      {script ? (
        <section className="weq-ge-radio-deck" aria-label="双人电台播放器">
          <div className="weq-ge-radio-deck-top">
            <div className="weq-ge-radio-show-meta">
              <span className="weq-ge-radio-live-pill">
                <Radio size={12} aria-hidden />
                {isCloudAudioReady ? '云端语音合成' : '浏览器双声调电台'}
              </span>
              <h3>{script.title}</h3>
              <p>{script.subtitle}</p>
            </div>

            <div className="weq-ge-radio-hosts-stage" aria-label="当前发言主播">
              <div
                className={cn(
                  'weq-ge-radio-host-badge is-a',
                  activeSpeaker === 'A' && 'is-speaking',
                  playing && activeSpeaker === 'A' && 'is-live',
                )}
              >
                <span className="weq-ge-radio-host-icon">
                  <Mic size={14} aria-hidden />
                </span>
                <div>
                  <strong>{script.hostAName}</strong>
                  <small>
                    {activeSpeaker === 'A' ? (playing ? '正在播报' : '待命') : '倾听中'}
                  </small>
                </div>
              </div>
              <div
                className={cn(
                  'weq-ge-radio-host-badge is-b',
                  activeSpeaker === 'B' && 'is-speaking',
                  playing && activeSpeaker === 'B' && 'is-live',
                )}
              >
                <span className="weq-ge-radio-host-icon">
                  <Headphones size={14} aria-hidden />
                </span>
                <div>
                  <strong>{script.hostBName}</strong>
                  <small>
                    {activeSpeaker === 'B' ? (playing ? '正在接话' : '待命') : '倾听中'}
                  </small>
                </div>
              </div>
            </div>
          </div>

          {/* 动态电平波形可视化 */}
          <div className={cn('weq-ge-radio-wave', playing && 'is-playing')} aria-hidden>
            {WAVE_BAR_KEYS.map((barKey, idx) => {
              const phase = waveTick * 0.6 + idx * 0.72 + (activeSpeaker === 'B' ? 1.8 : 0);
              const amp = playing
                ? 22 + Math.round(((Math.sin(phase) + Math.cos(phase * 1.7) + 2) / 4) * 74)
                : 18 + ((idx * 17) % 24);
              const barPx = Math.max(5, Math.round((amp / 100) * 26));
              return (
                <span
                  key={barKey}
                  className={cn('weq-ge-radio-wave-bar', activeSpeaker === 'B' && 'is-b')}
                  style={{ height: `${barPx}px` }}
                />
              );
            })}
          </div>

          {/* 进度条与控制栏 */}
          <div className="weq-ge-radio-progress-row">
            <span className="weq-ge-radio-time">{formatRadioClock(currentTimeMs)}</span>
            <input
              type="range"
              className="weq-ge-radio-scrubber"
              min={0}
              max={Math.max(1000, totalDurationMs)}
              step={100}
              value={Math.min(currentTimeMs, Math.max(1000, totalDurationMs))}
              aria-label="播客播放进度"
              onChange={(e) => handleSeekMs(Number(e.target.value))}
            />
            <span className="weq-ge-radio-time">{formatRadioClock(totalDurationMs)}</span>
          </div>

          <div className="weq-ge-radio-controls">
            <div className="weq-ge-radio-transport">
              <button
                type="button"
                className="icon-button"
                aria-label="上一句"
                disabled={activeLineIdx <= 0}
                onClick={() => handleJumpLinePlay(Math.max(0, activeLineIdx - 1))}
              >
                <SkipBack size={16} />
              </button>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary weq-ge-radio-play-btn"
                onClick={handleTogglePlay}
              >
                {playing ? <Pause size={16} /> : <Play size={16} />}
                <span>{playing ? '暂停' : '播放电台'}</span>
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="下一句"
                disabled={activeLineIdx >= activeLines.length - 1}
                onClick={() =>
                  handleJumpLinePlay(Math.min(activeLines.length - 1, activeLineIdx + 1))
                }
              >
                <SkipForward size={16} />
              </button>

              <div className="weq-ge-radio-speeds" role="group" aria-label="播放倍速">
                {SPEED_OPTIONS.map((rate) => (
                  <button
                    key={rate}
                    type="button"
                    className={cn('weq-ge-speed-btn', playbackRate === rate && 'is-active')}
                    onClick={() => handleChangeSpeed(rate)}
                  >
                    {rate}x
                  </button>
                ))}
              </div>
            </div>

            <div className="weq-ge-radio-exports">
              <button
                type="button"
                className="weq-set-btn"
                disabled={!isCloudAudioReady || exportingAudio}
                title={
                  isCloudAudioReady ? '保存已合成的完整电台音频文件' : '需先使用云端 TTS 合成音频'
                }
                onClick={() => void handleDownloadAudio()}
              >
                {exportingAudio ? (
                  <Loader2 size={13} className="is-spin" aria-hidden />
                ) : (
                  <Download size={13} aria-hidden />
                )}
                保存音频
              </button>
              <button type="button" className="weq-set-btn" onClick={handleDownloadLrc}>
                <AudioLines size={13} aria-hidden />
                导出 .lrc
              </button>
              <button type="button" className="weq-set-btn" onClick={handleDownloadSrt}>
                <FileText size={13} aria-hidden />
                导出 .srt
              </button>
            </div>
          </div>
        </section>
      ) : generateMutation.isPending ? (
        <div className="weq-group-events-loading">
          <Loader2 size={16} className="is-spin" aria-hidden />
          {mode === 'ai' ? '正在编写双人互动脚本…' : '正在生成本地串词与同步字幕…'}
        </div>
      ) : null}

      {/* 实时同步高亮滚动字幕（点击直跳原消息） */}
      {activeLines.length > 0 ? (
        <section className="weq-ge-radio-subtitles" aria-label="同步滚动字幕">
          <div className="weq-ge-radio-subtitles-head">
            <h4>同步字幕（共 {activeLines.length} 句）</h4>
            <span className="weq-group-events-muted">
              点击字幕跳回原消息，右侧播放按钮可从该句续播
            </span>
          </div>
          <ol className="weq-ge-radio-subtitle-list">
            {activeLines.map((line, idx) => {
              const active = idx === activeLineIdx;
              const hasSource = Boolean(line.source?.messageKey);
              return (
                <li
                  key={line.id}
                  ref={(el) => {
                    if (el) lineRefs.current.set(idx, el);
                    else lineRefs.current.delete(idx);
                  }}
                  className={cn(
                    'weq-ge-radio-sub-item',
                    line.speaker === 'B' ? 'is-b' : 'is-a',
                    active && 'is-active',
                  )}
                >
                  <button
                    type="button"
                    className="weq-ge-radio-sub-main"
                    onClick={() => {
                      if (hasSource && line.source) {
                        onLocateSource(line.source.messageKey);
                      } else {
                        handleJumpLinePlay(idx);
                      }
                    }}
                  >
                    <span className="weq-ge-radio-sub-time">{formatRadioClock(line.startMs)}</span>
                    <span
                      className={cn(
                        'weq-ge-radio-sub-speaker',
                        line.speaker === 'B' ? 'is-b' : 'is-a',
                      )}
                    >
                      {line.speakerName}
                    </span>
                    <span className="weq-ge-radio-sub-text">{line.text}</span>
                    {hasSource && line.source ? (
                      <span className="weq-ge-radio-sub-anchor">
                        <MapPin size={11} aria-hidden />#{line.source.seq || line.source.msgId}
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className="icon-button weq-ge-radio-sub-play"
                    aria-label={`从第 ${idx + 1} 句开始播放`}
                    onClick={() => handleJumpLinePlay(idx)}
                  >
                    <Play size={13} />
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
