/**
 * Misc database (misc.db).
 */

import { stat } from 'node:fs/promises';
import { ProtoMsg } from '@weq/codec';
import {
  OnlineStatusBody,
  OnlineStatusCustomWire,
  OnlineStatusWeatherWire,
} from '@weq/codec/proto/profile/48902';
import { QqDb } from '../qq_db';

function parseWeather(bytes: Uint8Array): OnlineStatusWeather | undefined {
  try {
    const raw = new ProtoMsg(OnlineStatusWeatherWire).decode(bytes);
    const condition = raw.condition ?? '';
    const city = raw.city ?? '';
    const district = raw.district ?? '';
    const tip = raw.tip ?? '';
    if (!condition && !city && !district && !tip) return undefined;
    const temperature = Number(raw.temperature);
    return {
      condition,
      conditionCode: raw.conditionCode ?? '',
      regionCode: raw.regionCode ?? 0,
      observedAt: raw.observedAt ?? 0,
      city,
      district,
      temperature: Number.isFinite(temperature) ? temperature : 0,
      tip,
    };
  } catch {
    return undefined;
  }
}

function parseBattery(value: number | undefined): OnlineStatusBattery | undefined {
  if (value === undefined) return undefined;
  const percent = value & 0x7f;
  if (percent > 100) return undefined;
  return { percent, charging: (value & 0x80) !== 0 };
}

export class MiscDb extends QqDb {
  /**
   * Fetch online status for a specific user UID.
   */
  async getUserOnlineStatus(uid: string): Promise<OnlineStatusData | null> {
    // 精简备份可缺整个库。先检查文件，避免为可选状态打开或创建空库。
    try {
      await stat(this.dbPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (!(await this.hasTable('online_status_kv_table'))) return null;
    const rows = await this.query('SELECT "48902" FROM online_status_kv_table WHERE "48901" = ?', [
      uid,
    ]);
    if (!rows || rows.length === 0 || !rows[0]) return null;

    const blob = rows[0][0] as Uint8Array;
    if (!blob) return null;

    const decoded = new ProtoMsg(OnlineStatusBody).decode(blob);
    const detail = decoded.status?.detail;
    if (!detail) return null;

    let customStatus: OnlineStatusData['customStatus'];
    if (detail.subType === 2000 && detail.extendedPayload) {
      try {
        const custom = new ProtoMsg(OnlineStatusCustomWire).decode(detail.extendedPayload);
        // 不带表情的文字也有效。protobuf 会省略值为 0 的字段，0 本身是有效的笑脸编号。
        if (custom.text !== undefined || custom.faceType !== undefined)
          customStatus = {
            faceId: custom.faceId ?? 0,
            text: custom.text ?? '',
            faceType: custom.faceType ?? 0,
          };
      } catch {
        // 扩展字段损坏时仍展示基础状态。
      }
    }

    const weather =
      detail.subType === 1030 && detail.extendedPayload
        ? parseWeather(detail.extendedPayload)
        : undefined;
    const battery = detail.subType === 1000 ? parseBattery(detail.batteryStatus) : undefined;

    return {
      uin: detail.uin?.toString() ?? '',
      uid: detail.uid ?? '',
      type: detail.type ?? 0,
      subType: detail.subType ?? 0,
      statusName: detail.statusName ?? '',
      customStatus,
      ...(weather ? { weather } : {}),
      ...(battery ? { battery } : {}),
    };
  }
}

export interface OnlineStatusWeather {
  condition: string;
  conditionCode: string;
  regionCode: number;
  observedAt: number;
  city: string;
  district: string;
  temperature: number;
  tip: string;
}

export interface OnlineStatusBattery {
  percent: number;
  charging: boolean;
}

export interface OnlineStatusData {
  uin: string;
  uid: string;
  type: number;
  subType: number;
  statusName: string;
  customStatus?: { faceId: number; text: string; faceType: number };
  weather?: OnlineStatusWeather;
  battery?: OnlineStatusBattery;
}
