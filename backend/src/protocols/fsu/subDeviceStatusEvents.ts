/**
 * 子设备状态变化事件（进程内通知）
 *
 * 设计约束：
 *   - **不保存任何状态**：子设备在线状态的唯一存放处仍是 session.ts 的网关会话；
 *     本模块只保存"谁在监听"，避免出现第二套心跳状态存储。
 *   - **不发业务数据**：事件只表示"某网关的子设备状态发生了变化"，
 *     订阅方（SSE 路由）收到后再从现有会话 + 厂家字典组装完整快照。
 *   - 是否变化由 touchHeartbeat() / clearHeartbeatStatus() 在覆盖前比较新旧快照得出，
 *     因此不会每次心跳都无条件广播。
 */

export type SubDeviceStatusListener = () => void;

/** gwId → 监听器集合 */
const listeners = new Map<string, Set<SubDeviceStatusListener>>();

/**
 * 订阅某网关的子设备状态变化
 * @returns 退订函数（幂等，可安全重复调用）
 */
export function subscribeSubDeviceStatus(
  gwId: string,
  listener: SubDeviceStatusListener,
): () => void {
  if (!gwId) return () => {};

  let set = listeners.get(gwId);
  if (!set) {
    set = new Set();
    listeners.set(gwId, set);
  }
  set.add(listener);

  return () => {
    const current = listeners.get(gwId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(gwId);
  };
}

/** 通知某网关的订阅者：子设备状态已变化（无订阅者时无副作用） */
export function publishSubDeviceStatusChange(gwId: string): void {
  if (!gwId) return;
  const set = listeners.get(gwId);
  if (!set || set.size === 0) return;

  // 复制一份再遍历：监听器可能在回调中退订
  for (const listener of Array.from(set)) {
    try {
      listener();
    } catch (err) {
      // 单个订阅方异常不得影响心跳处理主流程
      console.error(`[FSU] 子设备状态事件监听失败: gwId=${gwId}`, err);
    }
  }
}

/** 当前订阅者数量（仅测试用） */
export function subDeviceStatusListenerCount(gwId: string): number {
  return listeners.get(gwId)?.size ?? 0;
}
