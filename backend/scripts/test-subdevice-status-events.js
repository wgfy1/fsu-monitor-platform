/**
 * 子设备状态变化事件测试（不启服务、不连 MQTT、不碰生产库）
 *
 * 验证 SSE 推送的触发条件完全复用现有 heartbeat → touchHeartbeat() 链路：
 *   - 首次获得有效快照 → 通知一次
 *   - online/offline 集合不变（仅刷新心跳时间）→ 不通知
 *   - 集合或顺序变化 → 仅在内容真正变化时通知
 *   - clearHeartbeatStatus（网关断开/接管）→ 通知一次；重复作废不通知
 *   - 其它网关的心跳不影响当前网关订阅
 *   - 退订后不再通知
 *   - 状态判定规则保持不变
 *
 * 运行：cd backend && node scripts/test-subdevice-status-events.js
 */
require('ts-node/register');
const session = require('../src/protocols/fsu/session');
const events = require('../src/protocols/fsu/subDeviceStatusEvents');

let failed = 0;
function check(ok, message) {
  if (ok) console.log(`  ✅ ${message}`);
  else {
    console.error(`  ❌ ${message}`);
    failed += 1;
  }
}

const GW = 'aabbccddeeff';
const OTHER = '112233445566';

session.clearSessions();
session.upsertLoginSession({ gwId: GW, clientId: GW, version: 'v1', now: 1 });
session.upsertLoginSession({ gwId: OTHER, clientId: OTHER, version: 'v1', now: 1 });

let count = 0;
const unsubscribe = events.subscribeSubDeviceStatus(GW, () => { count += 1; });

console.log('1) heartbeat → touchHeartbeat()');
session.touchHeartbeat({
  gwId: GW, online: ['1061001'], offline: ['1064001'], now: 1000,
});
check(count === 1, '首次获得有效快照通知一次');
check(events.subDeviceStatusListenerCount(GW) === 1, '订阅者已登记');

console.log('2) 状态未变化');
session.touchHeartbeat({
  gwId: GW, online: ['1061001'], offline: ['1064001'], now: 2000,
});
check(count === 1, 'online/offline 集合不变时仅刷新心跳时间，不通知');

console.log('3) 状态真正变化');
session.touchHeartbeat({
  gwId: GW, online: ['1061001', '1064001'], offline: [], now: 3000,
});
check(count === 2, '子设备从离线变为在线，通知一次');

console.log('4) 仅顺序变化');
session.touchHeartbeat({
  gwId: GW, online: ['1064001', '1061001'], offline: [], now: 4000,
});
check(count === 2, '集合内容相同、仅顺序不同，不通知');

console.log('5) 其它网关');
session.touchHeartbeat({
  gwId: OTHER, online: ['9990001'], offline: [], now: 5000,
});
check(count === 2, '其它网关的心跳不通知当前订阅');

console.log('6) 网关断开 / 新连接接管');
session.clearHeartbeatStatus(GW);
check(count === 3, '作废有效快照后通知一次');
session.clearHeartbeatStatus(GW);
check(count === 3, '重复作废（已无有效状态）不通知');

console.log('7) 状态判定规则保持不变');
let result = session.getSubDeviceCommStatuses(GW, [
  { devId: '1061001', devName: '电池' },
  { devId: '1064001', devName: '交流屏' },
]);
check(
  result.subDevices.every((d) => d.status === 'offline') && result.lastHeartbeatAt === null,
  '无有效快照时全部按既有规则显示离线'
);

session.touchHeartbeat({
  gwId: GW, online: ['1061001'], offline: ['1064001'], now: 6000,
});
check(count === 4, '新连接周期首条有效心跳通知一次');

result = session.getSubDeviceCommStatuses(GW, [
  { devId: '1061001', devName: '电池' },
  { devId: '1064001', devName: '交流屏' },
  { devId: '1065001', devName: '未列出' },
]);
check(result.subDevices[0].status === 'online', '只出现在 online → 在线');
check(result.subDevices[1].status === 'offline', '只出现在 offline → 离线');
check(result.subDevices[2].status === 'unknown', '两个列表都没有 → 未知');

console.log('8) 退订');
unsubscribe();
check(events.subDeviceStatusListenerCount(GW) === 0, '退订后监听器被清理');
session.touchHeartbeat({
  gwId: GW, online: [], offline: ['1061001', '1064001'], now: 7000,
});
check(count === 4, '退订后状态变化不再通知');

session.clearSessions();
console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
