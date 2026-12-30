import { ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  CALL_AUDIO_PORT_CHANNEL,
  CALL_AUDIO_PUSH_CHANNEL,
  CALL_AUDIO_SUBSCRIBE_CHANNEL,
  CALL_AUDIO_SYSTEM_PUSH_CHANNEL,
  GROUP_AUDIO_PORT_CHANNEL,
  GROUP_AUDIO_PUSH_CHANNEL,
  GROUP_AUDIO_SUBSCRIBE_CHANNEL,
  type CallAudioBridge,
} from '../shared/call_audio_ipc';

type AudioPort = IpcRendererEvent['ports'][number];

let nextC2cSubscription = 0;
const pendingC2cPorts = new Map<number, (port: AudioPort) => void>();
ipcRenderer.on(CALL_AUDIO_PORT_CHANNEL, (event, subscription: number) => {
  const [port] = event.ports;
  if (!port) return;
  const connect = pendingC2cPorts.get(subscription);
  pendingC2cPorts.delete(subscription);
  if (connect) connect(port);
  else {
    port.postMessage('close');
    port.close();
  }
});

let nextGroupSubscription = 0;
const pendingGroupPorts = new Map<number, (port: AudioPort) => void>();
ipcRenderer.on(GROUP_AUDIO_PORT_CHANNEL, (event, subscription: number) => {
  const [port] = event.ports;
  if (!port) return;
  const connect = pendingGroupPorts.get(subscription);
  pendingGroupPorts.delete(subscription);
  if (connect) connect(port);
  else {
    port.postMessage('close');
    port.close();
  }
});

export const callAudioBridge: CallAudioBridge = {
  pushAudio(frame): void {
    ipcRenderer.send(CALL_AUDIO_PUSH_CHANNEL, frame);
  },
  pushSystemAudio(pcm): void {
    ipcRenderer.send(CALL_AUDIO_SYSTEM_PUSH_CHANNEL, pcm);
  },
  subscribeCallAudio(onFrame): () => void {
    const subscription = ++nextC2cSubscription;
    let port: AudioPort | undefined;
    pendingC2cPorts.set(subscription, (received) => {
      port = received;
      received.onmessage = ({ data }: { data: unknown }) => {
        if (data instanceof Uint8Array) onFrame(data);
        else if (ArrayBuffer.isView(data)) {
          onFrame(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        }
      };
    });
    ipcRenderer.send(CALL_AUDIO_SUBSCRIBE_CHANNEL, subscription);
    return () => {
      pendingC2cPorts.delete(subscription);
      if (!port) return;
      port.postMessage('close');
      port.close();
      port = undefined;
    };
  },
  pushGroupAudio(frame): void {
    ipcRenderer.send(GROUP_AUDIO_PUSH_CHANNEL, frame);
  },
  subscribeGroupAudio(id, onFrame): () => void {
    const subscription = ++nextGroupSubscription;
    let port: AudioPort | undefined;
    pendingGroupPorts.set(subscription, (received) => {
      port = received;
      received.onmessage = ({ data }: { data: unknown }) => {
        if (!data || typeof data !== 'object') return;
        const payload = data as { uin?: unknown; pcm?: unknown };
        if (typeof payload.uin !== 'number') return;
        const pcm =
          payload.pcm instanceof Uint8Array
            ? payload.pcm
            : ArrayBuffer.isView(payload.pcm)
              ? new Uint8Array(payload.pcm.buffer, payload.pcm.byteOffset, payload.pcm.byteLength)
              : null;
        if (pcm) onFrame({ uin: payload.uin, pcm });
      };
    });
    ipcRenderer.send(GROUP_AUDIO_SUBSCRIBE_CHANNEL, id, subscription);
    return () => {
      pendingGroupPorts.delete(subscription);
      if (!port) return;
      port.postMessage('close');
      port.close();
      port = undefined;
    };
  },
};
