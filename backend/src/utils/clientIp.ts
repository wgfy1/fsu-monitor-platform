/**
 * 客户端 IP 解析（登录日志 / users.last_login_ip 的唯一来源）
 *
 * 为什么独立成模块：`users.last_login_ip` 与 `operation_logs.ip_address`
 * 必须来自同一套判断，否则同一用户会看到两个不同的「最近登录 IP」。
 *
 * 安全模型（不信任任意转发头）：
 *   1. 只有「直连方地址本身在可信代理名单内」时，才采信代理写入的请求头；
 *   2. 可信代理名单来自环境变量 TRUSTED_PROXIES（逗号分隔的**精确 IP**，
 *      不支持 CIDR / 通配），**默认为空** —— 即不信任任何代理；
 *   3. 代理场景优先读 `X-Real-IP`（Nginx 用 $remote_addr **覆盖**写入，
 *      客户端传入的同名头会被丢弃），而不是 `X-Forwarded-For`
 *      （$proxy_add_x_forwarded_for 是**追加**，链首可能是客户端伪造值）；
 *   4. 任何情况下都校验取值是一个合法 IP，不合法则退回 socket 地址或 null。
 *
 * 为什么默认是空而不是回环：
 *   本机直连时 socket 地址也是 127.0.0.1 / ::1，此时根本没有代理层。
 *   若把回环当地址可信，任何人都能用 `curl -H "X-Real-IP: 1.2.3.4"` 从本机
 *   伪造登录 IP（实测确认过）。因此必须由部署方显式声明代理地址。
 *
 * 关于生产代理地址：Docker 网桥网段由 Docker 自动分配（当前实测 172.18.x），
 * 代码里不硬编码、也不假定它就是可信代理。部署方需先核实容器内看到的
 * Nginx 源地址（在容器内 ss -tnp 或看 req.socket.remoteAddress），
 * 再据此设置 TRUSTED_PROXIES=<该地址>。未设置时只记录 socket 对端地址。
 */
import type { Request } from 'express';
import { isIP } from 'net';

/**
 * 默认可信代理：**空**。
 *
 * 原因：本机直连（curl localhost / 本机浏览器）时 socket 地址也是 127.0.0.1 / ::1，
 * 此时根本没有代理层。若把它们当作可信代理，任何人都能通过
 * `curl -H "X-Real-IP: 1.2.3.4"` 从本机伪造 IP —— 实测确认过。
 *
 * 生产启用 Nginx 反向代理后，必须先核实「容器内看到的代理源地址」，
 * 再通过环境变量显式声明（示例，地址需按实测算）：
 *   TRUSTED_PROXIES=<实测到的 Nginx 源地址>
 * 未声明时，一律只记录 TCP socket 对端地址（可信、不可伪造）。
 */
const DEFAULT_TRUSTED: string[] = [];

/** 解析后的可信代理列表（模块加载时读取一次） */
function parseTrustedProxies(): string[] {
  const raw = (process.env.TRUSTED_PROXIES || '').trim();
  if (!raw) return DEFAULT_TRUSTED;
  const list = raw.split(',').map((s) => normalizeIp(s)).filter((s): s is string => s !== null);
  return list.length > 0 ? list : DEFAULT_TRUSTED;
}

const TRUSTED_PROXIES = parseTrustedProxies();

/**
 * 判断地址是否属于可信代理
 *
 * 支持精确匹配与本机回环。「::ffff:1.2.3.4」这类 IPv4-mapped 形式会先归一化。
 */
export function isTrustedProxy(addr: string | null | undefined): boolean {
  if (!addr) return false;
  const ip = normalizeIp(addr);
  if (!ip) return false;
  return TRUSTED_PROXIES.some((t) => {
    const trusted = normalizeIp(t);
    return trusted !== null && trusted === ip;
  });
}

/**
 * 归一化 IP 字符串
 *
 * - 去掉 IPv4-mapped IPv6 前缀 `::ffff:`
 * - 校验是否合法 IP（IPv4 / IPv6）
 * - 不合法返回 null（绝不编造）
 */
export function normalizeIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let ip = raw.trim();
  if (!ip) return null;
  if (ip.toLowerCase().startsWith('::ffff:')) ip = ip.slice(7);
  // 防御：正常 IP 最长 45 字符
  if (ip.length > 64) return null;
  // isIP 返回 0=非法 / 4=IPv4 / 6=IPv6
  return isIP(ip) ? ip : null;
}

/**
 * 从请求中解析客户端 IP
 *
 * @returns 合法 IP 字符串，或 null（无法可靠获取时）
 *
 * 判定顺序：
 *   1. socket 地址（TCP 层的真实对端，无法被客户端伪造）
 *   2. 若该地址可信（即请求来自我们的代理），读 X-Real-IP 覆盖值
 *   3. 回退到 X-Forwarded-For 的**最右**一项（紧邻代理的那一跳，
 *      由代理自己写入，而非客户端可控的链首）
 *   4. 都不可用时返回 socket 地址本身
 */
export function resolveClientIp(req: Request): string | null {
  // socket.remoteAddress 是 TCP 对端地址，客户端无法伪造
  const socketAddr = normalizeIp(req.socket?.remoteAddress);

  if (!socketAddr) return null;

  // 非可信来源：直接返回 socket 地址，完全不看任何转发头
  if (!isTrustedProxy(socketAddr)) {
    return socketAddr;
  }

  // 可信代理：优先 X-Real-IP（Nginx 覆盖写入，最可靠）
  const xRealIp = req.headers['x-real-ip'];
  if (typeof xRealIp === 'string') {
    const real = normalizeIp(xRealIp);
    if (real) return real;
  }

  // 回退 XFF：取**最右**一项（离我们最近的一跳，由可信代理写入）
  //
  // 前提：代理必须使用 `$proxy_add_x_forwarded_for`（在客户端值后**追加**真实 IP），
  // 这样最右一项恒为代理写入的真实客户端地址。若代理改用不追加的写法
  // （例如直接把 `$http_x_forwarded_for` 透传），此项就可能等于客户端伪造值。
  // 因此 X-Real-IP 优先；XFF 只是它的兜底。
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      const candidate = normalizeIp(parts[i]);
      if (candidate && !isTrustedProxy(candidate)) return candidate;
    }
  }

  // 代理链上没有可用的客户端地址：返回代理自身地址（如实记录，不编造）
  return socketAddr;
}

/** 供诊断/测试：当前生效的可信代理列表 */
export function getTrustedProxies(): string[] {
  return [...TRUSTED_PROXIES];
}
