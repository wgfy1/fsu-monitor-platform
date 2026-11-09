/**
 * 子设备通信状态 SSE 连接生命周期测试
 *
 * 不启动服务、不连 MQTT、不碰数据库：用假 req/res 与注入的
 * loadPayload/subscribe/revalidate 验证连接资源管理。
 *
 * 覆盖：
 *   1) 设备查询 await 期间客户端断开 → 不订阅、不建定时器、不写响应、无监听器泄漏；
 *   2) 正常连接、首帧、状态变化推送、25 秒保活注释（测试用短间隔）；
 *   3) 快速连续状态变化 → 最终状态不被遗漏；
 *   4) 5 分钟鉴权/权限复核失败 → 关闭连接并清理资源；
 *   5) 复核成功 → 连接保持；
 *   6) 保活时发现响应已销毁 → 主动清理；
 *   7) cleanup 幂等（重复 close / cleanup 只退订一次）。
 *
 * 运行：cd backend && node scripts/test-sse-connection-lifecycle.js
 */
require('ts-node/register');
const { EventEmitter } = require('events');
const {
  beginSubDeviceCommStatusStream,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_AUTH_CHECK_INTERVAL_MS,
} = require('../src/routes/subDeviceCommStatusStream');

let failed = 0;
function check(ok, message) {
  if (ok) console.log(`  ✅ ${message}`);
  else {
    console.error(`  ❌ ${message}`);
    failed += 1;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- 跟踪 SSE 生命周期创建的 interval，用于断言定时器已清理 ----
const activeTimers = new Set();
const realSetInterval = global.setInterval;
const realClearInterval = global.clearInterval;
global.setInterval = function trackedSetInterval(fn, ms, ...args) {
  const id = realSetInterval(fn, ms, ...args);
  activeTimers.add(id);
  return id;
};
global.clearInterval = function trackedClearInterval(id) {
  activeTimers.delete(id);
  return realClearInterval(id);
};

function makeReq() {
  const req = new EventEmitter();
  req.destroyed = false;
  return req;
}

function makeRes() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.ended = false;
  res.headers = {};
  res.chunks = [];
  res.status = (code) => { res.statusCode = code; return res; };
  res.setHeader = (key, value) => { res.headers[key.toLowerCase()] = value; return res; };
  res.flushHeaders = () => { res.headersFlushed = true; };
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true; };
  res.end = () => { res.ended = true; res.writableEnded = true; };
  res.socket = { setNoDelay: () => {} };
  return res;
}

function makeSubscribe() {
  const listeners = new Set();
  let unsubscribeCalls = 0;
  const subscribe = (_gwId, listener) => {
    listeners.add(listener);
    return () => {
      unsubscribeCalls += 1;
      listeners.delete(listener);
    };
  };
  subscribe.listeners = listeners;
  subscribe.listenerCount = () => listeners.size;
  subscribe.unsubscribeCalls = () => unsubscribeCalls;
  return subscribe;
}

const payload = (status) => ({
  deviceId: 'GW-1',
  lastHeartbeatAt: 1,
  subDevices: [{ devId: '1', devName: null, status, lastHeartbeatAt: 1 }],
});

const sseEvents = (res) => res.chunks.filter((c) => c.includes('event: comm-status'));

async function main() {
  console.log('0) 默认间隔');
  check(DEFAULT_PING_INTERVAL_MS === 25000, '保活默认 25 秒');
  check(DEFAULT_AUTH_CHECK_INTERVAL_MS === 5 * 60 * 1000, '鉴权复核默认 5 分钟');

  console.log('\n1) 设备查询 await 期间客户端断开');
  {
    const req = makeReq();
    const res = makeRes();
    const subscribe = makeSubscribe();
    let loadCalls = 0;

    const stream = beginSubDeviceCommStatusStream(req, res, {
      loadPayload: async () => { loadCalls += 1; return payload('online'); },
      subscribe,
      revalidate: async () => true,
    });

    // 模拟路由正在 await DeviceService.getDeviceById()
    await sleep(30);
    req.destroyed = true;
    res.destroyed = true;
    res.emit('close');

    check(stream.closed === true, 'await 期间断开后生命周期立即标记 closed');
    check(activeTimers.size === 0, '未创建保活/鉴权定时器');

    // 路由 await 返回后本应调用 start；连接已关闭时必须为空操作
    stream.start('GW-1');
    await sleep(10);

    check(subscribe.listenerCount() === 0, '未订阅事件（无监听器泄漏）');
    check(loadCalls === 0, '未读取/写入快照（无响应对象泄漏）');
    check(res.chunks.length === 0, '未写入任何响应数据');
    check(activeTimers.size === 0, '仍无定时器');

    stream.cleanup();
    check(res.ended === true || res.destroyed === true, 'close 时响应已结束或已销毁');
  }

  console.log('\n1b) 真实 HTTP：设备查询 await 期间客户端断开');
  {
    const express = require('express');
    const app = express();
    const subscribe = makeSubscribe();
    let controller = null;

    app.get('/stream', async (req, res) => {
      // 与真实路由一致：先建立生命周期（注册 close 监听），再 await 设备查询
      const stream = beginSubDeviceCommStatusStream(req, res, {
        loadPayload: async () => payload('online'),
        subscribe,
        pingIntervalMs: 1000,
        authIntervalMs: 1000,
      });
      controller = stream;

      await sleep(200); // 模拟 DeviceService.getDeviceById
      if (stream.closed || req.destroyed || res.destroyed) return;
      stream.start('GW-1');
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const { port } = server.address();
    const ac = new AbortController();
    fetch(`http://127.0.0.1:${port}/stream`, { signal: ac.signal }).catch(() => {});

    await sleep(50); // 请求已进入路由，正在 await 设备查询
    ac.abort();
    await sleep(300); // 等路由 await 返回并执行完清理判断

    check(controller !== null && controller.closed === true, '真实断连后生命周期 closed');
    check(subscribe.listenerCount() === 0, '真实断连后未订阅事件');
    check(activeTimers.size === 0, '真实断连后无残留定时器');

    await new Promise((resolve) => server.close(resolve));
  }

  console.log('\n2) 正常连接、首帧、状态变化与保活注释');
  {
    const req = makeReq();
    const res = makeRes();
    const subscribe = makeSubscribe();

    const stream = beginSubDeviceCommStatusStream(req, res, {
      loadPayload: async () => payload('online'),
      subscribe,
      revalidate: async () => true,
      pingIntervalMs: 20,
      authIntervalMs: 1000,
    });

    stream.start('GW-1');
    await sleep(10);

    check(res.headers['content-type'] === 'text/event-stream; charset=utf-8', 'SSE 响应头正确');
    check(res.headers['x-accel-buffering'] === 'no', '禁用代理缓冲头已设置');
    check(res.chunks.length === 1 && res.chunks[0].includes('"status":"online"'), '连接后立即推送首帧');

    const listener = Array.from(subscribe.listeners)[0];
    check(typeof listener === 'function', '已订阅状态变化');
    listener();
    await sleep(10);
    check(sseEvents(res).length === 2, '状态变化后推送新快照');

    await sleep(30);
    check(res.chunks.some((c) => c.includes(': ping')), '保活注释 ping 已发送');
    check(stream.closed === false, '连接保持打开');

    stream.cleanup();
    check(subscribe.listenerCount() === 0, 'cleanup 后退订');
    check(activeTimers.size === 0, 'cleanup 后定时器全部清理');
    check(res.ended === true, 'cleanup 后响应已结束');
  }

  console.log('\n3) 快速连续状态变化不遗漏最终状态');
  {
    const req = makeReq();
    const res = makeRes();
    const subscribe = makeSubscribe();

    let resolveFirst;
    let loadCalls = 0;
    const firstLoad = new Promise((resolve) => { resolveFirst = resolve; });

    const stream = beginSubDeviceCommStatusStream(req, res, {
      loadPayload: async () => {
        loadCalls += 1;
        if (loadCalls === 1) return firstLoad;
        return payload('offline');
      },
      subscribe,
    });

    stream.start('GW-1');
    await sleep(10); // 首帧组装仍在进行

    const listener = Array.from(subscribe.listeners)[0];
    listener();
    listener();

    resolveFirst(payload('online'));
    await sleep(30);

    const events = sseEvents(res);
    check(events.length >= 2, '变化期间至少补发一次快照');
    check(
      events[events.length - 1].includes('"status":"offline"'),
      '最终状态（offline）未被遗漏'
    );

    stream.cleanup();
    check(subscribe.listenerCount() === 0, 'cleanup 后退订');
    check(activeTimers.size === 0, 'cleanup 后定时器全部清理');
  }

  console.log('\n4) 鉴权/设备权限复核失败 → 关闭连接');
  {
    const req = makeReq();
    const res = makeRes();
    const subscribe = makeSubscribe();
    let checks = 0;

    const stream = beginSubDeviceCommStatusStream(req, res, {
      loadPayload: async () => payload('online'),
      subscribe,
      revalidate: async () => { checks += 1; return false; },
      pingIntervalMs: 1000,
      authIntervalMs: 20,
    });

    stream.start('GW-1');
    await sleep(70);

    check(checks >= 1, '已执行周期复核');
    check(stream.closed === true, '复核失败后连接关闭');
    check(subscribe.listenerCount() === 0, '复核失败后退订');
    check(res.ended === true, '复核失败后响应已结束');
    check(activeTimers.size === 0, '复核失败后定时器全部清理');

    const chunksBefore = res.chunks.length;
    await sleep(40);
    check(res.chunks.length === chunksBefore, '关闭后不再继续推送');
  }

  console.log('\n5) 鉴权/设备权限复核成功 → 连接保持');
  {
    const req = makeReq();
    const res = makeRes();
    const subscribe = makeSubscribe();
    let checks = 0;

    const stream = beginSubDeviceCommStatusStream(req, res, {
      loadPayload: async () => payload('online'),
      subscribe,
      revalidate: async () => { checks += 1; return true; },
      pingIntervalMs: 1000,
      authIntervalMs: 20,
    });

    stream.start('GW-1');
    await sleep(70);

    check(checks >= 2, '按周期重复复核');
    check(stream.closed === false, '复核成功后连接保持');
    check(subscribe.listenerCount() === 1, '订阅仍存在');

    stream.cleanup();
    check(activeTimers.size === 0, 'cleanup 后定时器全部清理');
  }

  console.log('\n6) 保活时发现响应已销毁 → 主动清理');
  {
    const req = makeReq();
    const res = makeRes();
    const subscribe = makeSubscribe();

    const stream = beginSubDeviceCommStatusStream(req, res, {
      loadPayload: async () => payload('online'),
      subscribe,
      pingIntervalMs: 10,
    });

    stream.start('GW-1');
    await sleep(10);
    res.destroyed = true;
    await sleep(40);

    check(stream.closed === true, '检测到响应销毁后关闭生命周期');
    check(subscribe.listenerCount() === 0, '检测到响应销毁后退订');
    check(activeTimers.size === 0, '检测到响应销毁后定时器全部清理');
  }

  console.log('\n7) cleanup 幂等');
  {
    const req = makeReq();
    const res = makeRes();
    const subscribe = makeSubscribe();

    const stream = beginSubDeviceCommStatusStream(req, res, {
      loadPayload: async () => payload('online'),
      subscribe,
      pingIntervalMs: 1000,
      authIntervalMs: 1000,
    });

    stream.start('GW-1');
    await sleep(10);

    stream.cleanup();
    stream.cleanup();
    req.emit('close');
    res.emit('close');
    await sleep(10);

    check(subscribe.unsubscribeCalls() === 1, '重复 cleanup/close 只退订一次');
    check(activeTimers.size === 0, '重复 cleanup 后无残留定时器');
  }

  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('测试执行失败:', error);
  process.exit(1);
});
