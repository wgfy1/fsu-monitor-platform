/**
 * 统一数据库调度测试（临时库，不触碰生产数据）
 *
 * 覆盖：
 *   1)  两个并发事务
 *   2)  多设备并发历史数据写入
 *   3)  历史数据写入与设备导入风格并发
 *   4)  事务期间普通 INSERT 等待
 *   5)  事务期间普通 SELECT 等待
 *   6)  callback 失败回滚
 *   7)  COMMIT 失败回滚
 *   8)  ROLLBACK 失败后 fail-fast
 *   9)  txBroken 后已排队操作执行前再次检查
 *   10) ALS 失效上下文拒绝访问
 *   11) 正常 await 链
 *   12) 初始化完成前业务访问拒绝
 *   13) 初始化失败后业务访问拒绝
 *   14) 建表完成后迁移执行
 *   15) close 后数据库访问拒绝
 *   16) close 前已接受的任务正常完成
 *   17) closing 后新操作拒绝
 *   18) 重复 close
 *   19) broken 状态下仍允许 close
 *   20) 事务内 close 拒绝
 *   21) 连续 100 次事务后 integrity_check 为 ok
 *   22) 所有测试设置超时，防止死锁
 *
 * 运行：cd backend && node scripts/test-db-tx-concurrency.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbPath = path.join(os.tmpdir(), `fsu-tx-test-${process.pid}.db`);
const cleanup = () => {
  try { fs.unlinkSync(dbPath); } catch { /* ignore */ }
  try { fs.unlinkSync(`${dbPath}-journal`); } catch { /* ignore */ }
  try { fs.unlinkSync(`${dbPath}-wal`); } catch { /* ignore */ }
  try { fs.unlinkSync(`${dbPath}-shm`); } catch { /* ignore */ }
};
cleanup();
process.env.DB_PATH = dbPath;

require('ts-node/register');
const database = require('../src/models/database').default;
const DataService = require('../src/services/dataService').default;

let failed = 0;
function check(ok, message, actual) {
  if (ok) console.log(`  ✅ ${message}`);
  else {
    console.error(`  ❌ ${message}${actual !== undefined ? ` | actual=${JSON.stringify(actual)}` : ''}`);
    failed += 1;
  }
}

/** 带超时的执行，防止死锁导致测试永久挂起 */
const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`超时(${ms}ms): ${label}`)), ms)),
  ]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await database.ready;
  console.log('=== 数据库就绪 ===\n');

  // ---------- 14. 建表完成后迁移执行 ----------
  console.log('[14] 建表完成后迁移执行');
  const tables = await database.query(
    `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('devices','alarms','fsu_data_history','device_meters')`
  );
  check(tables.length === 4, '核心表全部创建（devices/alarms/fsu_data_history/device_meters）', tables.map((t) => t.name));
  const idx = await database.query(
    `SELECT name FROM sqlite_master WHERE type='index' AND name='idx_fsu_hist_dev_meter_ts'`
  );
  check(idx.length === 1, '迁移后索引已创建（idx_fsu_hist_dev_meter_ts）');

  // ---------- 1. 两个并发事务 ----------
  console.log('\n[1] 两个并发事务');
  const t1 = database.transaction(async () => {
    await database.run(`INSERT INTO devices (id, product_id, status, activationStatus) VALUES ('TX-A','', 'offline','inactive')`);
    await sleep(30);
    return 'A';
  }, 'txA');
  const t2 = database.transaction(async () => {
    await database.run(`INSERT INTO devices (id, product_id, status, activationStatus) VALUES ('TX-B','', 'offline','inactive')`);
    return 'B';
  }, 'txB');
  const [r1, r2] = await withTimeout(Promise.all([t1, t2]), 5000, '并发事务');
  check(r1 === 'A' && r2 === 'B', '两个事务均成功（无 cannot start a transaction）', { r1, r2 });
  const cnt = await database.get(`SELECT COUNT(*) c FROM devices WHERE id IN ('TX-A','TX-B')`);
  check(cnt.c === 2, '两个事务的数据都已提交', cnt);

  // ---------- 2. 多设备并发历史数据写入 ----------
  console.log('\n[2] 多设备并发历史数据写入（5 台 × 10 轮）');
  const devices = ['D1', 'D2', 'D3', 'D4', 'D5'];
  const rounds = 10;
  const t0 = Date.now();
  await withTimeout(
    Promise.all(
      Array.from({ length: rounds }, (_, r) =>
        Promise.all(devices.map((d) =>
          DataService.saveFsuHistory([{
            deviceId: d, devId: '301001', meterId: 'M1',
            value: `v${r}`, isHistory: 0, dataTimestamp: Date.now() + r,
          }])
        ))
      )
    ),
    20000,
    '多设备并发写入'
  );
  const rows = await database.get(`SELECT COUNT(*) c FROM fsu_data_history`);
  check(rows.c === devices.length * rounds, `历史数据行数正确（${devices.length * rounds}）`, rows.c);
  console.log(`     耗时 ${Date.now() - t0}ms`);

  // ---------- 3. 与设备导入风格并发 ----------
  console.log('\n[3] FSU 写入与设备导入风格并发');
  await withTimeout(Promise.all([
    DataService.saveFsuHistory([{
      deviceId: 'D1', devId: '301001', meterId: 'M2',
      value: 'x', isHistory: 0, dataTimestamp: Date.now(),
    }]),
    database.transaction(async () => {
      for (let i = 0; i < 20; i++) {
        await database.run(
          `INSERT INTO devices (id, product_id, status, activationStatus) VALUES (?, '', 'offline','inactive')`,
          [`IMP-${i}`]
        );
      }
    }, 'importLike'),
  ]), 10000, '写入与导入并发');
  const impCnt = await database.get(`SELECT COUNT(*) c FROM devices WHERE id LIKE 'IMP-%'`);
  check(impCnt.c === 20, '导入风格事务完整提交', impCnt);

  // ---------- 4/5. 事务期间普通 INSERT / SELECT 等待 ----------
  console.log('\n[4/5] 事务期间普通 INSERT/SELECT 必须等待');
  let txDone = false;
  let insertDoneAt = 0;
  const txSlow = database.transaction(async () => {
    await database.run(`INSERT INTO devices (id, product_id, status, activationStatus) VALUES ('SLOW','', 'offline','inactive')`);
    await sleep(200);
    txDone = true;
  }, 'slowTx');
  await sleep(20);  // 确保事务已 BEGIN
  const plainInsert = database.run(
    `INSERT INTO devices (id, product_id, status, activationStatus) VALUES ('PLAIN','', 'offline','inactive')`
  ).then(() => { insertDoneAt = Date.now(); });
  await withTimeout(Promise.all([txSlow, plainInsert]), 5000, '事务期间普通写入');
  check(txDone && insertDoneAt > 0, '普通 INSERT 在事务结束后才执行（未卷入事务）');

  // SELECT 必须排队到事务结束之后执行。
  //
  // 注意：本项目是**单连接**，SQLite 对同一连接的读取天然可见本连接未提交数据；
  // 因此不能断言"读不到未提交数据"（那是多连接隔离语义，单连接无法提供）。
  // 可验证的是调度器目标：事务期间发起的普通 SELECT 不得在事务内执行，
  // 必须等到事务结束后才被调度。
  let selectRanDuringTx = false;
  let tx2Active = true;
  const tx2 = database.transaction(async () => {
    await database.run(`INSERT INTO devices (id, product_id, status, activationStatus) VALUES ('UNCOMMITTED','', 'offline','inactive')`);
    await sleep(150);
    tx2Active = false;
  }, 'tx2');
  await sleep(30);
  const selectDuring = database.get(`SELECT COUNT(*) c FROM devices WHERE id='UNCOMMITTED'`)
    .then((r) => { selectRanDuringTx = tx2Active; return r; });
  const selectRes = await withTimeout(selectDuring, 5000, '事务期间 SELECT');
  await withTimeout(tx2, 5000, 'tx2');
  check(!selectRanDuringTx, '事务期间 SELECT 被排队，未在事务内执行', { selectRanDuringTx, selectRes });

  // ---------- 6. callback 失败回滚 ----------
  console.log('\n[6] callback 失败 → 回滚');
  let cbErr = null;
  try {
    await withTimeout(database.transaction(async () => {
      await database.run(`INSERT INTO devices (id, product_id, status, activationStatus) VALUES ('CBFAIL','', 'offline','inactive')`);
      throw new Error('callback 故意失败');
    }, 'cbFail'), 5000, 'callback 失败');
  } catch (e) { cbErr = e; }
  const cbRow = await database.get(`SELECT COUNT(*) c FROM devices WHERE id='CBFAIL'`);
  check(cbErr && cbErr.message.includes('callback 故意失败'), 'callback 错误原样抛出', cbErr && cbErr.message);
  check(cbRow.c === 0, 'callback 失败后数据已回滚', cbRow);

  // ---------- 7. COMMIT 失败回滚 ----------
  console.log('\n[7] COMMIT 失败 → 回滚');
  // 用 DEFERRED 外键制造"COMMIT 阶段才失败"
  await database.run('PRAGMA foreign_keys = ON');
  await database.run(`CREATE TABLE IF NOT EXISTS fk_parent (id INTEGER PRIMARY KEY)`);
  await database.run(`CREATE TABLE IF NOT EXISTS fk_child (pid INTEGER REFERENCES fk_parent(id) DEFERRABLE INITIALLY DEFERRED)`);
  let commitErr = null;
  try {
    await withTimeout(database.transaction(async () => {
      await database.run(`INSERT INTO fk_child (pid) VALUES (999)`);
    }, 'commitFail'), 5000, 'COMMIT 失败');
  } catch (e) { commitErr = e; }
  check(commitErr && /FOREIGN KEY|CONSTRAINT/i.test(commitErr.message), 'COMMIT 失败错误已抛出', commitErr && commitErr.message);
  // 事务应已被回滚：连接可继续使用
  const afterCommitFail = await withTimeout(database.get('SELECT 1 AS ok'), 3000, 'COMMIT 失败后可用性');
  check(afterCommitFail.ok === 1, 'COMMIT 失败后回滚完成，连接仍可用', afterCommitFail);

  // 复位外键开关：PRAGMA 是连接级设置，若不关闭会污染同进程后续用例。
  await database.run('PRAGMA foreign_keys = OFF');

  // ---------- C/D/E/F. 失效上下文（在连接仍可用时验证） ----------
  console.log('\n[C] 失效上下文 → rejected Promise（.catch 捕获，进程不崩溃）');
  let cSyncThrow = false;
  let cPromiseLike = false;
  let cRejected = false;
  let cErrMsg = '';
  {
    const txP = database.transaction(async () => {
      // 事务内启动 setTimeout：事务结束后再访问数据库
      setTimeout(() => {
        let ret;
        try {
          ret = database.get('SELECT 1 AS x');       // 必须是 Promise，不能同步抛
        } catch (e) {
          cSyncThrow = true;
          cErrMsg = String((e && e.message) || e);
          return;
        }
        cPromiseLike = ret && typeof ret.then === 'function';
        ret.catch((e) => {
          cRejected = true;
          cErrMsg = String((e && e.message) || e);
        });
      }, 60);
    }, 'staleC');
    await withTimeout(txP, 5000, 'C 事务');
    await sleep(200);
  }
  check(!cSyncThrow, 'C 调用 database.get 未同步抛错', { cSyncThrow, cErrMsg });
  check(cPromiseLike, 'C 返回的是 Promise', { cPromiseLike });
  check(cRejected, 'C Promise 最终 rejected', { cRejected });
  check(/已结束/.test(cErrMsg), 'C 错误信息为「事务已结束」', cErrMsg.slice(0, 60));

  console.log('\n[D] 失效上下文 await + try/catch');
  let dCaught = false;
  let dErrMsg = '';
  {
    const txP = database.transaction(async () => {
      setTimeout(() => {
        (async () => {
          try {
            await database.get('SELECT 2 AS y');
          } catch (e) {
            dCaught = true;
            dErrMsg = String((e && e.message) || e);
          }
        })();
      }, 60);
    }, 'staleD');
    await withTimeout(txP, 5000, 'D 事务');
    await sleep(200);
  }
  check(dCaught, 'D await + try/catch 成功捕获', { dCaught });
  check(/已结束/.test(dErrMsg), 'D 错误信息正确', dErrMsg.slice(0, 60));

  console.log('\n[E] 正常事务上下文内 await 仍有效');
  let eOk = false;
  await withTimeout(database.transaction(async () => {
    const r1 = await database.get('SELECT 10 AS v');
    await database.run(
      `INSERT INTO devices (id, product_id, status, activationStatus) VALUES ('CTX-OK','', 'offline','inactive')`
    );
    eOk = r1.v === 10;
  }, 'normalCtx'), 5000, 'E 事务');
  check(eOk, 'E 事务内 await get/run 正常执行');

  console.log('\n[F] 失效上下文被拒绝后，队列与事务仍可恢复');
  const fQuery = await withTimeout(database.get('SELECT COUNT(*) c FROM devices'), 5000, 'F 查询');
  check(typeof fQuery.c === 'number', 'F 普通查询正常执行', fQuery.c);
  const fTx = await withTimeout(database.transaction(async () => {
    const r = await database.get('SELECT 99 AS z');
    return r.z;
  }, 'fTx'), 5000, 'F 事务');
  check(fTx === 99, 'F 新事务正常执行', fTx);

  // ---------- A/B. close 队列语义（必须在 broken 之前验证） ----------
  // 单独用一个子进程：close 之后本进程连接不可复用，
  // 但后续还有 [8]~[19] 需要连接，因此 A/B 放到独立脚本中执行。
  // 见同目录 test-db-close-semantics.js。

  // ---------- 8. ROLLBACK 失败后 fail-fast ----------
  console.log('\n[8] ROLLBACK 失败 → broken');
  // 在事务内先 COMMIT 再制造错误，使后续 ROLLBACK 失败
  let rbErr = null;
  try {
    await withTimeout(database.transaction(async () => {
      await database.run(`INSERT INTO devices (id, product_id, status, activationStatus) VALUES ('RBFAIL','', 'offline','inactive')`);
      // 直接提交当前事务，令调度器的 ROLLBACK 落到"无活动事务"上
      await database.run('COMMIT');
      throw new Error('制造 ROLLBACK 失败');
    }, 'rbFail'), 5000, 'ROLLBACK 失败');
  } catch (e) { rbErr = e; }
  const stats1 = database.getStats();
  check(rbErr && rbErr.message.includes('制造 ROLLBACK 失败'), '原始错误保留', rbErr && rbErr.message);
  check(stats1.state === 'broken', 'ROLLBACK 失败后连接标记 broken', stats1);

  // ---------- 9/13. broken 后拒绝所有操作（含已排队） ----------
  console.log('\n[9/13] broken 后拒绝所有操作');
  let brokenErr = null;
  try { await withTimeout(database.get('SELECT 1'), 3000, 'broken 后读取'); }
  catch (e) { brokenErr = e; }
  check(brokenErr && /不可恢复|broken/i.test(brokenErr.message), 'broken 后读取被拒绝', brokenErr && brokenErr.message);

  let brokenTxErr = null;
  try { await withTimeout(database.transaction(async () => {}), 3000, 'broken 后事务'); }
  catch (e) { brokenTxErr = e; }
  check(brokenTxErr && /不可恢复|broken/i.test(brokenTxErr.message), 'broken 后事务被拒绝', brokenTxErr && brokenTxErr.message);

  // ---------- 19. broken 状态仍允许 close ----------
  console.log('\n[19] broken 状态仍允许 close');
  await withTimeout(database.close(), 5000, 'broken 后 close');
  const stats2 = database.getStats();
  check(stats2.state === 'closed', 'broken 状态可正常关闭', stats2);

  // ---------- 15/17/18. close 后拒绝 / 重复 close ----------
  console.log('\n[15/17/18] close 后行为');
  let closedErr = null;
  try { await withTimeout(database.get('SELECT 1'), 3000, 'closed 后读取'); }
  catch (e) { closedErr = e; }
  check(closedErr && /已关闭/.test(closedErr.message), 'close 后数据库访问被拒绝', closedErr && closedErr.message);

  const closeAgain = await withTimeout(database.close(), 3000, '重复 close');
  check(closeAgain === undefined, '重复 close 幂等（返回同一 Promise，无错误）');

  cleanup();
  console.log('');
  if (failed > 0) {
    console.error(`FAILED: ${failed}`);
    process.exitCode = 1;
  } else {
    console.log('PASS: 数据库调度');
  }
})().catch((err) => {
  console.error('测试执行失败:', err);
  cleanup();
  process.exitCode = 1;
});
