/**
 * 电价时段校验（纯函数，不含 React / antd 依赖，便于单元测试）
 *
 * 业务规则（本轮确定）：
 *   - 时段格式统一 HH:mm，24 小时制
 *   - 每段必须 start < end，**不支持跨午夜**（end <= start 视为错误）
 *   - 任意两段不得重叠（首尾相接允许：08:00-12:00 与 12:00-18:00）
 *   - 时段不要求覆盖全天；存在缺口时给出**警告**（不阻止保存），
 *     避免用户误以为全天都有电价
 *
 * 返回结构刻意区分 error（阻止保存）与 warning（提示但允许保存），
 * 以便 UI 把错误定位到具体行、把警告集中展示。
 */

/** 一个计费时段（与 TariffPlans.tsx 的 TariffPeriod 同构，这里只依赖必要字段） */
export interface PeriodInput {
  name?: string;
  /** 开始时刻 HH:mm */
  start: string;
  /** 结束时刻 HH:mm */
  end: string;
}

/** 单段错误：定位到第几个时段（0 基）及原因 */
export interface PeriodIssue {
  /** 时段下标（0 基）；整体性问题（如空列表）为 null */
  index: number | null;
  message: string;
}

export interface PeriodValidationResult {
  /** 阻止保存的错误 */
  errors: PeriodIssue[];
  /** 不阻止保存、但必须提示的问题（如时段缺口） */
  warnings: PeriodIssue[];
  /** 全天是否被时段完整覆盖（无缺口） */
  coversFullDay: boolean;
  /** 未覆盖的分钟区间（HH:mm 形式），供 UI 展示 */
  gaps: Array<{ start: string; end: string }>;
}

/** HH:mm → 当日分钟数；格式非法返回 null */
export function parseHHmm(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min)) return null;
  if (h < 0 || h > 23) return null;
  if (min < 0 || min > 59) return null;
  return h * 60 + min;
}

/** 当日分钟数 → HH:mm */
export function formatHHmm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

const DAY_MINUTES = 24 * 60;

/**
 * 校验一组时段
 *
 * 逐段校验失败时，该段不参与重叠/缺口分析（避免错误数据衍生出无意义的二次报错）。
 */
export function validatePeriods(periods: readonly PeriodInput[] | null | undefined): PeriodValidationResult {
  const list = Array.isArray(periods) ? periods : [];
  const errors: PeriodIssue[] = [];
  const warnings: PeriodIssue[] = [];

  if (list.length === 0) {
    errors.push({ index: null, message: '请至少添加一个时段' });
    return { errors, warnings, coversFullDay: false, gaps: [{ start: '00:00', end: '24:00' }] };
  }

  // 逐段：格式 + 先后顺序
  interface Span { index: number; start: number; end: number }
  const spans: Span[] = [];
  list.forEach((p, i) => {
    const start = parseHHmm(p?.start);
    const end = parseHHmm(p?.end);
    if (start === null) {
      errors.push({ index: i, message: '开始时间格式应为 HH:mm' });
    }
    if (end === null) {
      errors.push({ index: i, message: '结束时间格式应为 HH:mm' });
    }
    if (start === null || end === null) return;

    if (end === start) {
      errors.push({ index: i, message: '结束时间不能等于开始时间' });
      return;
    }
    if (end < start) {
      // 明确不支持跨午夜：本轮业务规则未定义，先禁止
      errors.push({ index: i, message: '结束时间不能早于开始时间（暂不支持跨午夜）' });
      return;
    }
    spans.push({ index: i, start, end });
  });

  // 两两重叠：按开始时间排序后只需比较相邻段
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    // 首尾相接（prev.end === cur.start）允许；严格重叠才报错
    if (cur.start < prev.end) {
      const contained = cur.end <= prev.end;
      errors.push({
        index: cur.index,
        message: contained
          ? `与第 ${prev.index + 1} 个时段完全重叠`
          : `与第 ${prev.index + 1} 个时段重叠`,
      });
    }
  }

  // 缺口：仅在无错误时分析（有错误时区间本身不可信）
  const gaps: Array<{ start: string; end: string }> = [];
  let coversFullDay = false;
  if (errors.length === 0) {
    const merged: Array<{ start: number; end: number }> = [];
    for (const s of sorted) {
      const last = merged[merged.length - 1];
      if (last && s.start <= last.end) {
        last.end = Math.max(last.end, s.end);
      } else {
        merged.push({ start: s.start, end: s.end });
      }
    }
    let cursor = 0;
    for (const m of merged) {
      if (m.start > cursor) gaps.push({ start: formatHHmm(cursor), end: formatHHmm(m.start) });
      cursor = Math.max(cursor, m.end);
    }
    if (cursor < DAY_MINUTES) gaps.push({ start: formatHHmm(cursor), end: '24:00' });

    coversFullDay = gaps.length === 0;
    if (!coversFullDay) {
      warnings.push({
        index: null,
        message: `时段未覆盖全天，缺口：${gaps.map((g) => `${g.start}–${g.end}`).join('、')}`,
      });
    }
  }

  return { errors, warnings, coversFullDay, gaps };
}

/** 单段是否合法（供表单逐行校验复用，保持与 validatePeriods 同一套规则） */
export function validateSinglePeriod(p: PeriodInput): string | null {
  const start = parseHHmm(p?.start);
  const end = parseHHmm(p?.end);
  if (start === null) return '开始时间格式应为 HH:mm';
  if (end === null) return '结束时间格式应为 HH:mm';
  if (end === start) return '结束时间不能等于开始时间';
  if (end < start) return '结束时间不能早于开始时间（暂不支持跨午夜）';
  return null;
}
