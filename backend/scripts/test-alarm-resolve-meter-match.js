/**
 * FSU alarmReport 消除匹配测点回归测试（独立临时库，不连 MQTT / 不碰生产库）
 *
 * 覆盖：
 *   1. 正常产生并消除告警（gwId + devId + meterId + serialNo 四元组匹配）
 *   2. 同设备、相同 serialNo、不同 meterId 的两条告警可同时存在
 *   3. 消除其中一个测点，不得关闭另一个测点
 *   4. 不匹配的消除报文不得关闭任何告警，日志包含完整排查字段
 *   5. 重复消除不得影响其他告警
 *   6. 同设备、同 meterId、同 serialNo、不同 devId 也不得互相匹配
 *
 * 运行：cd backend && node scripts/test-alarm-resolve-meter-match.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fsu-alarm-resolve-test-'));
const dbPath = path.join(tmpRoot, 'test.db');

// 必须在加载后端模块前设置（env.ts 在模块求值时执行数据目录自检）
process.env.NODE_ENV = 'test';
process.env.DB_PATH = dbPath;
process.env.MQTT_MESSAGE_EXPIRE_SECONDS = '3';

require('ts-node/register');
const database = require('../src/models/database').default;
const fsu = require('../src/protocols/fsu');
const AlarmService = require('../src/services/alarmService').default;

const { routeUplink, registerPublisher, upsertLoginSession, clearSessions } = fsu;

let failed = 0;
function check(ok, message, actual) {
  if (ok) console.log(`  ✅ ${message}`);
  else {
    console.error(`  ❌ ${message}${actual !== undefined ? ` | actual=${JSON.stringify(actual)}` : ''}`);
    failed += 1;
  }
}

/** 捕获 console.log 文本（验证未匹配消除日志） */
async function captureLogs(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

const GW = '00534e080296';
const DEV = '1061001';
const METER_HIGH = '12061010015';
const METER_LOW = '12061011011';

let msgSeq = 0;

function alarmPayload(overrides = {}) {
  const params = {
    alarmFlag: 1,
    alarmLevel: 2,
    alarmTime: Math.floor(Date.now() / 1000) - 10,
    devId: DEV,
    meterId: METER_HIGH,
    serialNo: 100,
    isHistory: 0,
    ...overrides,
  };
  return {
    id: `t-${++msgSeq}`,
    timestamp: Date.now(),
    method: 'alarmReport',
    params,
  };
}

async function sendAlarm(overrides = {}) {
  const body = alarmPayload(overrides);
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  await routeUplink(`gw/v1/alarmReport/${GW}`, payload, GW);
  return body;
}

async function rowsBySerial(serialNo) {
  return database.query(
    'SELECT * FROM alarms WHERE device_id = ? AND serial_no = ? ORDER BY id',
    [GW, String(serialNo)]
  );
}

async function rowsOf(serialNo) {
  const rows = await rowsBySerial(serialNo);
  return Object.fromEntries(rows.map((r) => [`${r.type}|${r.value}`, r]));
}

async function main() {
  await database.ready;
  clearSessions();
  upsertLoginSession({ gwId: GW, clientId: GW, version: 'v1', now: Date.now() });
  registerPublisher(async () => undefined);
  await database.run(
    `INSERT OR REPLACE INTO devices (id, product_id, status, activationStatus)
     VALUES (?, '', 'online', 'active')`,
    [GW]
  );

  // ==========================================================
  console.log('\n[1] 正常产生并消除告警');
  // ==========================================================
  {
    const alarmTime = Math.floor(Date.now() / 1000) - 20;
    await sendAlarm({ serialNo: 101, meterId: METER_HIGH, alarmLevel: 2, alarmTime });
    let rows = await rowsBySerial(101);
    check(rows.length === 1, '产生报文创建 1 条告警', rows.length);
    check(rows[0] && rows[0].resolved === 0 && rows[0].type === DEV && rows[0].value === METER_HIGH,
      '新告警未解决且 devId/meterId 正确', rows[0] && {
        resolved: rows[0].resolved, type: rows[0].type, value: rows[0].value,
      });

    const clearTime = Math.floor(Date.now() / 1000);
    await sendAlarm({ alarmFlag: 0, serialNo: 101, meterId: METER_HIGH, alarmLevel: 2, alarmTime, clearTime });
    rows = await rowsBySerial(101);
    check(rows.length === 1, '消除不新建告警', rows.length);
    check(rows[0] && rows[0].resolved === 1 && rows[0].resolved_at === clearTime * 1000,
      '四元组匹配的消除报文正确关闭告警并按 clearTime 落库',
      rows[0] && { resolved: rows[0].resolved, resolved_at: rows[0].resolved_at, expect: clearTime * 1000 });
  }

  // ==========================================================
  console.log('\n[2-3] 同设备同 serialNo 不同 meterId 同时存在，消除其一不影响另一条');
  // ==========================================================
  {
    const alarmTime = Math.floor(Date.now() / 1000) - 30;
    await sendAlarm({ serialNo: 30, meterId: METER_HIGH, alarmLevel: 2, alarmTime });
    await sendAlarm({ serialNo: 30, meterId: METER_LOW, alarmLevel: 3, alarmTime });

    let byKey = await rowsOf(30);
    check(Object.keys(byKey).length === 2, '同 serialNo 不同 meterId 的两条告警同时存在', Object.keys(byKey));
    check(
      byKey[`${DEV}|${METER_HIGH}`] && byKey[`${DEV}|${METER_LOW}`] &&
      byKey[`${DEV}|${METER_HIGH}`].resolved === 0 && byKey[`${DEV}|${METER_LOW}`].resolved === 0,
      '两条告警均为未解决状态'
    );

    // 模拟生产：先到达过低测点的消除报文
    const clearLow = Math.floor(Date.now() / 1000);
    await sendAlarm({
      alarmFlag: 0, serialNo: 30, meterId: METER_LOW, alarmLevel: 3, alarmTime, clearTime: clearLow,
    });
    byKey = await rowsOf(30);
    check(byKey[`${DEV}|${METER_HIGH}`].resolved === 0, '消除过低测点后，过高测点告警保持未解决');
    check(byKey[`${DEV}|${METER_LOW}`].resolved === 1 &&
      byKey[`${DEV}|${METER_LOW}`].resolved_at === clearLow * 1000,
      '仅过低测点告警被关闭并记录 clearTime');

    // 真正的过高测点消除报文随后到达
    const clearHigh = clearLow + 60;
    const logs = await captureLogs(async () => {
      await sendAlarm({
        alarmFlag: 0, serialNo: 30, meterId: METER_HIGH, alarmLevel: 2, alarmTime, clearTime: clearHigh,
      });
    });
    byKey = await rowsOf(30);
    check(byKey[`${DEV}|${METER_HIGH}`].resolved === 1 &&
      byKey[`${DEV}|${METER_HIGH}`].resolved_at === clearHigh * 1000,
      '过高测点随后自己的消除报文能正常关闭其告警');
    check(byKey[`${DEV}|${METER_LOW}`].resolved_at === clearLow * 1000,
      '后续消除未改动已关闭的另一测点记录');
    check(!logs.some((l) => l.includes('消除但未找到匹配告警')),
      '真实消除报文未出现未匹配日志', logs.filter((l) => l.includes('消除')));
  }

  // ==========================================================
  console.log('\n[4] 不匹配的消除报文不得关闭任何告警');
  // ==========================================================
  {
    const alarmTime = Math.floor(Date.now() / 1000) - 40;
    await sendAlarm({ serialNo: 50, meterId: METER_HIGH, alarmLevel: 3, alarmTime });
    await sendAlarm({ serialNo: 50, meterId: METER_LOW, alarmLevel: 3, alarmTime });

    // 同 serialNo、同 meterId、但 devId 不同 → 不匹配
    const logs = await captureLogs(async () => {
      await sendAlarm({
        alarmFlag: 0, serialNo: 50, devId: '9999999', meterId: METER_HIGH,
        alarmLevel: 4, alarmTime, clearTime: Math.floor(Date.now() / 1000),
      });
    });
    let rows = await rowsBySerial(50);
    check(rows.length === 2 && rows.every((r) => r.resolved === 0),
      'devId 不匹配的消除报文不关闭任何告警', rows.map((r) => [r.type, r.value, r.resolved]));
    check(logs.some((l) => l.includes('消除但未找到匹配告警') &&
      l.includes(`gwId=${GW}`) && l.includes('devId=9999999') &&
      l.includes(`meterId=${METER_HIGH}`) && l.includes('serialNo=50') &&
      l.includes('level=4') && l.includes(`alarmTime=${alarmTime}`) && l.includes('clearTime=')),
      '未匹配消除日志包含设备、devId、meterId、serialNo、alarmLevel、alarmTime、clearTime',
      logs.filter((l) => l.includes('未找到匹配告警')));

    // 同 devId/meterId、但 meterId 不匹配（第三个测点）→ 不匹配
    const logs2 = await captureLogs(async () => {
      await sendAlarm({
        alarmFlag: 0, serialNo: 50, devId: DEV, meterId: '12061019999',
        alarmLevel: 3, alarmTime, clearTime: Math.floor(Date.now() / 1000),
      });
    });
    rows = await rowsBySerial(50);
    check(rows.length === 2 && rows.every((r) => r.resolved === 0),
      'meterId 不匹配的消除报文不关闭任何告警');
    check(logs2.some((l) => l.includes('消除但未找到匹配告警') && l.includes('meterId=12061019999')),
      'meterId 不匹配时记录未匹配日志');

    // 同 devId/meterId、但 serialNo 不存在 → 不匹配
    const logs3 = await captureLogs(async () => {
      await sendAlarm({
        alarmFlag: 0, serialNo: 999, devId: DEV, meterId: METER_HIGH,
        alarmLevel: 3, alarmTime, clearTime: Math.floor(Date.now() / 1000),
      });
    });
    rows = await rowsBySerial(50);
    check(rows.length === 2 && rows.every((r) => r.resolved === 0),
      'serialNo 不匹配的消除报文不影响现有告警');
    check((await rowsBySerial(999)).length === 0, '未匹配消除不创建新告警');
    check(logs3.some((l) => l.includes('消除但未找到匹配告警') && l.includes('serialNo=999')),
      'serialNo 不匹配时记录未匹配日志');

    // 直接调用 Service：四元组匹配返回目标，meter 不匹配返回 null
    const found = await AlarmService.findUnresolvedBySerialNo(GW, DEV, METER_LOW, 50);
    const notFound = await AlarmService.findUnresolvedBySerialNo(GW, DEV, '12061019999', 50);
    check(found && found.value === METER_LOW && notFound === null,
      'findUnresolvedBySerialNo 同时校验 device/devId/meterId/serialNo');
  }

  // ==========================================================
  console.log('\n[5] 重复消除不得影响其他告警');
  // ==========================================================
  {
    const alarmTime = Math.floor(Date.now() / 1000) - 50;
    await sendAlarm({ serialNo: 60, meterId: METER_HIGH, alarmLevel: 2, alarmTime });
    await sendAlarm({ serialNo: 60, meterId: METER_LOW, alarmLevel: 2, alarmTime });
    await sendAlarm({ serialNo: 61, meterId: METER_HIGH, alarmLevel: 2, alarmTime });

    const firstClear = Math.floor(Date.now() / 1000);
    await sendAlarm({
      alarmFlag: 0, serialNo: 60, meterId: METER_HIGH, alarmLevel: 2, alarmTime, clearTime: firstClear,
    });

    let rows60 = await rowsOf(60);
    let rows61 = await rowsOf(61);
    check(rows60[`${DEV}|${METER_HIGH}`].resolved === 1 &&
      rows60[`${DEV}|${METER_LOW}`].resolved === 0 &&
      rows61[`${DEV}|${METER_HIGH}`].resolved === 0,
      '第一次消除只关闭对应四元组，不影响同 serialNo 另一测点及其它 serialNo');

    const logs = await captureLogs(async () => {
      await sendAlarm({
        alarmFlag: 0, serialNo: 60, meterId: METER_HIGH, alarmLevel: 2, alarmTime,
        clearTime: firstClear + 100,
      });
    });
    rows60 = await rowsOf(60);
    rows61 = await rowsOf(61);
    check(rows60[`${DEV}|${METER_HIGH}`].resolved === 1 &&
      rows60[`${DEV}|${METER_HIGH}`].resolved_at === firstClear * 1000,
      '重复消除不改变已解决告警的 resolved_at');
    check(rows60[`${DEV}|${METER_LOW}`].resolved === 0 &&
      rows61[`${DEV}|${METER_HIGH}`].resolved === 0,
      '重复消除不影响其他未解决告警');
    check(logs.some((l) => l.includes('消除但未找到匹配告警')),
      '重复消除记录未匹配日志');
    check((await rowsBySerial(60)).length === 2 && (await rowsBySerial(61)).length === 1,
      '重复消除不新建或删除告警记录');
  }

  // ==========================================================
  console.log('\n[6] 重复产生去重也按四元组，同 serialNo 不同 meterId 允许各自创建');
  // ==========================================================
  {
    const alarmTime = Math.floor(Date.now() / 1000) - 60;
    await sendAlarm({ serialNo: 70, meterId: METER_HIGH, alarmLevel: 2, alarmTime });
    // 同四元组重复产生 → 忽略
    await sendAlarm({ serialNo: 70, meterId: METER_HIGH, alarmLevel: 4, alarmTime });
    let rows70 = await rowsBySerial(70);
    check(rows70.length === 1 && rows70[0].alarm_level === 2,
      '同四元组重复产生被忽略且不更新等级', rows70.map((r) => r.alarm_level));

    // 同 serialNo 不同 meterId → 创建新记录
    await sendAlarm({ serialNo: 70, meterId: METER_LOW, alarmLevel: 4, alarmTime });
    rows70 = await rowsBySerial(70);
    check(rows70.length === 2, '同 serialNo 不同 meterId 产生分别创建独立告警', rows70.length);
    check(rows70.some((r) => r.value === METER_HIGH && r.resolved === 0) &&
      rows70.some((r) => r.value === METER_LOW && r.resolved === 0),
      '两条同 serialNo 不同测点告警同时未解决');
  }

  // 清理
  await database.close().catch(() => undefined);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch { /* ignore */ }

  console.log('');
  if (failed > 0) {
    console.error(`FAILED: ${failed} 项未通过`);
    process.exitCode = 1;
  } else {
    console.log('PASS: FSU alarmReport 消除测点匹配全部测试通过');
  }
}

main().catch((err) => {
  console.error('测试执行失败:', err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exitCode = 1;
});
