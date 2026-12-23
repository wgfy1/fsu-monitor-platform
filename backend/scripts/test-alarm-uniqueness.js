/**
 * FSU 告警唯一性规则专项测试（独立临时库，不连 MQTT / 不碰生产库）
 *
 * 业务规则：同一个设备 + 同一个测点 + 同一个告警类型（devId）最多只能存在一条未解决告警；
 * 唯一性/消除使用 device_id + type + value，serialNo 与 alarmLevel 不再参与。
 *
 * 覆盖需求中的 10 项测试：
 *   1  相同告警重复产生（serialNo/alarmLevel 均不同）→ 只有一条未解决
 *   2  相同序号不同级别重复产生 → 仍只有一条未解决
 *   3  不同序号产生后消除（消除用新序号）→ 不产生第二条、唯一未解决被消除
 *   4  不同级别产生后消除（消除用不同级别）→ 唯一未解决被消除
 *   5  消除不存在的告警 → 不创建、不误关闭其他告警
 *   6  不同测点互不影响
 *   7  不同告警类型（devId）互不影响
 *   8  消除后再次产生 → 正常创建新的未解决告警
 *   9  同一告警并发产生（serialNo/alarmLevel 不同）→ 最终最多一条未解决
 *  10  历史存量重复未解决记录 → 不破坏、不随机关闭、说明处理方式与清理方案
 *
 * 运行：cd backend && node scripts/test-alarm-uniqueness.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fsu-alarm-uniqueness-test-'));
const dbPath = path.join(tmpRoot, 'test.db');

// 必须在加载后端模块前设置（env.ts 在模块求值时执行数据目录自检）
process.env.NODE_ENV = 'test';
process.env.DB_PATH = dbPath;
process.env.MQTT_MESSAGE_EXPIRE_SECONDS = '3';

require('ts-node/register');
const database = require('../src/models/database').default;
const fsu = require('../src/protocols/fsu');
const AlarmService = require('../src/services/alarmService').default;
const { flushRawAlarmArchive } = require('../src/protocols/fsu/rawAlarmArchive');

const { routeUplink, registerPublisher, upsertLoginSession, clearSessions } = fsu;

let failed = 0;
function check(ok, message, actual) {
  if (ok) console.log(`  ✅ ${message}`);
  else {
    console.error(`  ❌ ${message}${actual !== undefined ? ` | actual=${JSON.stringify(actual)}` : ''}`);
    failed += 1;
  }
}

/** 捕获 console.log 文本（验证重复/未匹配日志） */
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

const GW = '00534f080301';
const GW2 = '00534f080302';
const DEV = '1061001';
const DEV2 = '2060001';
let msgSeq = 0;

function alarmBody(overrides = {}) {
  const params = {
    alarmFlag: 1,
    alarmLevel: 2,
    alarmTime: Math.floor(Date.now() / 1000) - 10,
    devId: DEV,
    meterId: 'm-default',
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

async function sendAlarm(gwId, overrides = {}) {
  const body = alarmBody(overrides);
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  await routeUplink(`gw/v1/alarmReport/${gwId}`, payload, gwId);
  return body;
}

async function rowsWhere(where, params) {
  return database.query(
    `SELECT * FROM alarms WHERE device_id = ? AND ${where} ORDER BY id`,
    [GW, ...params]
  );
}

async function unresolvedRows(devId, meterId) {
  return database.query(
    'SELECT * FROM alarms WHERE device_id = ? AND type = ? AND value = ? AND resolved = 0 ORDER BY id',
    [GW, devId, meterId]
  );
}

async function allRows(devId, meterId) {
  return database.query(
    'SELECT * FROM alarms WHERE device_id = ? AND type = ? AND value = ? ORDER BY id',
    [GW, devId, meterId]
  );
}

async function main() {
  await database.ready;
  clearSessions();
  upsertLoginSession({ gwId: GW, clientId: GW, version: 'v1', now: Date.now() });
  upsertLoginSession({ gwId: GW2, clientId: GW2, version: 'v1', now: Date.now() });
  registerPublisher(async () => undefined);
  await database.run(
    `INSERT OR REPLACE INTO devices (id, product_id, status, activationStatus)
     VALUES (?, '', 'online', 'active')`,
    [GW]
  );
  await database.run(
    `INSERT OR REPLACE INTO devices (id, product_id, status, activationStatus)
     VALUES (?, '', 'online', 'active')`,
    [GW2]
  );

  // ==========================================================
  console.log('\n[测试1] 相同告警重复产生（serialNo/alarmLevel 不同）');
  // ==========================================================
  {
    const meter = 'u-001';
    await sendAlarm(GW, { meterId: meter, serialNo: 14, alarmLevel: 2 });
    const logs = await captureLogs(async () => {
      await sendAlarm(GW, { meterId: meter, serialNo: 15, alarmLevel: 3 });
    });
    const rows = await allRows(DEV, meter);
    check(rows.length === 1, '数据库只有一条告警记录（未新建第二条）', rows.length);
    check(rows[0] && rows[0].resolved === 0, '该记录为未解决');
    check(rows[0] && String(rows[0].serial_no) === '14' && rows[0].alarm_level === 2,
      '保留首次产生报文的原始 serialNo/alarmLevel', rows[0] && { serial_no: rows[0].serial_no, level: rows[0].alarm_level });
    check(logs.some((l) => l.includes('重复已忽略') && l.includes(`meterId=${meter}`) &&
      l.includes('serialNo=15') && l.includes('alarmLevel 不同')),
      '记录了重复告警日志（含 serialNo/level 差异说明）',
      logs.filter((l) => l.includes('重复已忽略')));
  }

  // ==========================================================
  console.log('\n[测试2] 相同序号、不同级别重复产生');
  // ==========================================================
  {
    const meter = 'u-002';
    await sendAlarm(GW, { meterId: meter, serialNo: 14, alarmLevel: 2 });
    await sendAlarm(GW, { meterId: meter, serialNo: 14, alarmLevel: 3 });
    const rows = await allRows(DEV, meter);
    check(rows.length === 1, '仍然只有一条未解决记录', rows.length);
    check(rows[0] && rows[0].resolved === 0 && rows[0].alarm_level === 2,
      '未因 alarmLevel 不同而新建，保留首次级别', rows[0] && { resolved: rows[0].resolved, level: rows[0].alarm_level });
  }

  // ==========================================================
  console.log('\n[测试3] 不同序号产生后消除');
  // ==========================================================
  {
    const meter = 'u-003';
    const alarmTime = Math.floor(Date.now() / 1000) - 30;
    await sendAlarm(GW, { meterId: meter, serialNo: 14, alarmLevel: 2, alarmTime });
    await sendAlarm(GW, { meterId: meter, serialNo: 15, alarmLevel: 3, alarmTime });
    let rows = await allRows(DEV, meter);
    check(rows.length === 1, '第二次不同序号产生未新建第二条告警', rows.length);

    const clearTime = Math.floor(Date.now() / 1000);
    await sendAlarm(GW, {
      alarmFlag: 0, meterId: meter, serialNo: 15, alarmLevel: 3, alarmTime, clearTime,
    });
    rows = await allRows(DEV, meter);
    check(rows.length === 1, '消除后记录数仍为 1（不新建）', rows.length);
    check(rows[0] && rows[0].resolved === 1 && rows[0].resolved_at === clearTime * 1000,
      '唯一未解决记录被消除且使用协议 clearTime',
      rows[0] && { resolved: rows[0].resolved, resolved_at: rows[0].resolved_at, expect: clearTime * 1000 });
    check(rows[0] && String(rows[0].serial_no) === '14',
      '原始产生记录的 serialNo 未因消除报文而改写', rows[0] && rows[0].serial_no);
  }

  // ==========================================================
  console.log('\n[测试4] 不同级别产生后消除');
  // ==========================================================
  {
    const meter = 'u-004';
    const alarmTime = Math.floor(Date.now() / 1000) - 40;
    await sendAlarm(GW, { meterId: meter, serialNo: 20, alarmLevel: 3, alarmTime });
    const clearTime = Math.floor(Date.now() / 1000);
    await sendAlarm(GW, {
      alarmFlag: 0, meterId: meter, serialNo: 20, alarmLevel: 2, alarmTime, clearTime,
    });
    const rows = await allRows(DEV, meter);
    check(rows.length === 1 && rows[0].resolved === 1 && rows[0].resolved_at === clearTime * 1000,
      'alarmLevel 不同仍能消除唯一未解决告警',
      rows.map((r) => ({ resolved: r.resolved, resolved_at: r.resolved_at, level: r.alarm_level })));
    check(rows[0] && rows[0].alarm_level === 3,
      '原始告警的 alarmLevel 未被消除报文覆盖', rows[0] && rows[0].alarm_level);
  }

  // ==========================================================
  console.log('\n[测试5] 消除不存在的告警');
  // ==========================================================
  {
    const meter = 'u-005';
    const otherMeter = 'u-005-other';
    // 先在同设备其他测点、同测点不同类型各产生一条未解决，验证不被误关闭
    await sendAlarm(GW, { meterId: otherMeter, devId: DEV, serialNo: 31, alarmLevel: 2 });
    await sendAlarm(GW, { meterId: meter, devId: DEV2, serialNo: 32, alarmLevel: 2 });

    const logs = await captureLogs(async () => {
      await sendAlarm(GW, {
        alarmFlag: 0, meterId: meter, devId: DEV, serialNo: 33, alarmLevel: 4,
        alarmTime: Math.floor(Date.now() / 1000) - 5,
      });
    });
    const rowsHere = await allRows(DEV, meter);
    const rowsOther = await allRows(DEV, otherMeter);
    const rowsOtherType = await allRows(DEV2, meter);
    check(rowsHere.length === 0, '不存在的告警消除不创建新告警', rowsHere.length);
    check(rowsOther.length === 1 && rowsOther[0].resolved === 0,
      '不误关闭其他测点的告警', rowsOther.map((r) => r.resolved));
    check(rowsOtherType.length === 1 && rowsOtherType[0].resolved === 0,
      '不误关闭同测点其他告警类型的告警', rowsOtherType.map((r) => r.resolved));
    check(logs.some((l) => l.includes('消除但未找到匹配告警') && l.includes(`meterId=${meter}`) &&
      l.includes(`devId=${DEV}`) && l.includes('serialNo=33')),
      '记录了未匹配日志（含设备/类型/测点/序号）',
      logs.filter((l) => l.includes('未找到匹配告警')));
  }

  // ==========================================================
  console.log('\n[测试6] 不同测点不能互相影响');
  // ==========================================================
  {
    const meterA = 'u-006a';
    const meterB = 'u-006b';
    const alarmTime = Math.floor(Date.now() / 1000) - 20;
    await sendAlarm(GW, { meterId: meterA, serialNo: 40, alarmLevel: 2, alarmTime });
    await sendAlarm(GW, { meterId: meterB, serialNo: 40, alarmLevel: 2, alarmTime });
    const clearTime = Math.floor(Date.now() / 1000);
    await sendAlarm(GW, {
      alarmFlag: 0, meterId: meterB, serialNo: 40, alarmLevel: 2, alarmTime, clearTime,
    });
    const rowsA = await allRows(DEV, meterA);
    const rowsB = await allRows(DEV, meterB);
    check(rowsA.length === 1 && rowsA[0].resolved === 0, '测点A保持未解决', rowsA.map((r) => r.resolved));
    check(rowsB.length === 1 && rowsB[0].resolved === 1, '仅测点B被消除', rowsB.map((r) => r.resolved));
  }

  // ==========================================================
  console.log('\n[测试7] 不同告警类型不能互相影响');
  // ==========================================================
  {
    const meter = 'u-007';
    const alarmTime = Math.floor(Date.now() / 1000) - 25;
    await sendAlarm(GW, { devId: DEV, meterId: meter, serialNo: 51, alarmLevel: 2, alarmTime });
    await sendAlarm(GW, { devId: DEV2, meterId: meter, serialNo: 51, alarmLevel: 4, alarmTime });
    let rowsA = await allRows(DEV, meter);
    let rowsB = await allRows(DEV2, meter);
    check(rowsA.length === 1 && rowsB.length === 1,
      '同设备同测点两种不同类型各自存在一条未解决记录',
      { a: rowsA.length, b: rowsB.length });
    check(rowsA[0].resolved === 0 && rowsB[0].resolved === 0,
      '两种告警类型均未解决（互不抑制）');

    // 消除 DEV2 类型，DEV 类型必须保持未解决
    const clearTime = Math.floor(Date.now() / 1000);
    await sendAlarm(GW, {
      alarmFlag: 0, devId: DEV2, meterId: meter, serialNo: 52, alarmLevel: 5, alarmTime, clearTime,
    });
    rowsA = await allRows(DEV, meter);
    rowsB = await allRows(DEV2, meter);
    check(rowsA[0].resolved === 0, '消除 DEV2 类型不影响 DEV 类型');
    check(rowsB[0].resolved === 1, 'DEV2 类型被消除');

    // 消除 DEV 类型，且不影响已关闭的 DEV2 记录
    await sendAlarm(GW, {
      alarmFlag: 0, devId: DEV, meterId: meter, serialNo: 53, alarmLevel: 1, alarmTime, clearTime: clearTime + 1,
    });
    rowsA = await allRows(DEV, meter);
    rowsB = await allRows(DEV2, meter);
    check(rowsA[0].resolved === 1 && rowsA[0].resolved_at === (clearTime + 1) * 1000,
      'DEV 类型随后自己的消除报文正常关闭');
    check(rowsB[0].resolved_at === clearTime * 1000,
      '后续消除未改动 DEV2 已关闭记录');
  }

  // ==========================================================
  console.log('\n[测试8] 消除后再次产生');
  // ==========================================================
  {
    const meter = 'u-008';
    const alarmTime = Math.floor(Date.now() / 1000) - 15;
    await sendAlarm(GW, { meterId: meter, serialNo: 60, alarmLevel: 2, alarmTime });
    await sendAlarm(GW, {
      alarmFlag: 0, meterId: meter, serialNo: 60, alarmLevel: 2, alarmTime,
      clearTime: Math.floor(Date.now() / 1000),
    });
    let rows = await allRows(DEV, meter);
    check(rows.length === 1 && rows[0].resolved === 1, '第一次告警已消除');

    await sendAlarm(GW, { meterId: meter, serialNo: 61, alarmLevel: 4, alarmTime });
    rows = await allRows(DEV, meter);
    const unresolved = rows.filter((r) => r.resolved === 0);
    check(rows.length === 2, '消除后再次产生新建了第二条历史记录', rows.length);
    check(unresolved.length === 1 && String(unresolved[0].serial_no) === '61',
      '新的未解决告警正常创建且保留新报文原始字段',
      unresolved.map((r) => ({ serial_no: r.serial_no, level: r.alarm_level })));
  }

  // ==========================================================
  console.log('\n[测试9] 同一告警并发产生');
  // ==========================================================
  {
    const meter = 'u-009';
    const alarmTime = Math.floor(Date.now() / 1000) - 10;
    const N = 12;
    // 并发走协议层（同一网关串行队列）—— 不同 serialNo/alarmLevel，同设备/类型/测点
    const bodies = [];
    for (let i = 0; i < N; i++) {
      bodies.push(alarmBody({
        meterId: meter, serialNo: 1000 + i, alarmLevel: (i % 5) + 1, alarmTime,
      }));
    }
    await Promise.all(bodies.map((b) => routeUplink(
      `gw/v1/alarmReport/${GW}`,
      Buffer.from(JSON.stringify(b), 'utf8'),
      GW
    )));
    let rows = await allRows(DEV, meter);
    check(rows.length === 1, '并发（串行队列）最终只有一条告警记录', rows.length);
    check(rows.filter((r) => r.resolved === 0).length === 1, '最终恰好一条未解决记录');

    // 并发直写 Service（绕过网关串行队列）—— 验证数据库事务 + 唯一约束兜底
    const meter2 = 'u-009-direct';
    const serviceResults = await Promise.all(
      Array.from({ length: N }, (_, i) => AlarmService.createAlarmIfAbsent(
        GW, DEV, 'vendor', `并发告警-${i}`, meter2, 'MQTT',
        { serialNo: 2000 + i, alarmLevel: (i % 5) + 1, createdAtMs: alarmTime * 1000, isHistory: 0 }
      ))
    );
    const rows2 = await allRows(DEV, meter2);
    const createdCount = serviceResults.filter((r) => r.created).length;
    check(rows2.length === 1, '并发直接调用 Service 最终只有一条告警记录', rows2.length);
    check(rows2.filter((r) => r.resolved === 0).length === 1, '并发直连最终恰好一条未解决记录');
    check(createdCount === 1, '只有一个并发调用返回 created=true', createdCount);

    // 数据库层触发器直接拦截（即使绕过 Service 直接 INSERT 也只允许一条）
    const meter3 = 'u-009-trigger';
    await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved)
       VALUES (?, ?, 'vendor', '触发器测试1', ?, 'MQTT', 0)`,
      [GW, DEV, meter3]
    );
    let triggerBlocked = false;
    try {
      await database.run(
        `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved)
         VALUES (?, ?, 'vendor', '触发器测试2', ?, 'MQTT', 0)`,
        [GW, DEV, meter3]
      );
    } catch (e) {
      triggerBlocked = String(e && e.message).includes('UNRESOLVED_ALARM_ALREADY_EXISTS');
    }
    const rows3 = await allRows(DEV, meter3);
    check(triggerBlocked, '数据库触发器拦截未解决重复直接写入');
    check(rows3.length === 1, '触发器拦截后仍只有一条记录', rows3.length);
  }

  // ==========================================================
  console.log('\n[测试10] 历史存量重复记录');
  // ==========================================================
  {
    // 模拟上线前历史库已存在同一唯一键的两条未解决记录（历史时间、级别、序号不同）。
    // 真实历史迁移路径：先写入重复行，再在「无唯一索引」条件下验证迁移不破坏；
    // 当前测试库在启动时已创建了唯一索引，因此这里先临时移除索引与触发器模拟存量库，
    // 再重新执行迁移逻辑（通过新建独立连接无法直接调用私有方法，按等价 SQL 模拟
    // 启动时的存量识别：仅做只读查询、绝不改动历史行）。
    const meter = 'u-010-legacy';
    await database.run('DROP INDEX IF EXISTS ux_alarms_unresolved_key');
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins');
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_upd');
    const t1 = Math.floor(Date.now() / 1000) - 7200;
    const t2 = Math.floor(Date.now() / 1000) - 3600;
    await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '存量告警A', ?, 'MQTT', 0, '801', 2, 0, ?)`,
      [GW, DEV, meter, t1]
    );
    await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '存量告警B', ?, 'MQTT', 0, '802', 4, 0, ?)`,
      [GW, DEV, meter, t2]
    );
    const before = await allRows(DEV, meter);
    check(before.length === 2 && before.every((r) => r.resolved === 0),
      '构造出存量两条相同唯一键的未解决记录', before.length);

    // 模拟启动迁移的只读存量检测（与 database.ensureAlarmUnresolvedUniqueness 同 SQL）
    const dupGroups = await database.query(
      `SELECT device_id, type, value, COUNT(*) AS count, GROUP_CONCAT(id) AS ids
         FROM alarms
        WHERE resolved = 0 AND value IS NOT NULL
        GROUP BY device_id, type, value
       HAVING COUNT(*) > 1`
    );
    const targetGroup = dupGroups.find((g) => g.device_id === GW && g.type === DEV && g.value === meter);
    check(!!targetGroup && Number(targetGroup.count) === 2,
      '迁移检测 SQL 能识别存量重复组（identify）', targetGroup);

    const afterDetect = await allRows(DEV, meter);
    check(afterDetect.length === 2 &&
      afterDetect.every((r) => r.resolved === 0 && r.resolved_at == null) &&
      afterDetect[0].created_at === t1 && afterDetect[1].created_at === t2 &&
      afterDetect[0].alarm_level === 2 && afterDetect[1].alarm_level === 4 &&
      String(afterDetect[0].serial_no) === '801' && String(afterDetect[1].serial_no) === '802',
      '存量识别不删除、不关闭、不修改任何历史记录的字段（时间/级别/序号原样）',
      afterDetect.map((r) => ({ id: r.id, resolved: r.resolved, created_at: r.created_at, level: r.alarm_level, sn: r.serial_no })));

    // 新代码收到该三字段的消除报文：必须将该组合下所有未解决记录统一消除
    const clearTime = Math.floor(Date.now() / 1000);
    await sendAlarm(GW, {
      alarmFlag: 0, meterId: meter, devId: DEV, serialNo: 999, alarmLevel: 3,
      alarmTime: t1, clearTime,
    });
    const afterClear = await allRows(DEV, meter);
    check(afterClear.every((r) => r.resolved === 1 && r.resolved_at === clearTime * 1000),
      '消除报文将该三字段下所有存量未解决记录统一标记已解决并统一使用 clearTime',
      afterClear.map((r) => ({ id: r.id, resolved: r.resolved, resolved_at: r.resolved_at })));
    check(afterClear[0].created_at === t1 && afterClear[1].created_at === t2 &&
      afterClear[0].alarm_level === 2 && afterClear[1].alarm_level === 4 &&
      String(afterClear[0].serial_no) === '801' && String(afterClear[1].serial_no) === '802',
      '整组消除保留原有序列号/级别/产生时间',
      afterClear.map((r) => ({ sn: r.serial_no, lv: r.alarm_level, ct: r.created_at })));
    check(afterClear.length === 2, '消除不新增/删除记录', afterClear.length);

    // 消除完成后该三字段无未解决记录：新产生报文可以正常创建新的未解决告警
    await sendAlarm(GW, { meterId: meter, devId: DEV, serialNo: 1000, alarmLevel: 5, alarmTime: t2 });
    const afterProduce = await allRows(DEV, meter);
    check(afterProduce.length === 3 &&
      afterProduce.filter((r) => r.resolved === 0).length === 1 &&
      String(afterProduce[2].serial_no) === '1000',
      '存量重复整组消除后可正常产生新的未解决告警',
      afterProduce.map((r) => ({ id: r.id, resolved: r.resolved, sn: r.serial_no })));

    // 恢复数据库约束（存量重复已整组消除 → 无重复，按启动迁移逻辑恢复触发器与唯一索引）。
    // 必须 DROP 后 CREATE：CREATE TRIGGER IF NOT EXISTS 不会替换已存在的同名旧定义。
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins');
    await database.run(`
      CREATE TRIGGER trg_alarms_unresolved_unique_ins
      BEFORE INSERT ON alarms
      WHEN NEW.resolved = 0 AND NEW.value IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'UNRESOLVED_ALARM_ALREADY_EXISTS')
        WHERE EXISTS (
          SELECT 1 FROM alarms
          WHERE device_id = NEW.device_id AND type = NEW.type
            AND value = NEW.value AND resolved = 0
        );
      END
    `);
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_upd');
    await database.run(`
      CREATE TRIGGER trg_alarms_unresolved_unique_upd
      BEFORE UPDATE OF resolved, device_id, type, value ON alarms
      WHEN NEW.resolved = 0 AND NEW.value IS NOT NULL
        AND (
          OLD.resolved <> 0
          OR OLD.device_id IS NOT NEW.device_id
          OR OLD.type IS NOT NEW.type
          OR OLD.value IS NOT NEW.value
        )
      BEGIN
        SELECT RAISE(ABORT, 'UNRESOLVED_ALARM_ALREADY_EXISTS')
        WHERE EXISTS (
          SELECT 1 FROM alarms
          WHERE device_id = NEW.device_id AND type = NEW.type
            AND value = NEW.value AND resolved = 0
            AND id <> NEW.id
        );
      END
    `);
    await database.run(`
      CREATE UNIQUE INDEX IF NOT EXISTS ux_alarms_unresolved_key
      ON alarms(device_id, type, value)
      WHERE resolved = 0 AND value IS NOT NULL
    `);
  }

  // ==========================================================
  console.log('\n[测试11] 数据库触发器拦截 UPDATE 引入的重复未解决记录');
  // ==========================================================
  {
    const meterA = 'u-011a';
    const meterB = 'u-011b';
    await sendAlarm(GW, { meterId: meterA, serialNo: 3001, alarmLevel: 2 });
    await sendAlarm(GW, { meterId: meterB, serialNo: 3002, alarmLevel: 3 });
    const rowA = (await allRows(DEV, meterA))[0];
    const rowB = (await allRows(DEV, meterB))[0];
    check(rowA && rowB && rowA.resolved === 0 && rowB.resolved === 0, 'A/B 两条未解决记录已创建');

    // 1) 修改未解决记录的 value 使其与另一条未解决记录同键 → 必须被拦截
    let blockedByValueUpdate = false;
    try {
      await database.run('UPDATE alarms SET value = ? WHERE id = ?', [meterA, rowB.id]);
    } catch (e) {
      blockedByValueUpdate = String(e && e.message).includes('UNRESOLVED_ALARM_ALREADY_EXISTS');
    }
    check(blockedByValueUpdate, 'UPDATE 修改 value 引入重复未解决记录被触发器拦截');
    const rowBAfter1 = (await allRows(DEV, meterB))[0];
    check(rowBAfter1 && rowBAfter1.value === meterB && rowBAfter1.resolved === 0,
      '被拦截的 UPDATE 未改变记录', rowBAfter1 && { value: rowBAfter1.value, resolved: rowBAfter1.resolved });

    // 2) 已解决记录改回未解决：构造一条与 rowA 同三字段、但 resolved=1 的历史记录，
    //    把它改回 resolved=0 会与 rowA 形成重复未解决 → 必须被触发器拦截
    const resolvedSameKey = await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved, resolved_at,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '已解决同键历史', ?, 'MQTT', 1, 111, '3100', 2, 0, ?)`,
      [GW, DEV, meterA, Math.floor(Date.now() / 1000) - 500]
    );
    let blockedByResolvedUpdate = false;
    try {
      await database.run('UPDATE alarms SET resolved = 0 WHERE id = ?', [resolvedSameKey.lastID]);
    } catch (e) {
      blockedByResolvedUpdate = String(e && e.message).includes('UNRESOLVED_ALARM_ALREADY_EXISTS');
    }
    const rowResolvedAfter = await database.get(
      'SELECT resolved FROM alarms WHERE id = ?', [resolvedSameKey.lastID]
    );
    check(blockedByResolvedUpdate, 'UPDATE 把已解决记录改回 resolved=0 引入重复被触发器拦截');
    check(rowResolvedAfter && rowResolvedAfter.resolved === 1,
      '被拦截的 UPDATE 未改变 resolved 状态', rowResolvedAfter && rowResolvedAfter.resolved);
  }

  // ==========================================================
  console.log('\n[测试12] 消除/查重查询异常不得被当作“没有记录”');
  // ==========================================================
  {
    const meter = 'u-012-queryfail';
    // 用一个**临时同名视图**?? 不：直接制造查询失败最可靠的方式是临时把 alarms 表改名，
    // 使 WHERE device_id/type/value 查询报错（随后恢复原名）。
    // 1) 产生入口：查询失败必须抛错，不能继续创建新告警
    await sendAlarm(GW, { meterId: meter, serialNo: 4001, alarmLevel: 2 });
    const countBefore = (await allRows(DEV, meter)).length;

    // 2) 消除入口：查询失败必须抛错（handler 向上抛出 → routeUplink 回 -1），不能当成无记录
    //    这里直接调用严格查询方法验证异常不被吞掉
    await database.run('ALTER TABLE alarms RENAME TO alarms_tmp_query_fail');
    let produceThrew = false;
    let produceCreated = false;
    try {
      const r = await AlarmService.createAlarmIfAbsent(
        GW, DEV, 'vendor', '查询失败测试', 'u-012-queryfail-2', 'MQTT',
        { serialNo: 4002, alarmLevel: 3, createdAtMs: Date.now(), isHistory: 0 }
      );
      produceCreated = r.created;
    } catch (e) {
      produceThrew = true;
    }
    let findAllThrew = false;
    try {
      await AlarmService.findAllUnresolvedByMeter(GW, DEV, meter);
    } catch (e) {
      findAllThrew = true;
    }
    let findByMeterThrew = false;
    try {
      await AlarmService.findUnresolvedByMeter(GW, DEV, meter);
    } catch (e) {
      findByMeterThrew = true;
    }
    let resolveThrew = false;
    try {
      await AlarmService.resolveUnresolvedByMeter(GW, DEV, meter, Date.now());
    } catch (e) {
      resolveThrew = true;
    }
    await database.run('ALTER TABLE alarms_tmp_query_fail RENAME TO alarms');

    check(produceThrew && !produceCreated,
      '产生时查重查询失败会抛错且不创建新告警', { produceThrew, produceCreated });
    check(findAllThrew, '消除查询 findAllUnresolvedByMeter 失败时抛错（不返回空数组掩埋错误）');
    check(findByMeterThrew, 'findUnresolvedByMeter 查询失败时抛错（不把查询失败当成 null）');
    check(resolveThrew, 'resolveUnresolvedByMeter 查询失败时抛错（不当作无记录返回 0）');
    check((await allRows(DEV, meter)).length === countBefore,
      '查询失败期间未新增/修改任何告警记录');

    // 3) 产生入口 createAlarm 也走查重（不再绕过 createAlarmIfAbsent）
    const meter2 = 'u-012-createAlarm';
    await AlarmService.createAlarm(GW, DEV, 'vendor', '首次', meter2, 'MQTT', { serialNo: 4101, alarmLevel: 2 });
    const id2 = await AlarmService.createAlarm(GW, DEV, 'vendor', '重复', meter2, 'MQTT', { serialNo: 4102, alarmLevel: 4 });
    const rows2 = await allRows(DEV, meter2);
    check(rows2.length === 1 && Number(id2) === Number(rows2[0].id),
      'createAlarm 兼容入口同样按三字段查重（重复返回已有 ID，不新建）',
      rows2.map((r) => ({ id: r.id, sn: r.serial_no, lv: r.alarm_level })));

    // 4) createAlarm 兼容入口的默认参数 / 返回值类型 / 首次原始字段保留
    const meter3 = 'u-012-createAlarm-defaults';
    const id3 = await AlarmService.createAlarm(GW, DEV, 'vendor', '兼容默认参数', meter3);
    const rows3 = await allRows(DEV, meter3);
    check(typeof id3 === 'number' && id3 > 0 && rows3.length === 1 &&
      rows3[0].serial_no == null && rows3[0].alarm_level == null && rows3[0].is_history == null &&
      rows3[0].source === 'MQTT',
      'createAlarm 默认参数兼容：返回 number、非协议字段为 NULL、source 默认 MQTT',
      { idType: typeof id3, id3, rows3: rows3.map((r) => ({ sn: r.serial_no, lv: r.alarm_level, ih: r.is_history, source: r.source })) });
    const id4 = await AlarmService.createAlarm(GW, DEV, 'vendor', '重复默认', meter3);
    check(id4 === id3, 'createAlarm 重复调用返回同一已有 ID（number）', { id3, id4 });
  }

  // ==========================================================
  console.log('\n[测试13] 重复产生不重复推送');
  // ==========================================================
  {
    const NotifyService = require('../src/services/notifyService').default;
    const originalPush = NotifyService.pushForAlarm;
    const pushes = [];
    NotifyService.pushForAlarm = async (alarmId, alarm) => { pushes.push({ alarmId, alarm }); };
    try {
      const meter = 'u-013-push';
      await sendAlarm(GW, { meterId: meter, serialNo: 5001, alarmLevel: 2 });
      // 等待异步 push 微任务执行（triggerAlarmPush 为 fire-and-forget）
      await new Promise((r) => setTimeout(r, 30));
      const firstPushCount = pushes.length;
      await sendAlarm(GW, { meterId: meter, serialNo: 5002, alarmLevel: 4 });
      await AlarmService.createAlarm(GW, DEV, 'vendor', '重复推送测试', meter, 'MQTT', { serialNo: 5003, alarmLevel: 5 });
      await new Promise((r) => setTimeout(r, 30));
      const rows = await allRows(DEV, meter);
      check(firstPushCount === 1, '首次产生触发一次告警推送', firstPushCount);
      check(pushes.length === 1, '重复上报（协议重复 + createAlarm 重复）均不再次推送', pushes.length);
      check(rows.length === 1 && String(rows[0].serial_no) === '5001' && rows[0].alarm_level === 2,
        '重复上报不新建、保留首次原始字段', rows.map((r) => ({ sn: r.serial_no, lv: r.alarm_level })));

      // 约束冲突路径同样不推送：模拟事务内查重“看不到”记录但唯一约束拦截（并发窗口）
      const meter2 = 'u-013-push-conflict';
      await sendAlarm(GW, { meterId: meter2, serialNo: 5101, alarmLevel: 2 });
      await new Promise((r) => setTimeout(r, 30));
      const pushCountBeforeConflict = pushes.length;
      // 临时让 Strict 查重返回 null，使事务直接 INSERT 撞上唯一索引/触发器
      const strictDesc = Object.getOwnPropertyDescriptor(AlarmService, 'findUnresolvedByMeterStrict');
      AlarmService.findUnresolvedByMeterStrict = async () => null;
      let conflictOutcome;
      try {
        conflictOutcome = await AlarmService.createAlarmIfAbsent(
          GW, DEV, 'vendor', '并发窗口冲突', meter2, 'MQTT', { serialNo: 5102, alarmLevel: 3 }
        );
      } finally {
        // 恢复原 strict 方法（保持私有方法描述符位置）
        Object.defineProperty(AlarmService, 'findUnresolvedByMeterStrict', strictDesc);
      }
      await new Promise((r) => setTimeout(r, 30));
      const conflictRows = await allRows(DEV, meter2);
      check(conflictOutcome && conflictOutcome.created === false,
        '唯一约束冲突时 createAlarmIfAbsent 返回 created=false', conflictOutcome && { created: conflictOutcome.created });
      check(pushes.length === pushCountBeforeConflict,
        '唯一约束冲突路径不会重复推送', { before: pushCountBeforeConflict, after: pushes.length });
      check(conflictRows.length === 1 && String(conflictRows[0].serial_no) === '5101',
        '唯一约束冲突时未留下第二条记录且保留原记录', conflictRows.map((r) => ({ sn: r.serial_no })));
    } finally {
      NotifyService.pushForAlarm = originalPush;
    }
  }

  // ==========================================================
  console.log('\n[测试14] 产生与消除并发、两个消除并发、手动与协议消除并发');
  // ==========================================================
  {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // 1) 产生与消除同时发生（同一网关串行队列 + 直接并发调用 Service 两条路径）
    const meter = 'u-014-gen-clear';
    const alarmTime = Math.floor(Date.now() / 1000) - 10;
    await Promise.all([
      sendAlarm(GW, { meterId: meter, serialNo: 6001, alarmLevel: 2, alarmTime }),
      sendAlarm(GW, { meterId: meter, alarmFlag: 0, serialNo: 6002, alarmLevel: 3, alarmTime, clearTime: Math.floor(Date.now() / 1000) }),
      sendAlarm(GW, { meterId: meter, serialNo: 6003, alarmLevel: 4, alarmTime }),
    ]);
    const rowsGenClear = await allRows(DEV, meter);
    check(rowsGenClear.filter((r) => r.resolved === 0).length <= 1,
      '产生与消除并发后最多一条未解决记录', rowsGenClear.map((r) => ({ id: r.id, sn: r.serial_no, resolved: r.resolved })));
    check(rowsGenClear.every((r) => r.resolved === 0 || r.resolved === 1),
      '并发后记录状态合法（0/1）');

    // 2) 两个消除报文同时到达（同一网关串行队列）
    const meter2 = 'u-014-two-clear';
    await sendAlarm(GW, { meterId: meter2, serialNo: 6101, alarmLevel: 2, alarmTime });
    await Promise.all([
      sendAlarm(GW, { meterId: meter2, alarmFlag: 0, serialNo: 6102, alarmLevel: 2, alarmTime, clearTime: Math.floor(Date.now() / 1000) }),
      sendAlarm(GW, { meterId: meter2, alarmFlag: 0, serialNo: 6103, alarmLevel: 5, alarmTime, clearTime: Math.floor(Date.now() / 1000) + 1 }),
    ]);
    const rowsTwoClear = await allRows(DEV, meter2);
    check(rowsTwoClear.length === 1 && rowsTwoClear[0].resolved === 1,
      '两个消除报文并发后记录已解决且未新增', rowsTwoClear.map((r) => ({ resolved: r.resolved })));

    // 3) Web 手动消除与 FSU 协议消除同时发生（直接并发调用 Service，绕过网关串行队列）
    const meter3 = 'u-014-manual-protocol';
    await sendAlarm(GW, { meterId: meter3, serialNo: 6201, alarmLevel: 2, alarmTime });
    const target3 = (await allRows(DEV, meter3))[0];
    const clearSec = Math.floor(Date.now() / 1000);
    const results = await Promise.allSettled([
      AlarmService.resolveAlarm(target3.id, null),
      AlarmService.resolveUnresolvedByMeter(GW, DEV, meter3, clearSec * 1000),
      AlarmService.resolveAlarm(target3.id, null),
    ]);
    const rowsManual = await allRows(DEV, meter3);
    check(rowsManual.length === 1 && rowsManual[0].resolved === 1,
      '手动消除与协议消除并发后记录已解决且未新增', rowsManual.map((r) => ({ resolved: r.resolved, at: r.resolved_at })));
    check(results.every((r) => r.status === 'fulfilled'),
      '并发消除调用均正常返回（不抛未处理异常）', results.map((r) => r.status));

    // 4) 直接并发创建多条相同告警（绕过网关串行队列）
    const meter4 = 'u-014-direct-create';
    const directResults = await Promise.all(
      Array.from({ length: 10 }, (_, i) => AlarmService.createAlarmIfAbsent(
        GW, DEV, 'vendor', `直接并发-${i}`, meter4, 'MQTT',
        { serialNo: 6300 + i, alarmLevel: (i % 5) + 1, createdAtMs: alarmTime * 1000, isHistory: 0 }
      ))
    );
    const rowsDirect = await allRows(DEV, meter4);
    check(rowsDirect.length === 1 && rowsDirect.filter((r) => r.resolved === 0).length === 1,
      '直接并发创建最终只有一条未解决记录', rowsDirect.length);
    check(directResults.filter((r) => r.created).length === 1,
      '直接并发创建只有一个调用返回 created=true', directResults.filter((r) => r.created).length);
  }

  // ==========================================================
  // 附加回归：同一 serialNo 不同网关互不影响（device_id 维度）
  // ==========================================================
  console.log('\n[附加] 不同网关（device_id）互不影响');
  {
    const meter = 'u-011';
    await sendAlarm(GW, { meterId: meter, serialNo: 700, alarmLevel: 2 });
    await sendAlarm(GW2, { meterId: meter, serialNo: 700, alarmLevel: 2 });
    const rows1 = await allRows(DEV, meter);
    const rows2 = await database.query(
      'SELECT * FROM alarms WHERE device_id = ? AND type = ? AND value = ? ORDER BY id',
      [GW2, DEV, meter]
    );
    check(rows1.length === 1 && rows2.length === 1, '不同网关同测点同类型各自创建一条', { gw1: rows1.length, gw2: rows2.length });
  }

  // ==========================================================
  // 附加：未解决告警消除后，其他已关闭历史行不阻止再次产生
  // （同键多条 resolved=1 的历史记录可共存，唯一约束仅约束 resolved=0）
  // ==========================================================
  console.log('\n[附加] 唯一性只约束未解决记录（历史已解决可共存）');
  {
    const meter = 'u-012';
    for (let i = 0; i < 3; i++) {
      await sendAlarm(GW, { meterId: meter, serialNo: 800 + i, alarmLevel: 2 });
      await sendAlarm(GW, {
        alarmFlag: 0, meterId: meter, serialNo: 800 + i, alarmLevel: 2,
        clearTime: Math.floor(Date.now() / 1000) + i,
      });
    }
    await sendAlarm(GW, { meterId: meter, serialNo: 900, alarmLevel: 3 });
    const rows = await allRows(DEV, meter);
    const unresolved = rows.filter((r) => r.resolved === 0);
    const resolved = rows.filter((r) => r.resolved === 1);
    check(resolved.length === 3 && unresolved.length === 1,
      '同一三字段可有多条已解决历史记录 + 一条未解决', { resolved: resolved.length, unresolved: unresolved.length });
  }

  // ==========================================================
  console.log('\n[测试15] 真实迁移：旧触发器升级替换 + 存量重复跳过索引 + 清理后重建索引');
  // ==========================================================
  {
    const migrate = () => database.ensureAlarmUnresolvedUniqueness();
    // 构造升级前状态：旧触发器定义 + 错误定义的旧索引
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins');
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_upd');
    await database.run('DROP INDEX IF EXISTS ux_alarms_unresolved_key');
    await database.run(`
      CREATE TRIGGER trg_alarms_unresolved_unique_ins BEFORE INSERT ON alarms
      BEGIN SELECT RAISE(ABORT, 'OLD_INS_DEF'); END
    `);
    await database.run(`
      CREATE TRIGGER trg_alarms_unresolved_unique_upd BEFORE UPDATE OF resolved ON alarms
      BEGIN SELECT RAISE(ABORT, 'OLD_UPD_DEF'); END
    `);
    await database.run('CREATE INDEX ux_alarms_unresolved_key ON alarms(device_id, type)');

    // 构造存量重复（同三字段两条未解决，不同 serialNo/alarmLevel/created_at）
    const meter = 'u-015-legacy-dup';
    const t1 = Math.floor(Date.now() / 1000) - 7200;
    const t2 = Math.floor(Date.now() / 1000) - 3600;
    // 先临时移除旧触发器插入历史行（旧触发器会拦截所有插入），再恢复旧定义模拟升级前库
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins');
    const legacyA = await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '升级存量A', ?, 'MQTT', 0, '1501', 2, 0, ?)`,
      [GW, DEV, meter, t1]
    );
    const legacyB = await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '升级存量B', ?, 'MQTT', 0, '1502', 4, 0, ?)`,
      [GW, DEV, meter, t2]
    );
    await database.run(`
      CREATE TRIGGER trg_alarms_unresolved_unique_ins BEFORE INSERT ON alarms
      BEGIN SELECT RAISE(ABORT, 'OLD_INS_DEF'); END
    `);

    await migrate();

    const trgIns = await database.get(
      `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_alarms_unresolved_unique_ins'`
    );
    const trgUpd = await database.get(
      `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_alarms_unresolved_unique_upd'`
    );
    const idxAfterLegacy = await database.get(
      `SELECT sql FROM sqlite_master WHERE type='index' AND name='ux_alarms_unresolved_key'`
    );
    check(!!trgIns && !trgIns.sql.includes('OLD_INS_DEF') &&
      trgIns.sql.includes('UNRESOLVED_ALARM_ALREADY_EXISTS'),
      '迁移后旧 INSERT 触发器定义已被 DROP/CREATE 替换为三字段规则定义');
    check(!!trgUpd && !trgUpd.sql.includes('OLD_UPD_DEF') &&
      trgUpd.sql.includes('BEFORE UPDATE OF resolved, device_id, type, value') &&
      trgUpd.sql.includes('UNRESOLVED_ALARM_ALREADY_EXISTS'),
      '迁移后旧 UPDATE 触发器定义已被替换（覆盖 resolved/device_id/type/value）');
    check(!idxAfterLegacy, '存在存量重复时迁移不创建唯一索引（避免失败/不清理历史）');

    const legacyRows = await database.query(
      'SELECT * FROM alarms WHERE device_id = ? AND type = ? AND value = ? ORDER BY id',
      [GW, DEV, meter]
    );
    check(legacyRows.length === 2 &&
      legacyRows.every((r) => r.resolved === 0 && r.resolved_at == null) &&
      legacyRows[0].created_at === t1 && legacyRows[1].created_at === t2 &&
      legacyRows[0].alarm_level === 2 && legacyRows[1].alarm_level === 4 &&
      String(legacyRows[0].serial_no) === '1501' && String(legacyRows[1].serial_no) === '1502' &&
      legacyRows[0].message === '升级存量A' && legacyRows[1].message === '升级存量B',
      '存量重复记录迁移后字段原样保留（不删除/不关闭/不修改）',
      legacyRows.map((r) => ({ id: r.id, resolved: r.resolved, sn: r.serial_no, lv: r.alarm_level, ct: r.created_at })));
    check(legacyRows[0].id === legacyA.lastID && legacyRows[1].id === legacyB.lastID,
      '存量重复记录 id 未被变更');

    // 存量重复时触发器仍有效：直接插入第三条重复必须被拦截
    let blockedWithLegacyDup = false;
    try {
      await database.run(
        `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved)
         VALUES (?, ?, 'vendor', '第三条', ?, 'MQTT', 0)`,
        [GW, DEV, meter]
      );
    } catch (e) {
      blockedWithLegacyDup = String(e && e.message).includes('UNRESOLVED_ALARM_ALREADY_EXISTS');
    }
    const afterThird = await database.query(
      'SELECT COUNT(*) AS c FROM alarms WHERE device_id = ? AND type = ? AND value = ?',
      [GW, DEV, meter]
    );
    check(blockedWithLegacyDup && Number(afterThird[0].c) === 2,
      '存量重复时触发器仍拦截新增重复未解决记录（不产生第三条）',
      { blockedWithLegacyDup, count: afterThird[0].c });

    // 整组消除存量重复后，再次执行迁移 → 唯一索引按正确三字段定义创建
    const clearSec = Math.floor(Date.now() / 1000);
    await AlarmService.resolveUnresolvedByMeter(GW, DEV, meter, clearSec * 1000);
    await migrate();
    const idxAfterClear = await database.get(
      `SELECT sql FROM sqlite_master WHERE type='index' AND name='ux_alarms_unresolved_key'`
    );
    check(!!idxAfterClear &&
      /create\s+unique\s+index\s+ux_alarms_unresolved_key\s+on\s+alarms\s*\(\s*device_id\s*,\s*type\s*,\s*value\s*\)\s+where\s+resolved\s*=\s*0\s+and\s+value\s+is\s+not\s+null/i
        .test(idxAfterClear.sql),
      '存量重复整组消除后重新迁移：按 device_id+type+value 部分唯一索引正确创建（旧错误定义索引已重建）',
      idxAfterClear && idxAfterClear.sql);

    // 迁移后唯一索引真正拦截重复未解决插入
    await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved)
       VALUES (?, ?, 'vendor', '索引约束首条', ?, 'MQTT', 0)`,
      [GW, DEV, 'u-015-index-check']
    );
    let blockedByIndex = false;
    try {
      await database.run(
        `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved)
         VALUES (?, ?, 'vendor', '索引约束重复', ?, 'MQTT', 0)`,
        [GW, DEV, 'u-015-index-check']
      );
    } catch (e) {
      // 触发器先于唯一索引拦截也会报同样消息；此处验证拦截结果与记录数
      blockedByIndex = String(e && e.message).includes('UNRESOLVED_ALARM_ALREADY_EXISTS')
        || /UNIQUE constraint failed/i.test(String(e && e.message));
    }
    const indexCheckCount = await database.query(
      'SELECT COUNT(*) AS c FROM alarms WHERE device_id = ? AND type = ? AND value = ? AND resolved = 0',
      [GW, DEV, 'u-015-index-check']
    );
    check(blockedByIndex && Number(indexCheckCount[0].c) === 1,
      '迁移后的约束实际拦截重复未解决插入（只剩一条）', { blockedByIndex, count: indexCheckCount[0].c });
  }

  // ==========================================================
  console.log('\n[测试16] 迁移中途失败：触发器 DROP/CREATE 事务回滚');
  // ==========================================================
  {
    // 先放置明确的旧触发器定义（若失败应保持原样）
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins');
    await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_upd');
    await database.run(`
      CREATE TRIGGER trg_alarms_unresolved_unique_ins BEFORE INSERT ON alarms
      BEGIN SELECT RAISE(ABORT, 'OLD_INS_ROLLBACK'); END
    `);
    await database.run(`
      CREATE TRIGGER trg_alarms_unresolved_unique_upd BEFORE UPDATE OF resolved ON alarms
      BEGIN SELECT RAISE(ABORT, 'OLD_UPD_ROLLBACK'); END
    `);

    const origRun = database.run.bind(database);
    let injected = false;
    database.run = async function (sql, params) {
      if (!injected && /CREATE TRIGGER trg_alarms_unresolved_unique_upd/.test(String(sql))) {
        injected = true;
        throw new Error('SIMULATED_MIGRATION_FAILURE');
      }
      return origRun(sql, params);
    };
    let migrateThrew = false;
    let migrateMsg = '';
    try {
      await database.ensureAlarmUnresolvedUniqueness();
    } catch (e) {
      migrateThrew = true;
      migrateMsg = String(e && e.message);
    } finally {
      database.run = origRun;
    }
    const trgInsAfter = await database.get(
      `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_alarms_unresolved_unique_ins'`
    );
    const trgUpdAfter = await database.get(
      `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_alarms_unresolved_unique_upd'`
    );
    check(migrateThrew && migrateMsg.includes('SIMULATED_MIGRATION_FAILURE'),
      '迁移中途失败向上抛出（fail-fast，不静默吞错）', { migrateThrew, migrateMsg });
    check(!!trgInsAfter && trgInsAfter.sql.includes('OLD_INS_ROLLBACK') &&
      !!trgUpdAfter && trgUpdAfter.sql.includes('OLD_UPD_ROLLBACK'),
      '触发器 DROP/CREATE 失败整体回滚：旧触发器定义完整保留（不会留下半升级状态）',
      [trgInsAfter, trgUpdAfter].map((t) => t && t.sql));

    // 恢复正确的触发器定义，避免影响后续运行
    await database.ensureAlarmUnresolvedUniqueness();
    const trgInsRestored = await database.get(
      `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_alarms_unresolved_unique_ins'`
    );
    check(!!trgInsRestored && trgInsRestored.sql.includes('UNRESOLVED_ALARM_ALREADY_EXISTS') &&
      !trgInsRestored.sql.includes('OLD_INS_ROLLBACK'),
      '回滚后再次迁移能够正常完成并替换旧触发器定义');
  }

  // 清理：等待 alarmReport 异步原始报文归档落盘后再删除临时目录，避免异步 ENOENT 警告
  await flushRawAlarmArchive().catch(() => undefined);
  await database.close().catch(() => undefined);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch { /* ignore */ }

  console.log('');
  if (failed > 0) {
    console.error(`FAILED: ${failed} 项未通过`);
    process.exitCode = 1;
  } else {
    console.log('PASS: FSU 告警唯一性规则全部测试通过');
  }
}

main().catch((err) => {
  console.error('测试执行失败:', err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exitCode = 1;
});
