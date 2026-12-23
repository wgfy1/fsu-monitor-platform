/**
 * FSU alarmReport 原始 MQTT 报文归档测试（独立临时目录，不连 MQTT / 不碰生产库）
 *
 * 覆盖：
 *   1. 只有 alarmReport 上行报文被归档
 *   2. 其它 FSU 方法（login/heartbeat/dataReport/ntp/uploadDevInfo/下行响应）不归档
 *   3. 原始 payload 字节完全一致（base64 可还原，原 Buffer 不被修改）
 *   4. Topic、网关 ID、接收时间（UTC ISO 8601）正确
 *   5. 文件按 UTC 日期区分（跨 UTC 零点）
 *   6. gzip 可完整解压，多条记录（含并发写入）可完整读取
 *   7. 超过 90 天的归档文件被清理，且不触碰非归档文件
 *   8. 达到容量上限时清理最早文件、不无限增长；无法腾出空间时跳过并记录错误
 *   9. 归档写入失败不影响原有告警处理流程
 *  10. 报文过期 / JSON 非法 / 信封非法时仍在前置入口完成归档
 *
 * 运行：cd backend && node scripts/test-raw-alarm-archive.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fsu-raw-alarm-archive-test-'));
const dbPath = path.join(tmpRoot, 'test.db');
const archiveDir = path.join(tmpRoot, 'raw-alarm-reports');

// 必须在加载后端模块前设置（env.ts 在模块求值时执行数据目录自检）
process.env.NODE_ENV = 'test';
process.env.DB_PATH = dbPath;
process.env.RAW_ALARM_ARCHIVE_DIR = archiveDir;
process.env.MQTT_MESSAGE_EXPIRE_SECONDS = '3';

require('ts-node/register');
const database = require('../src/models/database').default;
const fsu = require('../src/protocols/fsu');
const archiveMod = require('../src/protocols/fsu/rawAlarmArchive');

const {
  RawAlarmArchive,
  archiveRawAlarmReport,
  flushRawAlarmArchive,
  resolveRawAlarmArchiveDir,
  RAW_ALARM_ARCHIVE_DIRNAME,
  RAW_ALARM_ARCHIVE_MAX_BYTES,
  RAW_ALARM_ARCHIVE_RETENTION_DAYS,
} = archiveMod;
const { routeUplink, registerPublisher, upsertLoginSession, clearSessions } = fsu;

let failed = 0;
function check(ok, message, actual) {
  if (ok) console.log(`  ✅ ${message}`);
  else {
    console.error(`  ❌ ${message}${actual !== undefined ? ` | actual=${JSON.stringify(actual)}` : ''}`);
    failed += 1;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gzFileRe = /^(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/;

/** 读取目录下全部归档文件并完整解压解析 */
function readArchiveDir(dir) {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((n) => gzFileRe.test(n)).sort();
  return files.map((name) => {
    const raw = fs.readFileSync(path.join(dir, name));
    const magicOk = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
    const text = zlib.gunzipSync(raw).toString('utf8');
    const lines = text.split('\n').filter((l) => l.length > 0);
    return {
      name,
      magicOk,
      raw,
      records: lines.map((l) => JSON.parse(l)),
    };
  });
}

function readAllRecords(dir) {
  return readArchiveDir(dir).flatMap((f) => f.records);
}

function allFiles(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function freshDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

/** 捕获 console.error 文本，用于验证错误日志（同时不污染测试输出） */
async function captureErrors(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines;
}

const GW = '00534a000282';
const GW_TOPIC_COLON = '00:53:4A:00:02:82';
const published = [];

function alarmBody(overrides = {}) {
  return {
    id: overrides.id ?? `id-${Math.random().toString(16).slice(2)}`,
    timestamp: overrides.timestamp ?? Date.now(),
    method: 'alarmReport',
    params: {
      alarmFlag: 1,
      alarmLevel: 2,
      alarmTime: Math.floor(Date.now() / 1000),
      devId: '1246001',
      // 每个用例使用独立测点，避免新唯一性规则（device+type+meterId 只允许
      // 一条未解决告警）把本脚本后续用例的成功告警误判为重复上报。
      meterId: overrides.meterId ?? `arch-${Math.random().toString(16).slice(2)}`,
      serialNo: overrides.serialNo ?? 9000000,
      isHistory: 0,
      ...(overrides.params ?? {}),
    },
  };
}

async function dbAlarmCountBySerial(serialNo) {
  const row = await database.get(
    'SELECT COUNT(*) AS c FROM alarms WHERE serial_no = ?', [String(serialNo)]
  );
  return row ? row.c : 0;
}

async function main() {
  await database.ready;
  clearSessions();
  upsertLoginSession({ gwId: GW, clientId: GW, version: 'v1', now: Date.now() });
  registerPublisher(async (topic, payload, qos) => {
    published.push({ topic, payload: Buffer.from(payload), qos });
  });

  // ==========================================================
  console.log('\n[1-4] alarmReport 归档内容 + 其它方法不归档');
  // ==========================================================
  {
    // 使用带空白/非 ASCII 的合法 JSON 原文（验证原始字节而非重新序列化）
    const rawText = '{\n  "id": "raw-001", "timestamp": ' + Date.now() +
      ', "method": "alarmReport", "params": {\n' +
      '    "alarmFlag": 1, "alarmLevel": 3, "alarmTime": ' + Math.floor(Date.now() / 1000) + ',\n' +
      '    "devId": "1246001", "meterId": "7", "serialNo": 9000001, "isHistory": 0 },\n' +
      '  "note": "中文\\u4e2d\\u6587 及  多余空格"  \n}\n';
    const payload = Buffer.from(rawText, 'utf8');
    const payloadCopy = Buffer.from(payload);
    const before = Date.now();
    // Topic 使用带冒号大写的 gwId，验证规范化后的网关 ID
    const topic = `gw/v1/alarmReport/${GW_TOPIC_COLON}`;
    const handled = await routeUplink(topic, payload, GW);
    const after = Date.now();
    await flushRawAlarmArchive();

    check(handled === true, '合法 alarmReport 由协议层处理');
    check(payload.equals(payloadCopy), '原始 payload Buffer 未被修改');

    const records = readAllRecords(archiveDir);
    const rec = records.find((r) => r.topic === topic);
    check(!!rec, 'Topic 精确匹配的记录已归档');
    check(rec && rec.payloadLength === payload.length, 'payload 字节长度正确', rec && rec.payloadLength);
    check(
      rec && Buffer.from(rec.payloadBase64, 'base64').equals(payload),
      'payload Base64 还原后与原始字节完全一致'
    );
    check(rec && rec.gwId === GW, '网关 ID 正确（规范化：去冒号小写）', rec && rec.gwId);
    check(
      rec && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(rec.receivedAt),
      '接收时间为 UTC ISO 8601 格式',
      rec && rec.receivedAt
    );
    const recMs = rec ? Date.parse(rec.receivedAt) : NaN;
    check(recMs >= before - 50 && recMs <= after + 50, '接收时间在调用时间窗口内', { recMs, before, after });
    check(
      rec && rec.receivedAt.slice(0, 10) === new Date(recMs).toISOString().slice(0, 10),
      '记录归入 UTC 日期文件'
    );

    // 其它方法 / Topic：都不应产生归档记录
    const beforeRecords = readAllRecords(archiveDir).length;
    await routeUplink(`gw/v1/heartbeat/${GW}`, Buffer.from(JSON.stringify({
      id: 'hb-1', timestamp: Date.now(), method: 'heartbeat',
      params: { online: ['1246001'], offline: [] },
    })));
    await routeUplink(`gw/v1/dataReport/${GW}`, Buffer.from(JSON.stringify({
      id: 'dr-1', timestamp: Date.now(), method: 'dataReport',
      params: [{ devId: '1246001', isFull: 1, isHistory: 0, meters: [{ meterId: '1', value: '12.3' }] }],
    })));
    await routeUplink(`gw/v1/ntp/${GW}`, Buffer.from(JSON.stringify({
      id: 'ntp-1', timestamp: Date.now(), method: 'ntp', params: { timezone: 'GMT+08:00' },
    })));
    await routeUplink(`gw/v1/uploadDevInfo/${GW}`, Buffer.from(JSON.stringify({
      id: 'up-1', timestamp: Date.now(), method: 'uploadDevInfo', params: [],
    })));
    // 平台下行请求（sc/v1）即使方法名是 alarmReport，也绝不能归档
    const scHandled = await routeUplink(`sc/v1/alarmReport/${GW}`, Buffer.from(JSON.stringify(alarmBody({
      id: 'sc-1', serialNo: 9000002,
    }))));
    // 平台下行请求的响应（gw/v1/getData）不能归档
    await routeUplink(`gw/v1/getData/${GW}`, Buffer.from(JSON.stringify({
      id: 'dlr-1', timestamp: Date.now(), method: 'getData', code: 0, params: [],
    })));
    // 非 FSU Topic
    await routeUplink(`fsu/${GW}/data`, Buffer.from('{"a":1}'));
    await flushRawAlarmArchive();

    check(scHandled === false, 'sc/v1/alarmReport 不进入上行处理');
    const afterRecords = readAllRecords(archiveDir);
    check(afterRecords.length === beforeRecords, '其它 FSU 方法 / 下行报文 / 非 FSU Topic 均未归档', {
      beforeRecords, afterRecords: afterRecords.length,
    });
    check(
      afterRecords.every((r) => /^gw\/v1\/alarmReport\//.test(r.topic)),
      '所有归档记录 Topic 方法均为 alarmReport 上行'
    );
  }

  // ==========================================================
  console.log('\n[5] 按 UTC 日期分文件（跨 UTC 零点）');
  // ==========================================================
  {
    const dir = freshDir('utc-dates');
    const arc = new RawAlarmArchive({
      directory: dir,
      scanIntervalMs: 0,
      clock: () => new Date('2026-12-16T00:00:05.000Z'),
    });
    const p1 = Buffer.from('{"d":"2026-12-15"}', 'utf8');
    const p2 = Buffer.from('{"d":"2026-12-16"}', 'utf8');
    await arc.record({
      topic: 'gw/v1/alarmReport/g1', gwId: 'g1', payload: p1,
      receivedAt: new Date('2026-12-15T23:59:59.999Z'),
    });
    await arc.record({
      topic: 'gw/v1/alarmReport/g1', gwId: 'g1', payload: p2,
      receivedAt: new Date('2026-12-16T00:00:00.000Z'),
    });
    await arc.flush();

    const files = allFiles(dir);
    check(
      JSON.stringify(files) === JSON.stringify(['2026-12-15.jsonl.gz', '2026-12-16.jsonl.gz']),
      '两条记录分别写入各自 UTC 日期文件',
      files
    );
    const parsed = readArchiveDir(dir);
    check(parsed.length === 2 && parsed.every((f) => f.magicOk && f.records.length === 1),
      '两个文件均为有效 gzip 且各含 1 条记录');
    check(
      parsed[0].records[0].receivedAt === '2026-12-15T23:59:59.999Z' &&
      parsed[1].records[0].receivedAt === '2026-12-16T00:00:00.000Z',
      '文件内 receivedAt 与日期对应正确'
    );

    // 并发跨 UTC 零点：异步压缩完成顺序不影响目标日期文件
    const dir2 = freshDir('utc-dates-concurrent');
    const arc2 = new RawAlarmArchive({
      directory: dir2,
      scanIntervalMs: 0,
      clock: () => new Date('2026-12-16T00:00:05.000Z'),
    });
    const boundaryTasks = [];
    for (let i = 0; i < 10; i++) {
      boundaryTasks.push(arc2.record({
        topic: `gw/v1/alarmReport/before-${i}`, gwId: 'g',
        payload: Buffer.from(`before-${i}`),
        receivedAt: new Date(`2026-12-15T23:59:59.${String(i).padStart(3, '0')}Z`),
      }));
      boundaryTasks.push(arc2.record({
        topic: `gw/v1/alarmReport/after-${i}`, gwId: 'g',
        payload: Buffer.from(`after-${i}`),
        receivedAt: new Date(`2026-12-16T00:00:00.${String(i).padStart(3, '0')}Z`),
      }));
    }
    await Promise.all(boundaryTasks);
    await arc2.flush();
    const files2 = allFiles(dir2);
    check(
      JSON.stringify(files2) === JSON.stringify(['2026-12-15.jsonl.gz', '2026-12-16.jsonl.gz']),
      '跨 UTC 零点并发写入仍按日期写入正确文件', files2
    );
    const parsedBoundary = readArchiveDir(dir2);
    const beforeFile = parsedBoundary.find((f) => f.name === '2026-12-15.jsonl.gz');
    const afterFile = parsedBoundary.find((f) => f.name === '2026-12-16.jsonl.gz');
    check(
      beforeFile && afterFile &&
      beforeFile.records.length === 10 && afterFile.records.length === 10 &&
      beforeFile.records.every((r) => r.receivedAt.startsWith('2026-12-15') && r.topic.includes('before-')) &&
      afterFile.records.every((r) => r.receivedAt.startsWith('2026-12-16') && r.topic.includes('after-')),
      '跨 UTC 零点并发记录内容与文件日期一致'
    );
  }

  // ==========================================================
  console.log('\n[6] gzip 完整解压 + 多条记录（并发写入）');
  // ==========================================================
  {
    const dir = freshDir('multi-concurrent');
    const arc = new RawAlarmArchive({ directory: dir, scanIntervalMs: 0 });
    const N = 40;
    const payloads = [];
    const tasks = [];
    for (let i = 0; i < N; i++) {
      // 使用随机字节（可包含非 UTF-8），验证原始字节保存
      const buf = Buffer.concat([Buffer.from(`msg-${i}-`), crypto.randomBytes(64)]);
      payloads.push(buf);
      tasks.push(arc.record({
        topic: `gw/v1/alarmReport/gw${i}`,
        gwId: `gw${i}`,
        payload: buf,
        receivedAt: new Date('2026-12-15T10:00:00.000Z'),
      }));
    }
    const results = await Promise.all(tasks);
    await arc.flush();

    check(results.every((r) => r === true), `${N} 条并发归档全部成功`);
    const files = readArchiveDir(dir);
    check(files.length === 1 && files[0].name === '2026-12-15.jsonl.gz', '并发写入归入同一日期文件');
    check(files[0].magicOk, '文件头为 gzip 魔数 1f 8b');
    check(files[0].records.length === N, `解压后包含全部 ${N} 条记录`, files[0].records.length);
    const byTopic = new Map(files[0].records.map((r) => [r.topic, r]));
    let allBytesMatch = true;
    for (let i = 0; i < N; i++) {
      const rec = byTopic.get(`gw/v1/alarmReport/gw${i}`);
      if (!rec) { allBytesMatch = false; break; }
      const decoded = Buffer.from(rec.payloadBase64, 'base64');
      if (!decoded.equals(payloads[i]) || rec.payloadLength !== payloads[i].length) {
        allBytesMatch = false; break;
      }
    }
    check(allBytesMatch, '并发写入后所有记录原始字节仍完全一致');
  }

  // ==========================================================
  console.log('\n[7] 超过 90 天的归档文件被清理');
  // ==========================================================
  {
    const dir = freshDir('retention');
    fs.mkdirSync(dir, { recursive: true });
    const makeGz = (text) => zlib.gzipSync(Buffer.from(`${JSON.stringify({
      receivedAt: '2026-01-01T00:00:00.000Z', topic: 'old', gwId: 'g',
      payloadBase64: Buffer.from(text).toString('base64'), payloadLength: text.length,
    })}\n`, 'utf8'));

    // now=2026-12-15T12:00:00Z，90 天前按 UTC 日期为 2026-09-16
    fs.writeFileSync(path.join(dir, '2026-09-15.jsonl.gz'), makeGz('too-old'));
    fs.writeFileSync(path.join(dir, '2026-09-16.jsonl.gz'), makeGz('boundary'));
    fs.writeFileSync(path.join(dir, '2026-12-14.jsonl.gz'), makeGz('recent'));
    // 非归档文件不得被删除/统计
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'do not delete');
    fs.writeFileSync(path.join(dir, '2020-01-01.txt'), 'not archive naming');
    fs.writeFileSync(path.join(dir, '2020-01-01.jsonl.gz.bak'), 'not archive naming');

    const arc = new RawAlarmArchive({
      directory: dir,
      scanIntervalMs: 0,
      clock: () => new Date('2026-12-15T12:00:00.000Z'),
    });
    await arc.record({
      topic: 'gw/v1/alarmReport/g', gwId: 'g', payload: Buffer.from('new'),
      receivedAt: new Date('2026-12-15T12:00:00.000Z'),
    });
    await arc.flush();

    const files = allFiles(dir);
    check(!files.includes('2026-09-15.jsonl.gz'), '超过 90 天的归档文件已删除');
    check(files.includes('2026-09-16.jsonl.gz'), '恰好 90 天边界的归档文件保留');
    check(files.includes('2026-12-14.jsonl.gz'), '近期归档文件保留');
    check(files.includes('2026-12-15.jsonl.gz'), '新归档文件已写入');
    check(
      files.includes('keep.txt') &&
      files.includes('2020-01-01.txt') &&
      files.includes('2020-01-01.jsonl.gz.bak'),
      '非归档命名的文件未被删除或触碰'
    );
    const today = readArchiveDir(dir).find((f) => f.name === '2026-12-15.jsonl.gz');
    check(today && today.records.length === 1 && today.records[0].topic === 'gw/v1/alarmReport/g',
      '新归档文件可正常解压读取');
  }

  // ==========================================================
  console.log('\n[8] 达到容量上限：删除最早文件 / 无法腾出空间时跳过并记错误');
  // ==========================================================
  {
    check(RAW_ALARM_ARCHIVE_MAX_BYTES === 1024 * 1024 * 1024, '默认容量上限为 1GB');
    check(RAW_ALARM_ARCHIVE_RETENTION_DAYS === 90, '默认保留 90 天');

    const dir = freshDir('capacity');
    const maxBytes = 10000;
    const clockDate = new Date('2026-12-10T12:00:00.000Z');
    const arc = new RawAlarmArchive({
      directory: dir,
      maxBytes,
      retentionDays: 3650,
      scanIntervalMs: 0,
      clock: () => clockDate,
    });
    const dates = [];
    for (let i = 1; i <= 10; i++) {
      const d = `2026-12-${String(i).padStart(2, '0')}`;
      dates.push(d);
      // 随机字节不可压缩，每条 gzip 后略大于 3000B
      await arc.record({
        topic: `gw/v1/alarmReport/g${i}`, gwId: `g${i}`,
        payload: crypto.randomBytes(3000),
        receivedAt: new Date(`${d}T08:00:00.000Z`),
      });
    }
    await arc.flush();

    const remaining = allFiles(dir);
    const total = remaining.reduce((s, n) => s + fs.statSync(path.join(dir, n)).size, 0);
    check(total <= maxBytes, `归档总大小不超过上限（${total} <= ${maxBytes}）`, total);
    check(remaining.length > 0 && remaining.length < 10, '旧文件被清理，未无限增长', remaining);
    // 优先清理最早文件：保留的应是日期最大的连续若干天
    const keptDates = remaining.map((n) => n.slice(0, 10));
    check(
      JSON.stringify(keptDates) === JSON.stringify(dates.slice(dates.length - remaining.length)),
      '保留的是最新日期的归档文件（最早文件优先被清理）',
      keptDates
    );
    let allReadable = true;
    for (const f of readArchiveDir(dir)) {
      if (!f.magicOk || f.records.length !== 1) allReadable = false;
    }
    check(allReadable, '剩余归档文件均可正常解压');

    // 单条记录超过整个容量上限 → 跳过、记错误日志、不写入
    const dir2 = freshDir('capacity-skip');
    const arc2 = new RawAlarmArchive({
      directory: dir2, maxBytes: 500, scanIntervalMs: 0,
      clock: () => clockDate,
    });
    const marker = 'SECRET_PAYLOAD_MARKER_NOT_IN_LOG';
    let skipped = null;
    const errLines = await captureErrors(async () => {
      skipped = await arc2.record({
        topic: 'gw/v1/alarmReport/g', gwId: 'g',
        payload: Buffer.concat([Buffer.from(marker), crypto.randomBytes(1000)]),
        receivedAt: clockDate,
      });
    });
    check(skipped === false, '无法放入容量上限时跳过新记录（返回 false）');
    check(errLines.some((l) => l.includes('[raw-alarm-archive]')), '记录了归档错误日志');
    check(errLines.every((l) => !l.includes(marker)), '错误日志不包含完整 payload 内容');
    check(allFiles(dir2).length === 0, '跳过时未创建/写入归档文件');

    // 已有文件占满且无更早文件可清理（今日文件自身超限后再次写入会删除旧文件再写或跳过）
    const dir3 = freshDir('capacity-single');
    const arc3 = new RawAlarmArchive({
      directory: dir3, maxBytes: 8000, scanIntervalMs: 0, clock: () => clockDate,
    });
    for (let i = 0; i < 5; i++) {
      await arc3.record({
        topic: `gw/v1/alarmReport/g${i}`, gwId: `g${i}`,
        payload: crypto.randomBytes(3000),
        receivedAt: new Date('2026-12-10T08:00:00.000Z'),
      });
    }
    await arc3.flush();
    const size3 = allFiles(dir3).reduce((s, n) => s + fs.statSync(path.join(dir3, n)).size, 0);
    check(allFiles(dir3).length === 1 && size3 <= 8000, '同一天持续写入也始终不超过容量上限', {
      files: allFiles(dir3), size3,
    });
  }

  // ==========================================================
  console.log('\n[9] 归档写入失败不影响原有告警处理流程');
  // ==========================================================
  {
    // 用一个"父路径是普通文件"的目录，使 mkdir 必然失败
    const blocker = path.join(tmpRoot, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const failedDir = path.join(blocker, 'raw-alarm-reports');
    const prevDir = process.env.RAW_ALARM_ARCHIVE_DIR;
    process.env.RAW_ALARM_ARCHIVE_DIR = failedDir;
    published.length = 0;

    const serial = 9000101;
    const body = alarmBody({ id: 'fail-1', serialNo: serial });
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const errLines = await captureErrors(async () => {
      const handled = await routeUplink(`gw/v1/alarmReport/${GW}`, payload, GW);
      check(handled === true, '归档失败时 routeUplink 仍返回 true');
      await flushRawAlarmArchive();
    });
    process.env.RAW_ALARM_ARCHIVE_DIR = prevDir;

    check(errLines.some((l) => l.includes('[raw-alarm-archive]')), '归档失败已记录错误日志');
    const ack = published.find((m) => m.topic === `sc/v1/alarmReport/${GW}`);
    check(!!ack, '仍发送了 alarmReport 响应 ACK');
    check(ack && JSON.parse(ack.payload.toString('utf8')).code === 0, 'ACK code 为 0（业务成功）');
    check(await dbAlarmCountBySerial(serial) === 1, '告警仍正常创建入库');
    check(!fs.existsSync(failedDir), '失败路径未生成归档目录');

    // 直接调用模块函数失败也不抛异常（仍指向失败目录）
    process.env.RAW_ALARM_ARCHIVE_DIR = failedDir;
    const directFalse = await archiveRawAlarmReport({
      topic: 'gw/v1/alarmReport/x', gwId: 'x', payload: Buffer.from('{}'),
    }).catch(() => 'THREW');
    await flushRawAlarmArchive();
    process.env.RAW_ALARM_ARCHIVE_DIR = prevDir;
    check(directFalse !== 'THREW' && directFalse === false, '归档函数失败不 reject');
  }

  // ==========================================================
  console.log('\n[10] 过期 / JSON 非法 / 信封非法仍在前置入口归档');
  // ==========================================================
  {
    process.env.RAW_ALARM_ARCHIVE_DIR = archiveDir;
    await flushRawAlarmArchive();
    const beforeCount = readAllRecords(archiveDir).length;

    // 10a. JSON 非法
    const invalidPayload = Buffer.from('{"method":"alarmReport", 这不是合法JSON', 'utf8');
    const invalidHandled = await routeUplink(`gw/v1/alarmReport/${GW}`, invalidPayload, GW);

    // 10b. 已过期（timestamp 远早于当前时间）
    const expiredSerial = 9000102;
    const expiredPayload = Buffer.from(JSON.stringify(alarmBody({
      id: 'expired-1', serialNo: expiredSerial, timestamp: Date.now() - 60 * 1000,
    })), 'utf8');
    const expiredHandled = await routeUplink(`gw/v1/alarmReport/${GW}`, expiredPayload, GW);

    // 10c. 信封非法（缺少 id）
    const badEnvPayload = Buffer.from(JSON.stringify({
      timestamp: Date.now(), method: 'alarmReport', params: {},
    }), 'utf8');
    await routeUplink(`gw/v1/alarmReport/${GW}`, badEnvPayload, GW);

    // 10d. 报文超限（> 2MB）—— 大小检查前也应已归档
    const oversizedPayload = Buffer.concat([
      Buffer.from('{"method":"alarmReport","pad":"'),
      Buffer.alloc(2097152, 'a'),
      Buffer.from('"}'),
    ]);
    await routeUplink(`gw/v1/alarmReport/${GW}`, oversizedPayload, GW);

    // 10e. topic 缺少 gwId 的 alarmReport 上行报文也能归档
    const noGwPayload = Buffer.from(JSON.stringify(alarmBody({ id: 'nogw-1', serialNo: 9000103 })), 'utf8');
    await routeUplink('gw/v1/alarmReport', noGwPayload, null);

    await flushRawAlarmArchive();

    check(invalidHandled === true, '非法 JSON alarmReport 由入口拒绝（返回 true）');
    check(expiredHandled === true, '过期 alarmReport 由入口丢弃（返回 true）');

    const records = readAllRecords(archiveDir).slice(beforeCount);
    const find = (buf) => records.find((r) =>
      Buffer.from(r.payloadBase64, 'base64').equals(buf)
    );
    const recInvalid = find(invalidPayload);
    const recExpired = find(expiredPayload);
    const recBadEnv = find(badEnvPayload);
    const recOversized = find(oversizedPayload);
    const recNoGw = find(noGwPayload);

    check(!!recInvalid, 'JSON 非法报文仍被归档且字节一致');
    check(!!recExpired, '过期报文仍被归档');
    check(!!recBadEnv, '信封非法报文仍被归档');
    check(!!recOversized && recOversized.payloadLength === oversizedPayload.length,
      '超限报文在大小检查前已归档');
    check(!!recNoGw && recNoGw.gwId === null, '缺少 gwId 的 alarmReport Topic 归档时 gwId 为 null');
    check(await dbAlarmCountBySerial(expiredSerial) === 0, '过期报文仍被丢弃，未创建告警');
    check(await dbAlarmCountBySerial(9000103) === 0, '缺少 gwId 报文未创建告警');

    const archiveFiles = allFiles(archiveDir);
    check(
      archiveFiles.every((n) => gzFileRe.test(n)),
      '归档目录只含归档文件，未生成数据库或其它文件',
      archiveFiles
    );
  }

  // ==========================================================
  console.log('\n[11] 目录解析与自动创建');
  // ==========================================================
  {
    const prevDir = process.env.RAW_ALARM_ARCHIVE_DIR;
    const prevDb = process.env.DB_PATH;
    delete process.env.RAW_ALARM_ARCHIVE_DIR;
    process.env.DB_PATH = path.join(tmpRoot, 'data', 'fsu.db');
    const resolved = resolveRawAlarmArchiveDir();
    check(
      path.basename(resolved) === RAW_ALARM_ARCHIVE_DIRNAME &&
      path.basename(path.dirname(resolved)) === 'data',
      '未设置覆盖时归档目录位于 DB_PATH 同级 raw-alarm-reports',
      resolved
    );
    process.env.RAW_ALARM_ARCHIVE_DIR = prevDir;
    process.env.DB_PATH = prevDb;

    // 归档目录不存在时自动创建
    const autoDir = path.join(freshDir('auto-create'), 'nested', 'raw-alarm-reports');
    const arc = new RawAlarmArchive({ directory: autoDir, scanIntervalMs: 0 });
    await arc.record({
      topic: 'gw/v1/alarmReport/g', gwId: 'g', payload: Buffer.from('x'),
    });
    await arc.flush();
    check(fs.existsSync(autoDir) && allFiles(autoDir).length === 1, '归档目录不存在时自动创建并写入');
  }

  // ==========================================================
  console.log('\n[12] 严格 1GB 硬上限（默认配置，不依赖扫描间隔）');
  // ==========================================================
  {
    // 12a. 已有归档总量已超 1GB（600MB + 500MB，稀疏文件快速构造）→ 追加新记录时删除最早文件
    const dir = freshDir('hard-limit-1gb');
    fs.mkdirSync(dir, { recursive: true });
    const makeSparse = (name, bytes) => {
      const f = path.join(dir, name);
      const fd = fs.openSync(f, 'w');
      try {
        fs.ftruncateSync(fd, bytes);
      } finally {
        fs.closeSync(fd);
      }
    };
    const MB = 1024 * 1024;
    makeSparse('2026-12-13.jsonl.gz', 600 * MB);
    makeSparse('2026-12-14.jsonl.gz', 500 * MB);
    const clockDate = new Date('2026-12-15T12:00:00.000Z');
    // 不传 maxBytes：使用生产默认 1GB；scanIntervalMs 设 1 小时，验证容量不依赖扫描节流
    const arc = new RawAlarmArchive({
      directory: dir,
      retentionDays: 3650,
      scanIntervalMs: 60 * 60 * 1000,
      clock: () => clockDate,
    });
    const ok = await arc.record({
      topic: 'gw/v1/alarmReport/g', gwId: 'g', payload: Buffer.from('new-record'),
      receivedAt: clockDate,
    });
    await arc.flush();
    const leftover = allFiles(dir);
    const total = leftover.reduce((s, n) => s + fs.statSync(path.join(dir, n)).size, 0);
    check(ok === true, '1GB 上限内追加新记录成功');
    check(!leftover.includes('2026-12-13.jsonl.gz'), '超 1GB 时优先删除最早的归档文件');
    check(leftover.includes('2026-12-14.jsonl.gz') && leftover.includes('2026-12-15.jsonl.gz'),
      '较新的归档文件与新记录保留');
    check(total <= RAW_ALARM_ARCHIVE_MAX_BYTES, `总量严格不超过 1GB（${total} <= 1GB）`, total);
    const todayRaw = fs.readFileSync(path.join(dir, '2026-12-15.jsonl.gz'));
    const today = {
      magicOk: todayRaw[0] === 0x1f && todayRaw[1] === 0x8b,
      records: zlib.gunzipSync(todayRaw).toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    };
    check(today.magicOk && today.records.length === 1, '新记录文件可正常解压');

    // 12b. 今日文件已占满 1GB 且无旧文件可清理：禁止删除今日文件，跳过新记录并记录错误
    const dir2 = freshDir('hard-limit-1gb-single');
    fs.mkdirSync(dir2, { recursive: true });
    const todayFile = path.join(dir2, '2026-12-15.jsonl.gz');
    const fd = fs.openSync(todayFile, 'w');
    try { fs.ftruncateSync(fd, RAW_ALARM_ARCHIVE_MAX_BYTES); } finally { fs.closeSync(fd); }
    const arc2 = new RawAlarmArchive({
      directory: dir2,
      retentionDays: 3650,
      scanIntervalMs: 60 * 60 * 1000,
      clock: () => clockDate,
    });
    let ok2 = null;
    const errLines2 = await captureErrors(async () => {
      ok2 = await arc2.record({
        topic: 'gw/v1/alarmReport/g2', gwId: 'g2', payload: Buffer.from('single'),
        receivedAt: clockDate,
      });
      await arc2.flush();
    });
    const size2 = allFiles(dir2).reduce((s, n) => s + fs.statSync(path.join(dir2, n)).size, 0);
    check(ok2 === false, '今日文件占满且无旧文件可清理时跳过新记录');
    check(errLines2.some((l) => l.includes('[raw-alarm-archive]')),
      '今日文件占满跳过时已记录错误日志');
    check(fs.existsSync(todayFile) && fs.statSync(todayFile).size === RAW_ALARM_ARCHIVE_MAX_BYTES,
      '今日文件未被删除或改写');
    check(size2 <= RAW_ALARM_ARCHIVE_MAX_BYTES,
      '今日文件占满跳过时总量仍不超 1GB', { size2 });
  }

  // ==========================================================
  console.log('\n[13] 异常日期文件名不触发误删除');
  // ==========================================================
  {
    const dir = freshDir('bad-date-names');
    fs.mkdirSync(dir, { recursive: true });
    // 合法但过期的文件：应删除
    fs.writeFileSync(path.join(dir, '2020-01-01.jsonl.gz'), zlib.gzipSync(Buffer.from('old\n')));
    // 非法日期 / 非归档命名 / 同名目录：都不统计、不删除
    const protectedFiles = [
      '2026-02-30.jsonl.gz',
      '2026-13-01.jsonl.gz',
      '2020-99-99.jsonl.gz',
      '0000-01-01.jsonl.gz',
      '2026-1-1.jsonl.gz',
      '2020-01-01.jsonl.gz.tmp',
    ];
    for (const n of protectedFiles) {
      fs.writeFileSync(path.join(dir, n), 'do not delete');
    }
    fs.mkdirSync(path.join(dir, '2020-01-02.jsonl.gz'));

    const clockDate = new Date('2026-12-15T12:00:00.000Z');
    const arc = new RawAlarmArchive({
      directory: dir,
      retentionDays: 90,
      scanIntervalMs: 0,
      clock: () => clockDate,
    });
    await arc.record({
      topic: 'gw/v1/alarmReport/g', gwId: 'g', payload: Buffer.from('new'),
      receivedAt: clockDate,
    });
    await arc.flush();

    const files = allFiles(dir);
    check(!files.includes('2020-01-01.jsonl.gz'), '合法过期的归档文件被清理');
    check(
      protectedFiles.every((n) => files.includes(n)),
      '异常日期 / 非归档命名文件未被误删除',
      protectedFiles.filter((n) => !files.includes(n))
    );
    let dirStillExists = false;
    try { dirStillExists = fs.statSync(path.join(dir, '2020-01-02.jsonl.gz')).isDirectory(); } catch { /* ignore */ }
    check(dirStillExists, '与归档同名的目录未被触碰');
    check(files.includes('2026-12-15.jsonl.gz'), '正常归档文件已写入');
  }

  // ==========================================================
  console.log('\n[14] 并发追加严格不突破上限（大扫描间隔）');
  // ==========================================================
  {
    const dir = freshDir('concurrent-bound');
    const maxBytes = 12000;
    const clockDate = new Date('2026-12-15T12:00:00.000Z');
    const arc = new RawAlarmArchive({
      directory: dir,
      maxBytes,
      retentionDays: 3650,
      // 扫描间隔 1 小时：验证并发写入下的容量控制不依赖全目录扫描节流
      scanIntervalMs: 60 * 60 * 1000,
      clock: () => clockDate,
    });
    const tasks = [];
    for (let i = 0; i < 60; i++) {
      tasks.push(arc.record({
        topic: `gw/v1/alarmReport/c${i}`,
        gwId: `c${i}`,
        payload: crypto.randomBytes(700),
        receivedAt: clockDate,
      }));
    }
    const results = await Promise.all(tasks);
    await arc.flush();
    const files = allFiles(dir);
    const total = files.reduce((s, n) => s + fs.statSync(path.join(dir, n)).size, 0);
    check(total <= maxBytes, `并发追加后总量不超过上限（${total} <= ${maxBytes}）`, total);
    check(results.some((r) => r === true), '并发写入中至少有记录成功');
    let readable = true;
    for (const f of readArchiveDir(dir)) {
      if (!f.magicOk || f.records.length === 0) readable = false;
    }
    check(files.length > 0 && readable, '并发清理后剩余归档文件仍可正常解压');
  }

  // ==========================================================
  console.log('\n[15] 扫描间隔内文件大小漂移仍严格控容');
  // ==========================================================
  {
    const dir = freshDir('drift-bound');
    const maxBytes = 10000;
    const clockDate = new Date('2026-12-15T12:00:00.000Z');
    const arc = new RawAlarmArchive({
      directory: dir,
      maxBytes,
      retentionDays: 3650,
      scanIntervalMs: 60 * 60 * 1000,
      clock: () => clockDate,
    });
    await arc.record({
      topic: 'gw/v1/alarmReport/a', gwId: 'a', payload: crypto.randomBytes(4000),
      receivedAt: new Date('2026-12-14T08:00:00.000Z'),
    });
    await arc.record({
      topic: 'gw/v1/alarmReport/b', gwId: 'b', payload: crypto.randomBytes(4000),
      receivedAt: clockDate,
    });
    await arc.flush();
    // 外部向今日文件追加字节，制造缓存统计漂移
    fs.appendFileSync(path.join(dir, '2026-12-15.jsonl.gz'), Buffer.alloc(3000, 0x5a));
    await arc.record({
      topic: 'gw/v1/alarmReport/c', gwId: 'c', payload: crypto.randomBytes(300),
      receivedAt: clockDate,
    });
    await arc.flush();
    const files = allFiles(dir);
    const total = files.reduce((s, n) => s + fs.statSync(path.join(dir, n)).size, 0);
    check(total <= maxBytes, `外部大小漂移后仍不超过上限（${total} <= ${maxBytes}）`, total);
    check(!files.includes('2026-12-14.jsonl.gz'), '容量不足时清理最早的归档文件');
    check(files.includes('2026-12-15.jsonl.gz'), '今日归档文件仍保留');
  }

  // ==========================================================
  console.log('\n[16] 压缩失败 / 空间不足不影响告警处理，写失败不虚增容量');
  // ==========================================================
  {
    // 16a. 压缩失败：record 返回 false、记错误日志、无文件、不抛异常
    const dir = freshDir('compress-fail');
    const arc = new RawAlarmArchive({
      directory: dir,
      compress: async () => { throw new Error('simulated gzip failure'); },
    });
    const marker = 'COMPRESS_FAIL_MARKER_NOT_IN_LOG';
    let compressResult = null;
    const errLines = await captureErrors(async () => {
      compressResult = await arc.record({
        topic: 'gw/v1/alarmReport/g', gwId: 'g',
        payload: Buffer.from(`${marker}-${'x'.repeat(100)}`),
        receivedAt: new Date('2026-12-15T12:00:00.000Z'),
      });
    });
    check(compressResult === false, '压缩失败时 record 返回 false');
    check(errLines.some((l) => l.includes('[raw-alarm-archive]')), '压缩失败记录了错误日志');
    check(errLines.every((l) => !l.includes(marker)), '压缩失败日志不包含 payload 内容');
    check(allFiles(dir).length === 0, '压缩失败未生成归档文件');

    // 16b. 容量不足跳过归档时，routeUplink 告警业务仍完整成功
    const prevDir = process.env.RAW_ALARM_ARCHIVE_DIR;
    const prevMax = process.env.RAW_ALARM_ARCHIVE_MAX_BYTES;
    const tinyDir = freshDir('route-space-skip');
    process.env.RAW_ALARM_ARCHIVE_DIR = tinyDir;
    process.env.RAW_ALARM_ARCHIVE_MAX_BYTES = '10'; // 任何压缩记录都放不下
    published.length = 0;
    const serial = 9000104;
    const payload = Buffer.from(JSON.stringify(alarmBody({ id: 'skip-1', serialNo: serial })), 'utf8');
    const skipErrLines = await captureErrors(async () => {
      const handled = await routeUplink(`gw/v1/alarmReport/${GW}`, payload, GW);
      check(handled === true, '归档空间不足时 routeUplink 仍返回 true');
      await flushRawAlarmArchive();
    });
    process.env.RAW_ALARM_ARCHIVE_DIR = prevDir;
    if (prevMax === undefined) delete process.env.RAW_ALARM_ARCHIVE_MAX_BYTES;
    else process.env.RAW_ALARM_ARCHIVE_MAX_BYTES = prevMax;

    check(skipErrLines.some((l) => l.includes('[raw-alarm-archive]')), '空间不足跳过时已记录错误日志');
    check(allFiles(tinyDir).length === 0, '空间不足跳过时未写入任何文件');
    const ack = published.find((m) => m.topic === `sc/v1/alarmReport/${GW}`);
    check(!!ack && JSON.parse(ack.payload.toString('utf8')).code === 0, '空间不足时告警 ACK 仍成功');
    check(await dbAlarmCountBySerial(serial) === 1, '空间不足时告警仍正常创建入库');

    // 16c. 追加失败不得错误增加容量计数
    const dir3 = freshDir('append-fail');
    const clockDate = new Date('2026-12-15T12:00:00.000Z');
    const arc3 = new RawAlarmArchive({
      directory: dir3,
      maxBytes: 10000,
      retentionDays: 3650,
      scanIntervalMs: 60 * 60 * 1000,
      clock: () => clockDate,
    });
    await arc3.record({
      topic: 'gw/v1/alarmReport/ok1', gwId: 'ok1', payload: crypto.randomBytes(400),
      receivedAt: clockDate,
    });
    await arc3.flush();
    const targetFile = path.join(dir3, '2026-12-15.jsonl.gz');
    const sizeBefore = fs.statSync(targetFile).size;
    check(arc3.totalBytes === sizeBefore, '写入成功后容量计数与真实文件大小一致', {
      counted: arc3.totalBytes, sizeBefore,
    });

    fs.chmodSync(targetFile, 0o444); // 只读 → appendFile 失败
    let failResult = null;
    const failErrLines = await captureErrors(async () => {
      failResult = await arc3.record({
        topic: 'gw/v1/alarmReport/fail', gwId: 'fail', payload: crypto.randomBytes(400),
        receivedAt: clockDate,
      });
    });
    const sizeAfterFail = fs.statSync(targetFile).size;
    fs.chmodSync(targetFile, 0o666);

    check(failResult === false, '追加失败时 record 返回 false');
    check(failErrLines.some((l) => l.includes('[raw-alarm-archive]')), '追加失败已记录错误日志');
    check(sizeAfterFail === sizeBefore, '追加失败后文件未被写入');
    check(arc3.totalBytes === sizeAfterFail, '追加失败未增加容量计数', {
      counted: arc3.totalBytes, sizeAfterFail,
    });

    const okAfter = await arc3.record({
      topic: 'gw/v1/alarmReport/ok2', gwId: 'ok2', payload: crypto.randomBytes(400),
      receivedAt: clockDate,
    });
    await arc3.flush();
    const finalSize = fs.statSync(targetFile).size;
    check(okAfter === true && finalSize <= 10000 && arc3.totalBytes === finalSize,
      '恢复写入后容量计数与真实大小一致且不超限', {
        okAfter, finalSize, counted: arc3.totalBytes,
      });
    const finalParsed = readArchiveDir(dir3);
    check(finalParsed.length === 1 && finalParsed[0].records.length === 2,
      '追加失败前后的有效记录均可正常解压读取');
  }

  // ==========================================================
  console.log('\n[17] 异步压缩不阻塞 & 原始 Buffer 被修改不影响归档内容');
  // ==========================================================
  {
    const dir = freshDir('async-snapshot');
    let releaseGate;
    const gate = new Promise((r) => { releaseGate = r; });
    let signalStarted;
    const started = new Promise((r) => { signalStarted = r; });
    const seenCompressInputs = [];
    const arc = new RawAlarmArchive({
      directory: dir,
      scanIntervalMs: 0,
      clock: () => new Date('2026-12-15T12:00:00.000Z'),
      compress: async (buf) => {
        seenCompressInputs.push(buf.toString('utf8'));
        signalStarted();
        await gate;
        return new Promise((resolve, reject) => {
          zlib.gzip(buf, (err, out) => (err ? reject(err) : resolve(out)));
        });
      },
    });

    const original = Buffer.from(JSON.stringify(alarmBody({
      id: 'async-1', serialNo: 9000200,
      params: { note: '原始内容-不可变' },
    })), 'utf8');
    const expectedBytes = Buffer.from(original);

    const pending = arc.record({
      topic: 'gw/v1/alarmReport/async', gwId: 'async', payload: original,
      receivedAt: new Date('2026-12-15T12:00:00.000Z'),
    });
    let settled = false;
    pending.then(() => { settled = true; });

    await started;
    check(!settled, 'record 立即返回，压缩异步执行（未同步阻塞调用线程）');

    // 压缩尚未完成时修改原始 Buffer：归档内容必须是调用时的原始字节
    original.fill(0x41);
    check(!original.equals(expectedBytes), '测试已修改外部 Buffer 内容');

    releaseGate();
    const ok = await pending;
    await arc.flush();
    check(ok === true, '异步压缩完成后归档成功');
    const records = readAllRecords(dir);
    const rec = records.find((r) => r.topic === 'gw/v1/alarmReport/async');
    check(!!rec, '异步归档记录已写入并可解压');
    check(
      rec && Buffer.from(rec.payloadBase64, 'base64').equals(expectedBytes),
      '外部修改原始 Buffer 不影响归档内容（快照隔离）'
    );
    check(
      rec && !Buffer.from(rec.payloadBase64, 'base64').equals(original),
      '归档内容不是被修改后的 Buffer'
    );
    check(
      seenCompressInputs.some((t) => {
        try {
          const line = JSON.parse(t);
          return Buffer.from(line.payloadBase64, 'base64').equals(expectedBytes);
        } catch {
          return false;
        }
      }),
      '压缩输入来自同步冻结的快照'
    );
  }

  // ==========================================================
  console.log('\n[18] 容量清理禁止删除当天目标文件，旧日期文件按规则清理');
  // ==========================================================
  {
    const clockDate = new Date('2026-12-15T12:00:00.000Z');
    const makeRecordGz = (date, topic, payloadBuf) => {
      const line = Buffer.from(`${JSON.stringify({
        receivedAt: `${date}T08:00:00.000Z`,
        topic,
        gwId: 'g',
        payloadBase64: payloadBuf.toString('base64'),
        payloadLength: payloadBuf.length,
      })}\n`, 'utf8');
      return zlib.gzipSync(line);
    };

    // 18a. 今日文件已有 2 条记录；清理旧日期文件后仍放不下新记录 → 跳过，今天文件保持完整
    const dir = freshDir('capacity-protect-today');
    fs.mkdirSync(dir, { recursive: true });
    const todayName = '2026-12-15.jsonl.gz';
    const todayToday = path.join(dir, todayName);
    const todayPayloads = [crypto.randomBytes(1500), crypto.randomBytes(1500)];
    for (let i = 0; i < todayPayloads.length; i++) {
      fs.appendFileSync(todayToday, makeRecordGz('2026-12-15', `gw/v1/alarmReport/old-${i}`, todayPayloads[i]));
    }
    const todaySizeBefore = fs.statSync(todayToday).size;
    const todayBytesBefore = fs.readFileSync(todayToday);

    const oldName = '2026-12-13.jsonl.gz';
    const oldFile = path.join(dir, oldName);
    fs.writeFileSync(oldFile, makeRecordGz('2026-12-13', 'gw/v1/alarmReport/older', crypto.randomBytes(1500)));
    const oldSizeBefore = fs.statSync(oldFile).size;

    // 上限 = 今日文件 + 旧文件 + 少量余量，但不足以容纳新的大记录
    const maxBytes = todaySizeBefore + oldSizeBefore + 100;
    const arc = new RawAlarmArchive({
      directory: dir,
      maxBytes,
      retentionDays: 3650,
      scanIntervalMs: 60 * 60 * 1000,
      clock: () => clockDate,
    });
    const newPayload = crypto.randomBytes(2500);
    let result = null;
    const errLines = await captureErrors(async () => {
      result = await arc.record({
        topic: 'gw/v1/alarmReport/new-too-big', gwId: 'g', payload: newPayload,
        receivedAt: clockDate,
      });
      await arc.flush();
    });

    const files = allFiles(dir);
    check(result === false, '清理旧文件后仍放不下时跳过当前记录');
    check(errLines.some((l) => l.includes('[raw-alarm-archive]')), '跳过当前记录时记录错误日志');
    check(!files.includes(oldName), '其他旧日期归档文件仍按容量规则正常清理');
    check(files.includes(todayName), '当天目标归档文件未被删除');
    const todayBytesAfter = fs.readFileSync(todayToday);
    check(todayBytesAfter.equals(todayBytesBefore), '当天 gzip 文件字节完全未被修改');
    const todayParsed = zlib.gunzipSync(todayBytesAfter).toString('utf8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    check(todayParsed.length === 2, '当天原有记录数量保持不变', todayParsed.length);
    check(
      todayParsed.every((r, i) =>
        Buffer.from(r.payloadBase64, 'base64').equals(todayPayloads[i]) &&
        r.topic === `gw/v1/alarmReport/old-${i}`
      ),
      '当天原有记录内容保持不变'
    );
    const total = allFiles(dir).reduce((s, n) => s + fs.statSync(path.join(dir, n)).size, 0);
    check(total <= maxBytes, `跳过后的归档总量不超过上限（${total} <= ${maxBytes}）`, total);

    // 18b. 清理旧日期文件后可以容纳新记录 → 正常追加，当天原有记录仍完整保留
    const dir2 = freshDir('capacity-protect-today-ok');
    fs.mkdirSync(dir2, { recursive: true });
    const today2 = path.join(dir2, todayName);
    const firstBuf = crypto.randomBytes(1500);
    fs.appendFileSync(today2, makeRecordGz('2026-12-15', 'gw/v1/alarmReport/keep-0', firstBuf));
    const today2SizeBefore = fs.statSync(today2).size;
    const old2 = path.join(dir2, '2026-12-13.jsonl.gz');
    fs.writeFileSync(old2, makeRecordGz('2026-12-13', 'gw/v1/alarmReport/old', crypto.randomBytes(1500)));
    const old2Size = fs.statSync(old2).size;
    const new2 = crypto.randomBytes(500);
    // 上限：今天原有 + 新记录 + 余量；删掉旧文件后仍可容纳
    const maxBytes2 = today2SizeBefore + old2Size + 100;
    const arc2 = new RawAlarmArchive({
      directory: dir2,
      maxBytes: maxBytes2,
      retentionDays: 3650,
      scanIntervalMs: 60 * 60 * 1000,
      clock: () => clockDate,
    });
    const result2 = await arc2.record({
      topic: 'gw/v1/alarmReport/new-ok', gwId: 'g', payload: new2,
      receivedAt: clockDate,
    });
    await arc2.flush();
    const files2 = allFiles(dir2);
    check(result2 === true, '清理旧日期文件后能够容纳时正常写入');
    check(!files2.includes('2026-12-13.jsonl.gz') && files2.includes(todayName),
      '删除旧日期文件且保留当天文件');
    const parsed2 = readArchiveDir(dir2).find((f) => f.name === todayName);
    check(parsed2 && parsed2.magicOk && parsed2.records.length === 2,
      '当天文件包含原有记录和新增记录', parsed2 && parsed2.records.length);
    check(
      parsed2 &&
      Buffer.from(parsed2.records[0].payloadBase64, 'base64').equals(firstBuf) &&
      Buffer.from(parsed2.records[1].payloadBase64, 'base64').equals(new2),
      '当天原有记录与新记录内容均完整正确'
    );
    const total2 = allFiles(dir2).reduce((s, n) => s + fs.statSync(path.join(dir2, n)).size, 0);
    check(total2 <= maxBytes2, `写入后总量不超过上限（${total2} <= ${maxBytes2}）`, total2);
  }

  // 清理
  await sleep(150);
  await flushRawAlarmArchive();
  await database.close().catch(() => undefined);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch { /* ignore */ }

  console.log('');
  if (failed > 0) {
    console.error(`FAILED: ${failed} 项未通过`);
    process.exitCode = 1;
  } else {
    console.log('PASS: FSU alarmReport 原始报文归档全部测试通过');
  }
}

main().catch((err) => {
  console.error('测试执行失败:', err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exitCode = 1;
});
