/**
 * FSU alarmReport 原始上行报文归档
 *
 * 目的：在协议校验（报文大小 / JSON / 信封 / 过期过滤）之前，把 Topic 方法为
 * alarmReport 的上行原始报文完整落盘，用于追溯告警产生、消除、重复上报及异常报文。
 *
 * 存储约定：
 *   - 目录：${DB_PATH 所在目录}/raw-alarm-reports
 *          生产容器内 DB_PATH=/app/data/fsu.db → /app/data/raw-alarm-reports
 *          （宿主机 /data/fsu-data 已挂载到 /app/data）
 *   - 文件：按平台接收时间的 UTC 日期分文件，YYYY-MM-DD.jsonl.gz
 *   - 格式：每条记录一行 JSON（UTF-8），以独立 gzip member 追加到当日文件。
 *          多个 gzip member 串联是合法 gzip（RFC 1952），Node zlib.gunzipSync /
 *          gunzip / zcat 均可一次性完整解压；这样无需每条都重写整日文件。
 *   - 保留：最近 90 天（按文件名 UTC 日期判断）
 *   - 上限：归档文件总大小严格不超过 1GB：每次追加前在串行队列内基于精确文件总大小
 *          与本次压缩数据大小判断；超限时优先删除最早归档文件；仍放不下则跳过新记录。
 *
 * 约束：
 *   - 只使用 Node.js 内置模块；
 *   - 调用入口同步复制原始 payload，异步 gzip 压缩（不阻塞 MQTT 消息处理），
 *     不改动原始 payload，也不转 JSON 再序列化原始内容；
 *   - 所有读取/写入/清理都在串行队列内完成，检查和追加是不可被打断的过程；
 *   - 只统计、只删除符合合法 UTC 日期归档命名的普通文件，绝不触碰其它文件或数据库；
 *   - 所有异常在模块内部捕获并记录错误日志（不打印 payload 内容），调用方继续既有流程。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

/** 归档子目录名（位于数据目录下） */
export const RAW_ALARM_ARCHIVE_DIRNAME = 'raw-alarm-reports';
/** 归档总空间上限：1GB */
export const RAW_ALARM_ARCHIVE_MAX_BYTES = 1024 * 1024 * 1024;
/** 归档保留天数 */
export const RAW_ALARM_ARCHIVE_RETENTION_DAYS = 90;

/** 全目录扫描/过期清理的节流间隔（毫秒）；容量判断不依赖它 */
const DEFAULT_SCAN_INTERVAL_MS = 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface RawAlarmReportInput {
  /** 完整 MQTT Topic */
  topic: string;
  /** topic 解析出的网关 ID（已规范化，可能为 null） */
  gwId: string | null;
  /** 原始 MQTT payload（完整原始字节） */
  payload: Buffer;
  /** 平台接收时间（默认取当前时间；测试可注入） */
  receivedAt?: Date;
}

export interface RawAlarmArchiveRecord {
  /** 平台接收时间（UTC ISO 8601） */
  receivedAt: string;
  /** 完整 MQTT Topic */
  topic: string;
  /** 网关 ID */
  gwId: string | null;
  /** 原始 payload 的 Base64 */
  payloadBase64: string;
  /** 原始 payload 字节长度 */
  payloadLength: number;
}

export interface RawAlarmArchiveOptions {
  directory?: string;
  maxBytes?: number;
  retentionDays?: number;
  /** 全目录扫描/过期清理的节流间隔（毫秒） */
  scanIntervalMs?: number;
  /** 时钟（测试可注入固定时间） */
  clock?: () => Date;
  /** 压缩实现（默认 Node zlib.gzip 异步；测试可注入失败场景） */
  compress?: (buf: Buffer) => Promise<Buffer>;
}

interface ArchiveFileEntry {
  name: string;
  date: string;
  size: number;
}

/** 记录产生时同步冻结的快照（payload 已复制，异步阶段不受外部修改影响） */
interface ArchiveSnapshot {
  topic: string;
  gwId: string | null;
  payload: Buffer;
  receivedAtIso: string;
  date: string;
}

interface PreparedRecord {
  date: string;
  gz: Buffer;
}

function normalizePositive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function logArchiveError(message: string, err?: unknown): void {
  const detail = err instanceof Error
    ? err.message
    : (err !== undefined && err !== null ? String(err) : '');
  console.error(`[raw-alarm-archive] ${message}${detail ? `: ${detail}` : ''}`);
}

/**
 * 校验并解析归档文件名中的 UTC 日期。
 * 非法日期（如 2026-02-30、2026-13-01、9999-99-99）返回 null：
 * 这类文件一律不统计、不清理、不删除，避免异常文件名触发误删除。
 */
function parseArchiveFileName(name: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})\.jsonl\.gz$/.exec(name);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function gzipAsync(buf: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.gzip(buf, (err, result) => {
      if (err) reject(err);
      else resolve(result);
    });
  });
}

/**
 * 单个归档器：同步快照 + 异步压缩 + 串行写队列 + 精确字节计数 + 节流过期清理
 */
export class RawAlarmArchive {
  readonly directory: string;
  readonly maxBytes: number;
  readonly retentionDays: number;
  readonly scanIntervalMs: number;
  private readonly clock: () => Date;
  private readonly compress: (buf: Buffer) => Promise<Buffer>;

  /** 所有压缩结果写入/目录扫描/清理都在该 Promise 链上串行 */
  private queue: Promise<void> = Promise.resolve();

  /** 归档文件精确清单（name → 条目）；仅在串行队列内读写 */
  private files = new Map<string, ArchiveFileEntry>();
  /** 归档文件总字节数（由清单精确维护，追加成功后才增加） */
  private totalBytes = 0;
  /** 是否已完成至少一次目录扫描（首次写入前必扫） */
  private inventoryReady = false;
  /** 最近一次全目录扫描/过期清理时间（仅用于节流清理） */
  private lastScanAt = 0;

  constructor(options: RawAlarmArchiveOptions = {}) {
    this.directory = path.resolve(options.directory ?? RAW_ALARM_ARCHIVE_DIRNAME);
    this.maxBytes = normalizePositive(options.maxBytes, RAW_ALARM_ARCHIVE_MAX_BYTES);
    this.retentionDays = normalizePositive(options.retentionDays, RAW_ALARM_ARCHIVE_RETENTION_DAYS);
    this.scanIntervalMs = normalizePositive(options.scanIntervalMs, DEFAULT_SCAN_INTERVAL_MS);
    this.clock = options.clock ?? (() => new Date());
    this.compress = options.compress ?? gzipAsync;
  }

  /** 等待已排队的归档任务全部完成 */
  flush(): Promise<void> {
    return this.queue.then(() => undefined);
  }

  /**
   * 归档一条原始报文。返回的 Promise 不会 reject：
   * 成功写入返回 true；任何失败（目录不可建、压缩失败、空间不足、写盘失败等）
   * 记录错误并返回 false。
   *
   * 同步阶段立即复制原始 payload 并冻结接收时间，因此：
   *   - 调用方可立即继续原有业务流程（不等待压缩/写盘）；
   *   - 异步压缩期间原始 Buffer 被外部修改也不会影响归档内容。
   */
  record(input: RawAlarmReportInput): Promise<boolean> {
    const snapshot = this.snapshot(input);
    if (!snapshot) return Promise.resolve(false);

    const run = this.queue.then(() => this.compressAndWrite(snapshot));
    this.queue = run.then(() => undefined, () => undefined);
    return run.catch((err) => {
      logArchiveError('归档写入异常', err);
      return false;
    });
  }

  /** 同步冻结快照：复制原始字节 + 固定接收时间与 UTC 日期 */
  private snapshot(input: RawAlarmReportInput): ArchiveSnapshot | null {
    try {
      const payload = input.payload;
      if (!Buffer.isBuffer(payload)) {
        logArchiveError('归档失败：payload 不是 Buffer');
        return null;
      }
      const receivedAt = input.receivedAt ?? this.clock();
      if (!(receivedAt instanceof Date) || Number.isNaN(receivedAt.getTime())) {
        logArchiveError('归档失败：receivedAt 非法');
        return null;
      }
      const receivedAtIso = new Date(receivedAt.getTime()).toISOString();
      const date = receivedAtIso.slice(0, 10);
      if (parseArchiveFileName(`${date}.jsonl.gz`) !== date) {
        logArchiveError('归档失败：UTC 日期非法');
        return null;
      }
      return {
        topic: input.topic,
        gwId: input.gwId ?? null,
        payload: Buffer.from(payload), // 立即复制，隔离外部修改
        receivedAtIso,
        date,
      };
    } catch (err) {
      logArchiveError('归档快照失败', err);
      return null;
    }
  }

  private async compressAndWrite(snapshot: ArchiveSnapshot): Promise<boolean> {
    let prepared: PreparedRecord;
    try {
      const record: RawAlarmArchiveRecord = {
        receivedAt: snapshot.receivedAtIso,
        topic: snapshot.topic,
        gwId: snapshot.gwId,
        // 直接编码原始字节，不做 JSON 二次序列化
        payloadBase64: snapshot.payload.toString('base64'),
        payloadLength: snapshot.payload.length,
      };
      const line = `${JSON.stringify(record)}\n`;
      const gz = await this.compress(Buffer.from(line, 'utf8'));
      prepared = { date: snapshot.date, gz };
    } catch (err) {
      logArchiveError('压缩归档记录失败', err);
      return false;
    }
    return this.writePrepared(prepared);
  }

  private async writePrepared(prepared: PreparedRecord): Promise<boolean> {
    const clockMs = this.clock().getTime();
    const nowMs = Number.isFinite(clockMs) ? clockMs : Date.now();

    try {
      await fs.promises.mkdir(this.directory, { recursive: true });
    } catch (err) {
      logArchiveError(`创建归档目录失败: ${this.directory}`, err);
      return false;
    }

    try {
      // 首次写入前必须完整扫描一次；之后仅按间隔做全目录扫描/过期清理。
      // 容量判断始终使用串行队列内精确维护的 totalBytes，不依赖扫描间隔。
      if (!this.inventoryReady || nowMs - this.lastScanAt >= this.scanIntervalMs) {
        await this.refreshInventory(nowMs);
      }

      if (prepared.gz.length > this.maxBytes) {
        logArchiveError(
          `单条记录压缩后 ${prepared.gz.length} 字节超过归档上限 ${this.maxBytes} 字节，已跳过`
        );
        return false;
      }

      const fileName = `${prepared.date}.jsonl.gz`;
      const filePath = path.join(this.directory, fileName);

      // 追加前核对目标文件真实大小（防外部变动 / 上次异常残留导致统计漂移）
      try {
        const targetStat = await fs.promises.lstat(filePath);
        if (!targetStat.isFile()) {
          logArchiveError(`归档目标不是普通文件，已跳过: ${fileName}`);
          this.inventoryReady = false;
          return false;
        }
        this.upsertEntry(fileName, prepared.date, targetStat.size);
      } catch (err: any) {
        if (err?.code === 'ENOENT') {
          this.removeEntry(fileName);
        } else {
          this.inventoryReady = false;
          logArchiveError(`读取归档目标文件信息失败: ${fileName}`, err);
          return false;
        }
      }

      // 严格容量检查：先基于精确统计判断，不足时强制重扫并以真实大小为准
      if (this.totalBytes + prepared.gz.length > this.maxBytes) {
        await this.refreshInventory(nowMs);
        if (this.totalBytes + prepared.gz.length > this.maxBytes) {
          // 优先删除最早的归档文件；删除失败的文件保持计数，继续尝试下一个。
          // 禁止删除当前正在写入的目标日期文件：否则当天已归档的历史记录会全部丢失。
          const candidates = Array.from(this.files.values())
            .filter((entry) => entry.name !== fileName)
            .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.name.localeCompare(b.name)));
          for (const entry of candidates) {
            if (this.totalBytes + prepared.gz.length <= this.maxBytes) break;
            const full = path.join(this.directory, entry.name);
            try {
              await fs.promises.unlink(full);
              this.removeEntry(entry.name);
            } catch (err: any) {
              if (err?.code === 'ENOENT') {
                this.removeEntry(entry.name);
              } else {
                logArchiveError(`清理最早归档文件失败: ${entry.name}`, err);
              }
            }
          }
        }
        if (this.totalBytes + prepared.gz.length > this.maxBytes) {
          logArchiveError(
            `归档空间不足（已用 ${this.totalBytes}B + 新记录 ${prepared.gz.length}B ` +
            `> 上限 ${this.maxBytes}B），已跳过新记录`
          );
          return false;
        }
      }

      try {
        await fs.promises.appendFile(filePath, prepared.gz);
      } catch (err) {
        // 追加失败（可能留下部分字节）：不增加容量计数，强制重扫校正真实总大小
        logArchiveError(`写入归档文件失败: ${filePath}`, err);
        this.inventoryReady = false;
        this.lastScanAt = 0;
        try {
          await this.refreshInventory(nowMs);
        } catch (rescanErr) {
          logArchiveError('追加失败后刷新归档目录统计失败', rescanErr);
        }
        return false;
      }

      // 仅追加成功后按文件真实大小更新计数（不凭猜测增加）
      try {
        const afterStat = await fs.promises.lstat(filePath);
        if (afterStat.isFile()) {
          this.upsertEntry(fileName, prepared.date, afterStat.size);
        } else {
          this.inventoryReady = false;
          this.lastScanAt = 0;
        }
      } catch (err) {
        logArchiveError(`追加后校验归档文件大小失败: ${filePath}`, err);
        this.inventoryReady = false;
        this.lastScanAt = 0;
        try {
          await this.refreshInventory(nowMs);
        } catch (rescanErr) {
          logArchiveError('追加后刷新归档目录统计失败', rescanErr);
        }
      }
      return true;
    } catch (err) {
      this.inventoryReady = false;
      this.lastScanAt = 0;
      logArchiveError('归档失败', err);
      return false;
    }
  }

  private upsertEntry(name: string, date: string, size: number): void {
    const prev = this.files.get(name);
    if (prev) this.totalBytes = Math.max(0, this.totalBytes - prev.size);
    this.files.set(name, { name, date, size });
    this.totalBytes += size;
  }

  private removeEntry(name: string): void {
    const prev = this.files.get(name);
    if (prev) {
      this.totalBytes = Math.max(0, this.totalBytes - prev.size);
      this.files.delete(name);
    }
  }

  /**
   * 扫描归档目录：清理超过保留期的合法归档文件，并重建精确清单与总字节数。
   * 只处理日期合法且为普通文件（非符号链接/目录）的归档命名文件；
   * 异常日期文件名、其它文件一律不统计、不删除。
   */
  private async refreshInventory(nowMs: number): Promise<void> {
    const cutoffDate = new Date(nowMs - this.retentionDays * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);

    let names: string[];
    try {
      names = await fs.promises.readdir(this.directory);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        this.files.clear();
        this.totalBytes = 0;
        this.inventoryReady = true;
        this.lastScanAt = nowMs;
        return;
      }
      throw err;
    }

    const entries = new Map<string, ArchiveFileEntry>();
    let total = 0;
    for (const name of names) {
      const date = parseArchiveFileName(name);
      if (!date) continue; // 非归档命名 / 异常日期文件名：不统计也不删除
      const full = path.join(this.directory, name);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(full);
      } catch (err: any) {
        if (err?.code === 'ENOENT') continue;
        logArchiveError(`读取归档文件信息失败: ${name}`, err);
        continue;
      }
      if (!stat.isFile()) continue; // 目录 / 符号链接等不触碰

      if (date < cutoffDate) {
        try {
          await fs.promises.unlink(full);
          continue;
        } catch (err) {
          logArchiveError(`清理过期归档文件失败: ${name}`, err);
          // 清理失败则继续按其占用空间统计
        }
      }
      entries.set(name, { name, date, size: stat.size });
      total += stat.size;
    }

    this.files = entries;
    this.totalBytes = total;
    this.inventoryReady = true;
    this.lastScanAt = nowMs;
  }
}

// ============================================================
// 默认归档器（生产使用）
// ============================================================

function positiveNumberEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/**
 * 解析归档目录：优先 RAW_ALARM_ARCHIVE_DIR（测试/覆盖用），
 * 否则取 DB_PATH 所在目录下的 raw-alarm-reports
 * （生产容器 DB_PATH=/app/data/fsu.db → /app/data/raw-alarm-reports）。
 */
export function resolveRawAlarmArchiveDir(): string {
  const override = String(process.env.RAW_ALARM_ARCHIVE_DIR ?? '').trim();
  if (override) return path.resolve(override);
  const dbPath = String(process.env.DB_PATH ?? '').trim() || './data/fsu.db';
  return path.join(path.dirname(path.resolve(dbPath)), RAW_ALARM_ARCHIVE_DIRNAME);
}

let defaultArchive: RawAlarmArchive | null = null;
let defaultArchiveKey = '';

function getDefaultArchive(): RawAlarmArchive {
  const directory = resolveRawAlarmArchiveDir();
  const maxBytes = positiveNumberEnv('RAW_ALARM_ARCHIVE_MAX_BYTES', RAW_ALARM_ARCHIVE_MAX_BYTES);
  const retentionDays = positiveNumberEnv('RAW_ALARM_ARCHIVE_RETENTION_DAYS', RAW_ALARM_ARCHIVE_RETENTION_DAYS);
  const key = `${directory}\u0000${maxBytes}\u0000${retentionDays}`;
  if (!defaultArchive || defaultArchiveKey !== key) {
    defaultArchive = new RawAlarmArchive({ directory, maxBytes, retentionDays });
    defaultArchiveKey = key;
  }
  return defaultArchive;
}

/**
 * 归档一条 alarmReport 原始上行报文（默认归档器）。
 * 同步阶段完成 payload 复制与时间冻结，压缩/写盘异步执行；
 * 永不 reject；失败仅记录错误日志，由调用方继续原有业务流程。
 */
export function archiveRawAlarmReport(input: RawAlarmReportInput): Promise<boolean> {
  try {
    return getDefaultArchive().record(input);
  } catch (err) {
    logArchiveError('归档器初始化失败', err);
    return Promise.resolve(false);
  }
}

/** 等待默认归档器已排队任务完成 */
export async function flushRawAlarmArchive(): Promise<void> {
  if (defaultArchive) await defaultArchive.flush();
}

/** 重置默认归档器状态（仅测试使用：切换环境变量后重新初始化） */
export function resetRawAlarmArchiveForTests(): void {
  defaultArchive = null;
  defaultArchiveKey = '';
}
