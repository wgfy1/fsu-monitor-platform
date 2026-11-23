/**
 * 数据库 close 队列语义测试（临时库，独立进程）
 *
 * 为什么独立成文件：close 之后单例连接不可复用，而 test-db-tx-concurrency.js
 * 还要在同一个进程里跑 broken / closed 等后续用例。
 *
 * 覆盖：
 *   A. close 前已接受的任务必须执行完毕（慢事务 + 普通查询）
 *   B. closing 期间的新任务必须被拒绝，且不进入实际 SQL 执行
 *   C. close 最终成功、状态 closed、close 后新操作拒绝
 *
 * 运行：cd backend && node scripts/test-db-close-semantics.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbPath = path.join(os.tmpdir(), `fsu-close-test-${process.pid}.db`);
const cleanup = () => {
  for (const f of [dbPath, `${dbPath}-journal`, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
};
cleanup();
process.env.DB_PATH = dbPath;

require('ts-node/register');
const database = require('../src/models/database').default;

let failed = 0;
function check(ok, message, actual) {
  if (ok) console.log(`  ✅ ${message}`);
  else {
    console.error(`  ❌ ${message}${actual !== undefined ? ` | actual=${JSON.stringify(actual)}` : ''}`);
    failed += 1;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 带超时，防止死锁导致测试永久挂起 */
const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`超时(${ms}ms): ${label}`)), ms)),
  ]);

(async () => {
  await database.ready;
  console.log('=== 数据库就绪 ===\n');

  // ==========================================================
  // A. close 前已接受的任务必须执行完毕
  // ==========================================================
  console.log('[A] close 前已接受的任务必须执行完毕');

  let slowFinished = false;
  const slowTx = database.transaction(async () => {
    await database.run(
      `INSERT INTO devices (id, product_id, status, activationStatus)
       VALUES ('A-SLOW', '', 'offline', 'inactive')`
    );
    await sleep(250);   // 占住队列，给 close 留出插入窗口
    slowFinished = true;
  }, 'aSlowTx');

  await sleep(40);      // 确保慢事务已 BEGIN、拿到队列执行权

  // close 之前提交的普通查询：此刻 state 仍为 open，属"已接受"
  let preAccepted = 'pending';
  const preTask = database.get(`SELECT COUNT(*) c FROM devices WHERE id='A-SLOW'`)
    .then(
      (r) => { preAccepted = `ok(${r.c})`; },
      (e) => { preAccepted = `REJECTED: ${String(e && e.message).slice(0, 50)}`; }
    );

  await sleep(10);

  // 现在调用 close（state → closing）
  const closeP = database.close();
  check(database.getStats().state === 'closing', 'A close 调用后立即进入 closing', database.getStats().state);

  // ==========================================================
  // B. closing 期间的新任务必须被拒绝
  // ==========================================================
  console.log('\n[B] closing 期间新任务拒绝');
  await sleep(20);      // 此时慢事务仍在跑，close 仍排在队列中

  let bErr = '';
  try {
    await database.get('SELECT 1 AS b');
  } catch (e) {
    bErr = String((e && e.message) || e);
  }
  check(/关闭/.test(bErr), 'B closing 期间新操作被拒绝', bErr.slice(0, 60));

  let bTxErr = '';
  try {
    await database.transaction(async () => { /* 不应执行 */ }, 'bTx');
  } catch (e) {
    bTxErr = String((e && e.message) || e);
  }
  check(/关闭/.test(bTxErr), 'B closing 期间新事务被拒绝', bTxErr.slice(0, 60));

  // 确认 B 的新查询确实**没有执行 SQL**（用计数验证：表不存在也应被拒绝在 SQL 之前）
  let bSqlErr = '';
  try {
    await database.get('SELECT * FROM table_that_does_not_exist');
  } catch (e) {
    bSqlErr = String((e && e.message) || e);
  }
  check(
    /关闭/.test(bSqlErr) && !/no such table/i.test(bSqlErr),
    'B 新查询在进入 SQL 之前即被拒绝（不是 SQL 报错）',
    bSqlErr.slice(0, 60)
  );

  // ==========================================================
  // 等待全部完成
  // ==========================================================
  const [slowR, preR, closeR] = await withTimeout(
    Promise.allSettled([slowTx, preTask, closeP]),
    10000,
    'close 等待所有已接受任务'
  );

  check(slowR.status === 'fulfilled' && slowFinished, 'A 慢事务成功完成', slowR.status);
  check(
    preAccepted.startsWith('ok'),
    'A close 前已接受的普通任务成功（未被 closing 拒绝）',
    preAccepted
  );
  check(closeR.status === 'fulfilled', 'A close 最终成功', closeR.status);

  // ==========================================================
  // C. close 后状态与拒绝
  // ==========================================================
  console.log('\n[C] close 后状态');
  const stats = database.getStats();
  check(stats.state === 'closed', 'C 状态为 closed', stats.state);

  let cErr = '';
  try {
    await database.get('SELECT 1');
  } catch (e) {
    cErr = String((e && e.message) || e);
  }
  check(/已关闭/.test(cErr), 'C close 后新操作被拒绝', cErr.slice(0, 60));

  const closeAgain = await withTimeout(database.close(), 3000, '重复 close');
  check(closeAgain === undefined, 'C 重复 close 幂等（返回同一 Promise，无错误）');

  // 慢事务的耗时统计（成功事务也应计入）
  check(stats.maxTxMs >= 200, 'A 慢事务耗时已计入 maxTxMs', stats.maxTxMs);

  cleanup();
  console.log('');
  if (failed > 0) {
    console.error(`FAILED: ${failed}`);
    process.exitCode = 1;
  } else {
    console.log('PASS: close 队列语义');
  }
})().catch((err) => {
  console.error('测试执行失败:', err);
  cleanup();
  process.exitCode = 1;
});
