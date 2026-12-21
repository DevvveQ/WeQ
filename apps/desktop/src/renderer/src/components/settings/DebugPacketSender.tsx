/**
 * 开发版「协议发包调试」面板（仅挂载在 QQ → 高级工具 且 !app.isPackaged 时显示）。
 *
 * 复用当前在线账号登记在 native 的 SSO 会话；回包可一键送入同页的 ReverseTool 解码。
 */

import { useCallback, useRef, useState, type ReactElement } from 'react';
import { formatClock } from '@weq/time';
import {
  DEBUG_PACKET_PRESETS,
  DEFAULT_DEBUG_PACKET_TIMEOUT_MS,
  MAX_DEBUG_PACKET_TIMEOUT_MS,
  type DebugPacketBodyEncoding,
  type DebugPacketKind,
  type DebugPacketPreset,
  type DebugPacketRuleSource,
  type DebugPacketSendResult,
  type DebugPacketSignMode,
  type DebugPacketVmMode,
} from '@weq/service/debug-packet';
import { ArrowDownToLine, Check, Copy, Eraser, RefreshCw, Send } from 'lucide-react';
import { trpc } from '../../trpc/client';
import '../../styles/reverse-tool.css';
import '../../styles/debug-packet.css';

interface PacketHistoryEntry {
  id: number;
  at: number;
  request: {
    cmd: string;
    kind: DebugPacketKind;
    body: string;
    encoding: DebugPacketBodyEncoding;
    isUid: boolean;
    stripEnvelope: boolean;
    signMode: DebugPacketSignMode;
    vmMode: DebugPacketVmMode | 'default';
    timeoutMs: number;
  };
  result: DebugPacketSendResult;
}

const RULE_SOURCE_LABELS: Record<DebugPacketRuleSource, string> = {
  'sign-rules': 'SIGN_RULES',
  unconfirmed: '未确认清单',
  unregistered: '未登记',
};

const MAX_HISTORY = 20;

export function DebugPacketSender({
  onSendToReverse,
}: {
  onSendToReverse?: (hex: string) => void;
}): ReactElement {
  const [cmd, setCmd] = useState('');
  const [kind, setKind] = useState<DebugPacketKind>('auto');
  const [body, setBody] = useState('');
  const [encoding, setEncoding] = useState<DebugPacketBodyEncoding>('auto');
  const [isUid, setIsUid] = useState(false);
  const [stripEnvelope, setStripEnvelope] = useState(true);
  const [signMode, setSignMode] = useState<DebugPacketSignMode>('auto');
  const [vmMode, setVmMode] = useState<DebugPacketVmMode | 'default'>('default');
  const [timeoutMs, setTimeoutMs] = useState(DEFAULT_DEBUG_PACKET_TIMEOUT_MS);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [replyFormat, setReplyFormat] = useState<'hex' | 'base64'>('hex');
  const [copied, setCopied] = useState<'hex' | 'base64' | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [history, setHistory] = useState<PacketHistoryEntry[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const sendingRef = useRef(false);

  const status = trpc.debugPacket.status.useQuery(undefined, {
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const send = trpc.debugPacket.send.useMutation();
  const statusData = status.data;
  const ready = statusData?.ready === true;

  const selected = history.find((entry) => entry.id === selectedId) ?? history[0] ?? null;
  const activePreset = DEBUG_PACKET_PRESETS.find((item) => item.id === activePresetId) ?? null;

  const applyPreset = useCallback((preset: DebugPacketPreset) => {
    setActivePresetId(preset.id);
    setCmd(preset.cmd);
    setKind(preset.kind);
    setIsUid(preset.isUid);
    setSignMode(preset.signMode);
    setVmMode('default');
    setEncoding('auto');
    if (preset.bodyHex !== undefined) setBody(preset.bodyHex);
    setLocalError(null);
  }, []);

  const restoreEntry = useCallback((entry: PacketHistoryEntry) => {
    setActivePresetId(null);
    setCmd(entry.request.cmd);
    setKind(entry.request.kind);
    setBody(entry.request.body);
    setEncoding(entry.request.encoding);
    setIsUid(entry.request.isUid);
    setStripEnvelope(entry.request.stripEnvelope);
    setSignMode(entry.request.signMode);
    setVmMode(entry.request.vmMode);
    setTimeoutMs(entry.request.timeoutMs);
    setLocalError(null);
  }, []);

  const handleClear = useCallback(() => {
    setActivePresetId(null);
    setCmd('');
    setBody('');
    setLocalError(null);
  }, []);

  const handleSend = useCallback(async () => {
    if (sendingRef.current || !ready) return;
    const trimmedCmd = cmd.trim();
    if (!trimmedCmd) {
      setLocalError('请先填写命令字。');
      return;
    }
    const clampedTimeout = Number.isFinite(timeoutMs)
      ? Math.min(MAX_DEBUG_PACKET_TIMEOUT_MS, Math.max(1_000, Math.round(timeoutMs)))
      : DEFAULT_DEBUG_PACKET_TIMEOUT_MS;
    const requestSnapshot = {
      cmd: trimmedCmd,
      kind,
      body,
      encoding,
      isUid,
      stripEnvelope,
      signMode,
      vmMode,
      timeoutMs: clampedTimeout,
    };
    sendingRef.current = true;
    setLocalError(null);
    try {
      const result = await send.mutateAsync({
        cmd: trimmedCmd,
        kind,
        body,
        encoding,
        isUid,
        stripEnvelope,
        signMode,
        ...(signMode !== 'unsigned' && vmMode !== 'default' ? { vmMode } : {}),
        timeoutMs: clampedTimeout,
      });
      const id = Date.now() + Math.random();
      const entry: PacketHistoryEntry = { id, at: Date.now(), request: requestSnapshot, result };
      setHistory((prev) => [entry, ...prev].slice(0, MAX_HISTORY));
      setSelectedId(id);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      sendingRef.current = false;
    }
  }, [ready, cmd, kind, body, encoding, isUid, stripEnvelope, signMode, vmMode, timeoutMs, send]);

  const copyReply = useCallback(
    (fmt: 'hex' | 'base64') => {
      if (!selected?.result.replyBytes) return;
      const text = fmt === 'hex' ? selected.result.replyHex : selected.result.replyBase64;
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(fmt);
        window.setTimeout(() => setCopied(null), 1600);
      });
    },
    [selected],
  );

  const result = selected?.result ?? null;

  return (
    <div className="weq-dp">
      <div className="weq-dp-status">
        <div className="weq-dp-status-main">
          <span
            className={`weq-dp-dot${ready ? ' is-ready' : statusData?.enabled ? '' : ' is-err'}`}
            aria-hidden
          />
          {status.isLoading ? (
            <span>正在检查当前账号 SSO 会话…</span>
          ) : ready ? (
            <span>
              就绪 · 账号 <span className="weq-number weq-number-inherit">{statusData?.uin}</span> ·
              PID <span className="weq-number weq-number-inherit">{statusData?.pid}</span> · SSO
              已登记
            </span>
          ) : (
            <span>{statusData?.reason ?? status.error?.message ?? '当前账号尚未就绪。'}</span>
          )}
        </div>
        <button
          type="button"
          className="weq-wtools-rv-btn"
          disabled={status.isFetching}
          onClick={() => void status.refetch()}
        >
          <RefreshCw size={12} strokeWidth={2} />
          刷新状态
        </button>
      </div>

      <p className="weq-dp-notice">
        仅开发版可见：直接发包可能改动线上状态或触发账号异常。本面板复用自建 SSO 连接，无法探测官方
        QQ 本体是否给命令签名（该类探测请使用 scripts/probe-sign.ts）。
      </p>

      <div className="weq-dp-field">
        <span className="weq-wtools-rv-label">常用预设</span>
        <div className="weq-dp-presets">
          {DEBUG_PACKET_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`weq-dp-preset-btn${activePresetId === preset.id ? ' is-on' : ''}`}
              onClick={() => applyPreset(preset)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        {activePreset ? <p className="weq-dp-preset-note">{activePreset.note}</p> : null}
      </div>

      <div className="weq-dp-field">
        <div className="weq-dp-row">
          <label htmlFor="weq-dp-cmd" className="weq-wtools-rv-label">
            命令字
          </label>
          <div className="weq-wtools-rv-seg" role="tablist" aria-label="协议类型">
            {(['auto', 'oidb', 'raw'] as const).map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={kind === item}
                className={`weq-wtools-rv-seg-btn${kind === item ? ' is-on' : ''}`}
                onClick={() => setKind(item)}
              >
                {item === 'auto' ? '自动' : item === 'oidb' ? 'OIDB' : 'Raw'}
              </button>
            ))}
          </div>
        </div>
        <div className="weq-dp-cmd-row">
          <input
            id="weq-dp-cmd"
            type="text"
            className="weq-dp-input"
            value={cmd}
            spellCheck={false}
            placeholder="例如 0x91c0_0、OidbSvcTrpcTcp.0xfd4_1 或 SummaryCard.ReqSummaryCard"
            onChange={(e) => {
              setActivePresetId(null);
              setCmd(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void handleSend();
            }}
          />
        </div>
      </div>

      <div className="weq-dp-field">
        <div className="weq-dp-row">
          <label htmlFor="weq-dp-body" className="weq-wtools-rv-label">
            请求体（可选）
          </label>
          <div className="weq-wtools-rv-seg" role="tablist" aria-label="请求体编码">
            {(['auto', 'hex', 'base64'] as const).map((enc) => (
              <button
                key={enc}
                type="button"
                role="tab"
                aria-selected={encoding === enc}
                className={`weq-wtools-rv-seg-btn${encoding === enc ? ' is-on' : ''}`}
                onClick={() => setEncoding(enc)}
              >
                {enc === 'auto' ? '自动' : enc.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <textarea
          id="weq-dp-body"
          className="weq-wtools-rv-textarea"
          value={body}
          spellCheck={false}
          rows={3}
          placeholder="粘贴 hex（可含空格 / 冒号 / 0x / 抓包整帧）或 base64；空 body 直接留空"
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void handleSend();
          }}
        />
      </div>

      <div className="weq-dp-options">
        <div className="weq-dp-option-line">
          <div className="weq-dp-option-group">
            <span>签名</span>
            <div className="weq-wtools-rv-seg" role="tablist" aria-label="签名策略">
              {(
                [
                  ['auto', '跟随表'],
                  ['sign', '强制签名'],
                  ['unsigned', '强制不签'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={signMode === value}
                  className={`weq-wtools-rv-seg-btn${signMode === value ? ' is-on' : ''}`}
                  onClick={() => setSignMode(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {signMode !== 'unsigned' ? (
            <div className="weq-dp-option-group">
              <span>VM mode</span>
              <div className="weq-wtools-rv-seg" role="tablist" aria-label="签名 VM mode">
                {(
                  [
                    ['default', '默认'],
                    [2, '2'],
                    [3, '3'],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={String(value)}
                    type="button"
                    role="tab"
                    aria-selected={vmMode === value}
                    className={`weq-wtools-rv-seg-btn${vmMode === value ? ' is-on' : ''}`}
                    onClick={() => setVmMode(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <div className="weq-dp-option-line">
          <button
            type="button"
            className={`weq-dp-pill-toggle${stripEnvelope ? ' is-on' : ''}`}
            aria-pressed={stripEnvelope}
            onClick={() => setStripEnvelope((v) => !v)}
            title="自动剥离 4 字节大端长度前缀与匹配的 OIDB 外层信封，防止双重包装"
          >
            自动剥信封
          </button>

          {kind !== 'raw' ? (
            <button
              type="button"
              className={`weq-dp-pill-toggle${isUid ? ' is-on' : ''}`}
              aria-pressed={isUid}
              onClick={() => setIsUid((v) => !v)}
              title="OIDB 信封 reserved=1（UIN 形态）"
            >
              isUid
            </button>
          ) : null}

          <label className="weq-dp-option-group" htmlFor="weq-dp-timeout">
            <span>超时 (ms)</span>
            <input
              id="weq-dp-timeout"
              type="number"
              className="weq-dp-timeout"
              min={1000}
              max={MAX_DEBUG_PACKET_TIMEOUT_MS}
              step={1000}
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(Number(e.target.value))}
            />
          </label>
        </div>
      </div>

      <div className="weq-wtools-rv-actions">
        <button
          type="button"
          className="weq-wtools-rv-primary"
          disabled={!ready || !cmd.trim() || send.isPending}
          onClick={() => void handleSend()}
        >
          <Send size={13} strokeWidth={2} />
          {send.isPending ? '发送中…' : '发送'}
        </button>
        <button type="button" className="weq-wtools-rv-btn" onClick={handleClear}>
          <Eraser size={13} strokeWidth={1.9} />
          清空
        </button>
        <span className="weq-wtools-rv-hint">Ctrl/⌘ + Enter 快速发送</span>
      </div>

      {localError ? (
        <div className="weq-wtools-rv-error" role="alert">
          {localError}
        </div>
      ) : null}

      {result ? (
        <div className="weq-dp-result">
          <div className="weq-dp-result-head">
            <span
              className={`weq-dp-badge ${
                !result.ok ? 'is-err' : result.replyBytes === 0 ? 'is-warn' : 'is-ok'
              }`}
            >
              {!result.ok ? '失败' : result.replyBytes === 0 ? '空回包' : '成功'}
            </span>
            <span className="weq-dp-mono">{result.wireCommand}</span>
            <span className="weq-dp-badge is-neutral">
              {result.sign.needSign ? `签名 mode ${result.sign.mode}` : '不签名'} ·{' '}
              {RULE_SOURCE_LABELS[result.sign.ruleSource]}
              {result.sign.overridden ? '（覆写）' : ''}
            </span>
            <span className="weq-number weq-number-inherit">
              请求 {result.requestBodyBytes} B → 回包 {result.replyBytes} B · {result.elapsedMs} ms
            </span>
          </div>

          {result.sign.ruleNote ? (
            <ul className="weq-dp-messages">
              <li className="is-note">策略备注：{result.sign.ruleNote}</li>
            </ul>
          ) : null}

          {result.notes.length > 0 || result.warnings.length > 0 ? (
            <ul className="weq-dp-messages">
              {(() => {
                const counts = new Map<string, number>();
                const keyFor = (prefix: string, text: string): string => {
                  const base = `${prefix}-${text}`;
                  const seen = counts.get(base) ?? 0;
                  counts.set(base, seen + 1);
                  return seen === 0 ? base : `${base}#${seen}`;
                };
                return [
                  ...result.notes.map((note) => (
                    <li key={keyFor('n', note)} className="is-note">
                      {note}
                    </li>
                  )),
                  ...result.warnings.map((warning) => (
                    <li key={keyFor('w', warning)} className="is-warn">
                      {warning}
                    </li>
                  )),
                ];
              })()}
            </ul>
          ) : null}

          {result.error ? (
            <div className="weq-wtools-rv-error" role="alert">
              {result.error}
            </div>
          ) : null}

          {result.replyBytes > 0 ? (
            <>
              <div className="weq-dp-row">
                <div className="weq-wtools-rv-seg" role="tablist" aria-label="回包格式">
                  {(['hex', 'base64'] as const).map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      role="tab"
                      aria-selected={replyFormat === fmt}
                      className={`weq-wtools-rv-seg-btn${replyFormat === fmt ? ' is-on' : ''}`}
                      onClick={() => setReplyFormat(fmt)}
                    >
                      {fmt.toUpperCase()}
                    </button>
                  ))}
                </div>
                <div className="weq-wtools-rv-actions">
                  {onSendToReverse ? (
                    <button
                      type="button"
                      className="weq-wtools-rv-btn"
                      onClick={() => onSendToReverse(result.replyHex)}
                    >
                      <ArrowDownToLine size={13} strokeWidth={1.9} />
                      送入逆向解析
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="weq-wtools-rv-btn"
                    onClick={() => copyReply(replyFormat)}
                  >
                    {copied === replyFormat ? (
                      <Check size={13} strokeWidth={2} />
                    ) : (
                      <Copy size={13} strokeWidth={1.9} />
                    )}
                    {copied === replyFormat ? '已复制' : `复制 ${replyFormat.toUpperCase()}`}
                  </button>
                </div>
              </div>
              <pre className="weq-dp-payload">
                {replyFormat === 'hex' ? result.replyHex : result.replyBase64}
              </pre>
            </>
          ) : null}
        </div>
      ) : null}

      {history.length > 0 ? (
        <div className="weq-dp-history">
          <div className="weq-dp-row">
            <span className="weq-wtools-rv-label">本次记录（{history.length}，仅存内存）</span>
            <button
              type="button"
              className="weq-wtools-rv-btn"
              onClick={() => {
                setHistory([]);
                setSelectedId(null);
              }}
            >
              清空记录
            </button>
          </div>
          <div className="weq-dp-history-list">
            {history.map((entry) => {
              const active = selected?.id === entry.id;
              return (
                <div key={entry.id} className={`weq-dp-history-item${active ? ' is-on' : ''}`}>
                  <button
                    type="button"
                    className="weq-dp-history-select"
                    aria-pressed={active}
                    onClick={() => setSelectedId(entry.id)}
                  >
                    <span className="weq-dp-history-main">
                      <span
                        className={`weq-dp-dot${
                          !entry.result.ok
                            ? ' is-err'
                            : entry.result.replyBytes === 0
                              ? ''
                              : ' is-ready'
                        }`}
                        aria-hidden
                      />
                      <span className="weq-dp-history-cmd">{entry.result.wireCommand}</span>
                      <span>
                        {entry.result.sign.needSign ? `签m${entry.result.sign.mode}` : '不签'}
                      </span>
                    </span>
                    <span className="weq-dp-history-meta">
                      <span>
                        {entry.result.replyBytes} B · {entry.result.elapsedMs} ms
                      </span>
                      <span>{formatClock(entry.at)}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="weq-wtools-rv-btn"
                    onClick={() => restoreEntry(entry)}
                  >
                    填入
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
