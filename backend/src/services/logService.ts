/**
 * 操作日志
 *
 * 当前范围：**只记录用户登录成功**（event_type = 'login_success'）。
 * 不记录登录失败、退出登录、业务操作、系统设置变更 —— 按需求刻意不做。
 *
 * 两条职责分开：
 *   - recordLoginSuccess 写入（失败只打服务端日志，绝不抛出，避免影响登录）
 *   - queryOperationLogs 查询（供 /api/logs，仅平台管理员可访问）
 */
import database from '../models/database';

/** 事件类型（当前唯一取值） */
export const LOG_EVENT_LOGIN_SUCCESS = 'login_success';

/** 写入登录成功日志所需的上下文 */
export interface LoginLogContext {
  userId: number;
  username: string;
  /** 客户端 IP；无法可靠获取时为 null/undefined */
  ip?: string | null;
}

/** 对外返回的一条日志（不含任何敏感字段） */
export interface OperationLogRow {
  id: number;
  user_id: number;
  username: string;
  event_type: string;
  description: string;
  ip_address: string | null;
  /** 秒级时间戳，与全库其它 created_at 一致 */
  created_at: number;
}

/** 查询条件 */
export interface OperationLogQuery {
  /** 用户名模糊匹配（不区分大小写） */
  username?: string | null;
  /** 起始时间（秒级，含） */
  startTime?: number | null;
  /** 结束时间（秒级，含） */
  endTime?: number | null;
  limit?: number;
  offset?: number;
}

/** 查询结果 */
export interface OperationLogPage {
  items: OperationLogRow[];
  total: number;
}

/**
 * 规整 IP
 *
 * 复用 utils/clientIp 的实现，保证 `operation_logs.ip_address` 与
 * `users.last_login_ip` 用的是**同一套**归一化规则，不会出现同一 IP
 * 在两张表里格式不同（例如一张带 ::ffff: 前缀、另一张不带）。
 */
export { normalizeIp } from '../utils/clientIp';
import { normalizeIp } from '../utils/clientIp';

/**
 * 记录一次登录成功
 *
 * 设计要点：
 *   - **不抛出异常**：日志只是旁路留痕，写失败不能把已认证成功的用户挡在门外
 *   - 每次调用写入一条：不查 last_login_at、不做去重（同一次请求只调用一次即可）
 *   - 失败时打服务端错误日志，但只打印错误本身，不含 SQL 细节与用户口令
 */
export async function recordLoginSuccess(ctx: LoginLogContext): Promise<void> {
  try {
    await database.run(
      `INSERT INTO operation_logs (user_id, username, event_type, description, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        ctx.userId,
        ctx.username,
        LOG_EVENT_LOGIN_SUCCESS,
        '用户登录成功',
        normalizeIp(ctx.ip),
        Math.floor(Date.now() / 1000),
      ]
    );
  } catch (error: any) {
    // 仅供服务端排查：不向前端暴露，也不包含任何凭据
    console.error('[operation_logs] 写入登录成功日志失败:', error?.message || error);
  }
}

/**
 * 查询操作日志（默认按时间倒序，最新在前）
 *
 * 返回字段固定为白名单列，避免未来给表加列时把无关内容泄露到接口。
 */
export async function queryOperationLogs(q: OperationLogQuery): Promise<OperationLogPage> {
  const where: string[] = [];
  const params: any[] = [];

  const username = typeof q.username === 'string' ? q.username.trim() : '';
  if (username) {
    // LIKE 转义：用户输入里的 % 与 _ 按字面量处理
    const escaped = username.replace(/[\\%_]/g, (c) => `\\${c}`);
    where.push(`username LIKE ? ESCAPE '\\'`);
    params.push(`%${escaped}%`);
  }
  if (q.startTime != null) {
    where.push('created_at >= ?');
    params.push(q.startTime);
  }
  if (q.endTime != null) {
    where.push('created_at <= ?');
    params.push(q.endTime);
  }

  const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';

  // 分页参数收敛到合理范围，避免超大 limit 打满内存
  const limit = Math.min(Math.max(Number(q.limit) || 20, 1), 200);
  const offset = Math.max(Number(q.offset) || 0, 0);

  const items = await database.query(
    `SELECT id, user_id, username, event_type, description, ip_address, created_at
     FROM operation_logs${whereSql}
     ORDER BY created_at DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const countRow = await database.get(
    `SELECT COUNT(*) AS count FROM operation_logs${whereSql}`,
    params
  );

  return {
    items: items as OperationLogRow[],
    total: Number(countRow?.count) || 0,
  };
}
