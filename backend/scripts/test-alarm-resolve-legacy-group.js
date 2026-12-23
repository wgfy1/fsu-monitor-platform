/**
 * FSU 告警存量重复记录「一次消除整组」专项测试（独立临时库，不连 MQTT / 不碰生产库）
 *
 * 需求：同一 device_id + type + value 已存在多条历史未解决记录时，
 * 收到一次符合新业务规则的消除报文后，必须将该组合下所有未解决记录统一标记为已解决。
 *
 * 覆盖：
 *   A. 协议消除（alarmFlag=0）：
 *      - 两条同三字段、不同 serialNo/alarmLevel 的历史未解决记录 + 其他测点未解决记录
 *      - 一次消除报文 → 两条全部 resolved=1，其他测点保持 resolved=0
 *      - 两条原有 alarm_level / serial_no / created_at / message 等字段均未被修改
 *      - resolved_at 统一等于本次消除报文 clearTime×1000（毫秒，与库内既有单位一致）
 *      - 再次消除同一组合（无未解决记录）→ 不执行更新、不改变已有 resolved_at
 *   B. Web 手动消除（AlarmService.resolveAlarm，路由所调用）：
 *      - 消除其中任意一条（包含非首条）→ 同三字段全部未解决记录一并消除
 *      - 其他测点、其他告警类型保持未解决
 *      - 原有字段保持不变；不传时间时使用毫秒时间
 *      - 消除不存在/已解决记录返回 false，不执行更新
 *   C. 无关记录保持原样：已解决历史记录、value 为 NULL 的记录不被误改
 *
 * 运行：cd backend && node scripts/test-alarm-resolve-legacy-group.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fsu-alarm-legacy-group-test-'));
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

const GW = '00534e080401';
const DEV = '1061001';
const DEV2 = '2060001';
const METER = '12061040001';
const METER_OTHER = '12061040002';
let msgSeq = 0;

async function sendAlarm(overrides = {}) {
  const body = {
    id: `lg-${++msgSeq}`,
    timestamp: Date.now(),
    method: 'alarmReport',
    params: {
      alarmFlag: 1,
      alarmLevel: 2,
      alarmTime: Math.floor(Date.now() / 1000) - 10,
      devId: DEV,
      meterId: METER,
      serialNo: 100,
      isHistory: 0,
      ...overrides,
    },
  };
  await routeUplink(`gw/v1/alarmReport/${GW}`, Buffer.from(JSON.stringify(body), 'utf8'), GW);
  return body;
}

async function rowsOf(devId, meterId) {
  return database.query(
    'SELECT * FROM alarms WHERE device_id = ? AND type = ? AND value = ? ORDER BY id',
    [GW, devId, meterId]
  );
}

/** 临时移除唯一约束/触发器，模拟上线前已存在重复未解决记录的历史库 */
async function withoutUniqueness(fn) {
  await database.run('DROP INDEX IF EXISTS ux_alarms_unresolved_key');
  await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins');
  await database.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_upd');
  try {
    await fn();
  } finally {
    // 按当前状态恢复约束：仍有重复时只恢复触发器，无重复时恢复唯一索引 + 触发器
    const dup = await database.query(
      `SELECT device_id, type, value FROM alarms
        WHERE resolved = 0 AND value IS NOT NULL
        GROUP BY device_id, type, value HAVING COUNT(*) > 1`
    );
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
            AND value = NEW.value AND resolved = 0 AND id <> NEW.id
        );
      END
    `);
    if (dup.length === 0) {
      await database.run(`
        CREATE UNIQUE INDEX IF NOT EXISTS ux_alarms_unresolved_key
        ON alarms(device_id, type, value)
        WHERE resolved = 0 AND value IS NOT NULL
      `);
    }
  }
}

async function insertLegacyDuplicate(devId, meterId, opts = {}) {
  const t1 = opts.t1 ?? Math.floor(Date.now() / 1000) - 7200;
  const t2 = opts.t2 ?? Math.floor(Date.now() / 1000) - 3600;
  const r1 = await database.run(
    `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                         serial_no, alarm_level, is_history, created_at)
     VALUES (?, ?, 'vendor', ?, ?, 'MQTT', 0, ?, ?, 0, ?)`,
    [GW, devId, opts.m1 ?? '存量告警A', meterId, opts.sn1 ?? '801', opts.lv1 ?? 2, t1]
  );
  const r2 = await database.run(
    `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                         serial_no, alarm_level, is_history, created_at)
     VALUES (?, ?, 'vendor', ?, ?, 'MQTT', 0, ?, ?, 0, ?)`,
    [GW, devId, opts.m2 ?? '存量告警B', meterId, opts.sn2 ?? '802', opts.lv2 ?? 4, t2]
  );
  return { id1: r1.lastID, id2: r2.lastID, t1, t2 };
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
  console.log('\n[A] 协议消除：一次消除同三字段全部历史未解决记录');
  // ==========================================================
  await withoutUniqueness(async () => {
    // 目标组合：两条历史未解决（不同 serialNo / alarmLevel / 产生时间 / 文案）
    const legacy = await insertLegacyDuplicate(DEV, METER);
    // 其他测点、同测点其他告警类型的未解决记录（不得受影响）
    const otherMeter = await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '其他测点告警', ?, 'MQTT', 0, '901', 3, 0, ?)`,
      [GW, DEV, METER_OTHER, Math.floor(Date.now() / 1000) - 1800]
    );
    const otherType = await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '同测点其他类型告警', ?, 'MQTT', 0, '902', 5, 0, ?)`,
      [GW, DEV2, METER, Math.floor(Date.now() / 1000) - 1200]
    );
    // 已解决历史行（同组合）不得被改写 resolved_at
    const oldResolved = await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved, resolved_at,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '已解决历史告警', ?, 'MQTT', 1, 1111111, '700', 1, 0, ?)`,
      [GW, DEV, METER, Math.floor(Date.now() / 1000) - 9000]
    );
    // value IS NULL 的旧物模型告警不得被误改
    const nullValue = await database.run(
      `INSERT INTO alarms (device_id, type, severity, message, value, source, resolved,
                           serial_no, alarm_level, is_history, created_at)
       VALUES (?, ?, 'vendor', '旧物模型告警', NULL, 'MQTT', 0, NULL, NULL, NULL, ?)`,
      [GW, DEV, Math.floor(Date.now() / 1000) - 8000]
    );

    const before = await rowsOf(DEV, METER);
    check(before.length === 3 && before[0].resolved === 0 && before[1].resolved === 0 && before[2].resolved === 1,
      '构造出同三字段两条未解决 + 一条已解决历史记录', before.map((r) => r.resolved));

    const clearSec = Math.floor(Date.now() / 1000);
    await sendAlarm({
      alarmFlag: 0, meterId: METER, devId: DEV, serialNo: 999, alarmLevel: 3,
      alarmTime: legacy.t1, clearTime: clearSec,
    });

    const after = await rowsOf(DEV, METER);
    const dup1 = after.find((r) => r.id === legacy.id1);
    const dup2 = after.find((r) => r.id === legacy.id2);
    const resolvedHist = after.find((r) => r.id === oldResolved.lastID);
    check(after.length === 3, '消除不新增/删除记录', after.length);
    check(dup1 && dup1.resolved === 1 && dup2 && dup2.resolved === 1,
      '两条存量重复未解决记录全部标记为已解决', after.map((r) => ({ id: r.id, resolved: r.resolved })));
    check(dup1 && dup2 && dup1.resolved_at === clearSec * 1000 && dup2.resolved_at === clearSec * 1000,
      '两条统一使用本次消除报文的 clearTime（毫秒单位）作为 resolved_at',
      after.map((r) => ({ id: r.id, resolved_at: r.resolved_at, expect: clearSec * 1000 })));
    check(dup1 && String(dup1.serial_no) === '801' && dup1.alarm_level === 2 && dup1.created_at === legacy.t1 &&
      dup1.message === '存量告警A' &&
      dup2 && String(dup2.serial_no) === '802' && dup2.alarm_level === 4 && dup2.created_at === legacy.t2 &&
      dup2.message === '存量告警B',
      '原有 serialNo / alarmLevel / 产生时间 / 文案均未被修改',
      [dup1, dup2].map((r) => ({ id: r.id, sn: r.serial_no, lv: r.alarm_level, ct: r.created_at, msg: r.message })));
    check(resolvedHist && resolvedHist.resolved === 1 && resolvedHist.resolved_at === 1111111,
      '同组合已解决历史记录的 resolved_at 未被改写', resolvedHist && resolvedHist.resolved_at);

    const otherMeterRows = await rowsOf(DEV, METER_OTHER);
    const otherTypeRows = await rowsOf(DEV2, METER);
    check(otherMeterRows.length === 1 && otherMeterRows[0].resolved === 0,
      '其他测点的告警保持未解决', otherMeterRows.map((r) => r.resolved));
    check(otherTypeRows.length === 1 && otherTypeRows[0].resolved === 0,
      '同测点其他告警类型的告警保持未解决', otherTypeRows.map((r) => r.resolved));
    const nullRow = await database.get('SELECT resolved FROM alarms WHERE id = ?', [nullValue.lastID]);
    check(nullRow && nullRow.resolved === 0, 'value 为 NULL 的其他告警未被误改', nullRow);

    // 再次消除同一组合：没有未解决记录 → 不执行更新（已解决记录的 resolved_at 保持不变）
    const secondClearSec = clearSec + 300;
    await sendAlarm({
      alarmFlag: 0, meterId: METER, devId: DEV, serialNo: 1000, alarmLevel: 5,
      alarmTime: legacy.t1, clearTime: secondClearSec,
    });
    const afterSecond = await rowsOf(DEV, METER);
    check(afterSecond.every((r) => r.id !== legacy.id1 && r.id !== legacy.id2
      ? true : r.resolved_at === clearSec * 1000),
      '无未解决记录时再次消除不修改既有 resolved_at',
      afterSecond.map((r) => ({ id: r.id, resolved_at: r.resolved_at })));
  });

  // ==========================================================
  console.log('\n[B] Web 手动消除：兼容存量重复记录');
  // ==========================================================
  await withoutUniqueness(async () => {
    const meterWeb = '12061040003';
    const meterOther = '12061040004';
    const legacy = await insertLegacyDuplicate(DEV, meterWeb, {
      sn1: '1101', lv1: 1, sn2: '1102', lv2: 3, m1: 'Web存量A', m2: 'Web存量B',
    });
    await insertLegacyDuplicate(DEV, meterOther, {
      sn1: '1201', lv1: 2, sn2: '1202', lv2: 4, m1: '其他测点A', m2: '其他测点B',
    });

    // 手动消除其中**第二条**（非首条）：同组两条都应被消除
    const resolved = await AlarmService.resolveAlarm(legacy.id2, null);
    check(resolved === true, '手动消除接口返回成功');
    const rows = await rowsOf(DEV, meterWeb);
    const r1 = rows.find((r) => r.id === legacy.id1);
    const r2 = rows.find((r) => r.id === legacy.id2);
    check(rows.length === 2 && r1.resolved === 1 && r2.resolved === 1,
      '手动消除任意一条后，同三字段两条未解决记录全部解决',
      rows.map((r) => ({ id: r.id, resolved: r.resolved })));
    check(r1.resolved_at === r2.resolved_at && typeof r1.resolved_at === 'number' && r1.resolved_at > 1e12,
      '手动消除统一使用毫秒时间作为 resolved_at', { r1: r1.resolved_at, r2: r2.resolved_at });
    check(String(r1.serial_no) === '1101' && r1.alarm_level === 1 && r1.created_at === legacy.t1 &&
      String(r2.serial_no) === '1102' && r2.alarm_level === 3 && r2.created_at === legacy.t2,
      '手动消除保留原有 serialNo / alarmLevel / 产生时间',
      rows.map((r) => ({ sn: r.serial_no, lv: r.alarm_level, ct: r.created_at })));

    const others = await rowsOf(DEV, meterOther);
    check(others.length === 2 && others.every((r) => r.resolved === 0),
      '手动消除不影响其他测点的存量记录', others.map((r) => r.resolved));

    // 已全部解决后再手动消除任意一条 → 返回 false，不执行更新
    const resolvedAtBefore = r1.resolved_at;
    const again = await AlarmService.resolveAlarm(legacy.id1, null);
    const rowsAgain = await rowsOf(DEV, meterWeb);
    check(again === false, '无未解决记录时手动消除返回 false');
    check(rowsAgain.every((r) => r.resolved_at === resolvedAtBefore),
      '无未解决记录时不执行更新（resolved_at 不变）', rowsAgain.map((r) => r.resolved_at));
  });

  // ==========================================================
  console.log('\n[C] 无未解决记录：协议消除不执行更新');
  // ==========================================================
  {
    const meter = '12061040005';
    const alarmTime = Math.floor(Date.now() / 1000) - 100;
    await sendAlarm({ meterId: meter, serialNo: 2001, alarmLevel: 2, alarmTime });
    const clearSec = Math.floor(Date.now() / 1000);
    await sendAlarm({ alarmFlag: 0, meterId: meter, serialNo: 2001, alarmLevel: 2, alarmTime, clearTime: clearSec });
    const afterFirst = await rowsOf(DEV, meter);
    // 再次发送消除（无未解决记录）
    await sendAlarm({
      alarmFlag: 0, meterId: meter, serialNo: 2002, alarmLevel: 3, alarmTime,
      clearTime: clearSec + 400,
    });
    const afterSecond = await rowsOf(DEV, meter);
    check(afterFirst.length === 1 && afterFirst[0].resolved_at === clearSec * 1000 &&
      afterSecond.length === 1 && afterSecond[0].resolved_at === clearSec * 1000,
      '无未解决记录时消除不修改已解决记录的 resolved_at',
      afterSecond.map((r) => ({ resolved: r.resolved, resolved_at: r.resolved_at })));
  }

  // ==========================================================
  console.log('\n[D] 消除查询异常：协议层返回失败码(-1)，不得当作“没有告警”');
  // ==========================================================
  {
    const meter = '12061040006';
    // 捕获 ACK：消除报文在查询失败时应返回 FAILED(-1)，而不是 SUCCESS(0)
    const published = [];
    registerPublisher(async (topic, payload) => {
      published.push({ topic, body: JSON.parse(Buffer.from(payload).toString('utf8')) });
    });
    await database.run('ALTER TABLE alarms RENAME TO alarms_tmp_resolve_fail');
    await sendAlarm({
      alarmFlag: 0, meterId: meter, devId: DEV, serialNo: 5001, alarmLevel: 2,
      alarmTime: Math.floor(Date.now() / 1000), clearTime: Math.floor(Date.now() / 1000),
    });
    await database.run('ALTER TABLE alarms_tmp_resolve_fail RENAME TO alarms');
    // 协议层失败 ACK 使用小写 method（publishAck(methodLower, ...)）
    const ack = published.find((p) => p.topic.toLowerCase() === `sc/v1/alarmreport/${GW}`);
    check(!!ack && ack.body.code === -1,
      '消除查询失败时协议返回失败码 -1（不当作无记录返回成功）', ack && ack.body);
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
    console.log('PASS: 存量重复告警整组消除全部测试通过');
  }
}

main().catch((err) => {
  console.error('测试执行失败:', err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exitCode = 1;
});
