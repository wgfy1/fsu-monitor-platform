import { Router } from 'express';
import { requirePlatformAdmin } from '../middleware/auth';
import { queryOperationLogs } from '../services/logService';

const router = Router();

/**
 * 操作日志查询（**仅平台管理员**）
 *
 * 整路由使用 requirePlatformAdmin：与前端「日志管理」页面的可见性同口径
 * （LogManagement.tsx 用 isPlatformOperator 判定），既然后端才是真正的权限边界，
 * 这里必须拦住租户账号与普通用户 —— 前端隐藏入口不能代替服务端校验。
 *
 * GET /api/logs?username=&startTime=&endTime=&page=&pageSize=
 *   - username  用户名模糊匹配
 *   - startTime / endTime  秒级时间戳（含）
 *   - page 从 1 开始；pageSize 上限 200
 *   - 固定按 created_at 倒序（最新在前）
 */
router.get('/', requirePlatformAdmin, async (req, res) => {
  try {
    const { username, startTime, endTime, page, pageSize } = req.query;

    // 时间参数：非法值一律 400，不把未经校验的值带进 SQL
    const parseTs = (raw: unknown, label: string): { value: number | null; error?: string } => {
      if (raw === undefined || raw === null || String(raw).trim() === '') return { value: null };
      const n = Number(raw);
      if (!Number.isFinite(n)) return { value: null, error: `${label} 必须是时间戳数字` };
      if (n < 0) return { value: null, error: `${label} 不能为负数` };
      return { value: Math.floor(n) };
    };

    const start = parseTs(startTime, 'startTime');
    if (start.error) {
      res.sendBadRequest(start.error);
      return;
    }
    const end = parseTs(endTime, 'endTime');
    if (end.error) {
      res.sendBadRequest(end.error);
      return;
    }
    if (start.value != null && end.value != null && start.value > end.value) {
      res.sendBadRequest('开始时间不能晚于结束时间');
      return;
    }

    const pageNum = Math.max(Number(page) || 1, 1);
    const size = Math.min(Math.max(Number(pageSize) || 20, 1), 200);

    const data = await queryOperationLogs({
      username: username != null ? String(username) : null,
      startTime: start.value,
      endTime: end.value,
      limit: size,
      offset: (pageNum - 1) * size,
    });

    res.sendSuccess(data, '获取操作日志成功');
  } catch (error: any) {
    // 只记录错误消息，不向前端暴露 SQL/表结构
    console.error('[logs] 查询操作日志失败:', error?.message || error);
    res.sendServerError('获取操作日志失败');
  }
});

export default router;
