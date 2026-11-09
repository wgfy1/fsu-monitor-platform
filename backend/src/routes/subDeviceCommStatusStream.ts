import type { Request, Response } from 'express';

/**
 * 子设备通信状态 SSE 连接生命周期
 *
 * 独立成模块的原因：
 *   1. **断开监听必须早于任何 await**。若等设备查询完成后才注册 close 监听，
 *      客户端在查询期间断开时 close 事件已经错过，订阅与定时器会永久泄漏。
 *   2. 生命周期与具体业务组装解耦，便于用假 req/res 做回归测试，
 *      不依赖数据库、鉴权或真实网络。
 *
 * 本模块只管理连接资源，不保存/推断任何设备状态：快照由调用方通过
 * loadPayload 从现有会话与字典读取。
 */

export interface CommStatusStreamOptions {
  /** 读取某网关当前完整状态（复用现有 buildSubDeviceCommStatusPayload） */
  loadPayload: (deviceId: string) => Promise<unknown>;
  /** 订阅状态变化（复用现有 subscribeSubDeviceStatus） */
  subscribe: (gwId: string, listener: () => void) => () => void;
  /**
   * 长连接鉴权/设备权限复核（每 authIntervalMs 调用一次）
   * 返回 false 或抛异常 → 关闭连接，禁止继续推送。
   */
  revalidate?: () => Promise<boolean>;
  /** 保活注释间隔，默认 25 秒 */
  pingIntervalMs?: number;
  /** 鉴权复核间隔，默认 5 分钟 */
  authIntervalMs?: number;
}

export interface CommStatusStreamController {
  /** 连接是否已关闭（断开/复核失败/主动清理） */
  readonly closed: boolean;
  /** 设备查询完成后调用；已关闭或已启动时为空操作 */
  start: (deviceId: string) => void;
  /** 幂等清理（断开监听、退订、清定时器、结束响应） */
  cleanup: () => void;
}

export const DEFAULT_PING_INTERVAL_MS = 25000;
export const DEFAULT_AUTH_CHECK_INTERVAL_MS = 5 * 60 * 1000;

/**
 * 建立 SSE 连接生命周期控制器
 *
 * ⚠️ 必须在路由的任何 await 之前调用：内部会立即注册 req/res 的 close 监听。
 * 调用方在 await 返回后应检查 controller.closed / req.destroyed / res.destroyed，
 * 连接已关闭则直接返回，禁止再调用 start()。
 */
export function beginSubDeviceCommStatusStream(
  req: Request,
  res: Response,
  options: CommStatusStreamOptions,
): CommStatusStreamController {
  let closed = false;
  let started = false;
  let deviceId = '';
  /** 正在组装快照，避免并发重复读取字典/会话 */
  let building = false;
  /** 组装期间又发生状态变化：完成后再补一次最新快照 */
  let pending = false;

  let unsubscribe: (() => void) | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let authTimer: ReturnType<typeof setInterval> | null = null;
  let authChecking = false;

  const cleanup = (): void => {
    // 幂等：req/res close 可能先后触发，复核失败也会主动调用
    if (closed) return;
    closed = true;

    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (authTimer) {
      clearInterval(authTimer);
      authTimer = null;
    }
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }

    // 服务端主动关闭（复核失败等）时结束响应，让客户端立即感知并进入重连
    try {
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch {
      /* 连接已不可写，忽略 */
    }
  };

  // 关键：先注册断开监听，再允许调用方 await 设备查询
  req.on('close', cleanup);
  res.on('close', cleanup);

  const writeChunk = (chunk: string): void => {
    if (closed || res.destroyed || res.writableEnded) return;
    try {
      res.write(chunk);
    } catch {
      // 连接已不可写：按断开清理，不做任何状态推断
      cleanup();
    }
  };

  const writeSnapshot = async (): Promise<void> => {
    if (closed || !deviceId) return;
    if (building) {
      pending = true;
      return;
    }
    building = true;
    try {
      // 每次从现有会话重新读取：状态唯一来源仍是 touchHeartbeat() 写入的 session
      const payload = await options.loadPayload(deviceId);
      if (!closed) {
        writeChunk(`event: comm-status\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    } catch (error) {
      // 单次推送失败不改变已展示状态，也不关闭连接；等待下一次变化或客户端重连
      if (!closed) {
        console.error(`子设备通信状态推送失败: deviceId=${deviceId}`, error);
      }
    } finally {
      building = false;
      if (pending && !closed) {
        pending = false;
        void writeSnapshot();
      }
    }
  };

  const runRevalidation = async (): Promise<void> => {
    if (closed || authChecking || !options.revalidate) return;
    authChecking = true;
    try {
      const ok = await options.revalidate();
      if (!closed && !ok) {
        console.warn(`[FSU] 长连接鉴权/设备权限复核失败，关闭推送: deviceId=${deviceId}`);
        cleanup();
      }
    } catch (error) {
      // 校验无法完成时按失败处理（fail-closed），禁止继续推送
      if (!closed) {
        console.error(`[FSU] 长连接鉴权/设备权限复核异常，关闭推送: deviceId=${deviceId}`, error);
        cleanup();
      }
    } finally {
      authChecking = false;
    }
  };

  const start = (id: string): void => {
    if (closed || started) return;
    // await 之后连接可能已断开：不订阅、不建定时器、不写响应
    if (req.destroyed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }

    started = true;
    deviceId = id;

    try {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      // no-transform：阻止反向代理压缩/改写长连接响应
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      // nginx 等代理：禁止缓冲，确保事件即时到达
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.socket?.setNoDelay(true);
    } catch (error) {
      console.error(`建立子设备通信状态推送失败: deviceId=${id}`, error);
      cleanup();
      return;
    }

    if (closed || req.destroyed || res.destroyed) {
      cleanup();
      return;
    }

    try {
      unsubscribe = options.subscribe(deviceId, () => {
        void writeSnapshot();
      });
      void writeSnapshot();

      // 保活注释：只维持连接，不代表数据变化，也不会被前端当作状态更新
      pingTimer = setInterval(() => {
        if (closed) return;
        // 响应已销毁/结束：主动清理，避免定时器与订阅永久滞留
        if (res.destroyed || res.writableEnded) {
          cleanup();
          return;
        }
        writeChunk(': ping\n\n');
      }, options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);

      // 长连接鉴权/设备权限周期复核（复用同一套 authMiddleware 校验逻辑）
      if (options.revalidate) {
        authTimer = setInterval(() => {
          void runRevalidation();
        }, options.authIntervalMs ?? DEFAULT_AUTH_CHECK_INTERVAL_MS);
      }
    } catch (error) {
      console.error(`启动子设备通信状态推送失败: deviceId=${id}`, error);
      cleanup();
    }
  };

  return {
    get closed() {
      return closed;
    },
    start,
    cleanup,
  };
}
