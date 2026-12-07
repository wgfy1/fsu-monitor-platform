/**
 * 环境变量加载 + 运行环境识别 —— 必须是 src/index.ts 的**第一个 import**。
 *
 * 为什么单独成一个模块：
 *   ES 模块（含 TS 编译产物）的 import 会被提升到文件顶部并先于本文件的其它语句执行。
 *   因此 index.ts 里原本那句 `dotenv.config()` 其实跑在所有业务模块**之后** ——
 *   任何在模块顶层读取 process.env 的代码（utils/jwt.ts 的 JWT_SECRET、
 *   app.ts 的 STATIC_DIR）在 dotenv 执行前就已求值完毕。
 *
 *   后果：环境变量只要没有提前注入进程环境（Docker 的 env_file 会注入，
 *   但裸跑 `node dist/index.js` 时不会），这些值就会静默回退到源码里的默认值。
 *   其中 JWT_SECRET 最危险 —— 默认密钥随源码公开，等于任何人都能伪造登录令牌。
 *
 *   把 dotenv.config() 放进本模块并第一个 import，可保证它先于所有业务模块执行。
 */
import os from 'os';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

/** 运行环境 */
export type EnvironmentMode = 'production' | 'development' | 'test';

/**
 * 识别运行环境（**fail-closed**）
 *
 *   NODE_ENV=development → development
 *   NODE_ENV=test        → test
 *   NODE_ENV=production  → production
 *   NODE_ENV 未设置 / 其它未知取值 → **按 production 处理**
 *
 * 为什么未设置按生产处理：漏配 NODE_ENV 时若默认当成开发环境，平台会带着
 * 源码里公开的默认口令启动（MQTT 直接对外可连、JWT 可直接伪造），
 * 而且没有任何提示。宁可让缺少配置的进程起不来，也不能让它带着公开凭据对外服务。
 *
 * 代价：本地开发必须显式声明 NODE_ENV=development —— 已写入 backend/.env.example，
 * 复制为 backend/.env 即可；docker-compose 里已固定 NODE_ENV=production。
 */
export function getEnvironmentMode(): EnvironmentMode {
  const raw = String(process.env.NODE_ENV ?? '').trim().toLowerCase();
  if (raw === 'development') return 'development';
  if (raw === 'test') return 'test';
  // production / 空 / 拼写错误 / 其它未知值 一律按生产处理
  return 'production';
}

/** 是否生产环境（含 NODE_ENV 未设置与未知取值） */
export function isProduction(): boolean {
  return getEnvironmentMode() === 'production';
}

/** 是否本地开发环境（需显式 NODE_ENV=development） */
export function isDevelopment(): boolean {
  return getEnvironmentMode() === 'development';
}

/** 是否自动化测试环境（需显式 NODE_ENV=test） */
export function isTest(): boolean {
  return getEnvironmentMode() === 'test';
}

/**
 * 环境变量的原始值（去空白）。空字符串与未设置同等对待 ——
 * `MQTT_PASSWORD=` 这种"配了但配成空"的写法同样视为缺失。
 */
export function readEnv(name: string): string {
  return String(process.env[name] ?? '').trim();
}

/** 生产环境唯一允许的数据目录（宿主机路径，Container 内由挂载映射到 /app/data） */
const PRODUCTION_DATA_DIR = '/data/fsu-data';

/** 本地 Docker 开发放行标记（仅 docker-compose.dev.yml 设置） */
export const LOCAL_DATA_DIR_MARKER = 'local-dev';

/**
 * 数据目录的规范化比较值：统一分隔符、去掉尾部斜杠。
 *
 * 为什么不用 path.resolve 比较生产目录：在 Windows 上 path.resolve('/data/fsu-data')
 * 会变成 "D:\\data\\fsu-data"，导致“禁止指向生产目录”的判断失效。
 * 生产目录是固定的 POSIX 字符串，按规范化字符串比较对所有平台都成立。
 */
function normalizeDataDir(value: string): string {
  const unified = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  return unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
}

/**
 * 数据目录启动自检（fail-closed）—— **只读判断，不创建目录/数据库，不执行迁移**。
 *
 * ⚠️ 能力边界：FSU_DATA_SOURCE 由 docker-compose.yml 与 /app/data 数据卷使用
 *    同一个 ${FSU_DATA_DIR} 插值注入，因此它只能证明“应用侧被配置成哪个目录”，
 *    **不能**证明宿主机真实挂载来源。真实挂载必须由部署脚本通过
 *    `docker inspect .Mounts` 核验，本函数不能替代。
 *
 * 规则（按运行环境严格区分）：
 *   1. production（含 NODE_ENV 未设置 / 未知取值，沿用 fail-closed）：
 *      - FSU_DATA_SOURCE **必须存在**（缺失 / 空串一律拒绝，不再放行）；
 *      - 必须是绝对路径，且严格等于 /data/fsu-data；
 *      - FSU_ALLOW_LOCAL_DATA_DIR 不得作为生产绕过开关（有值也不放行）。
 *   2. development：
 *      - 必须设置 FSU_ALLOW_LOCAL_DATA_DIR=local-dev；
 *      - 不得指向 /data/fsu-data（防止本地配置误连生产目录）。
 *   3. test（独立规则，不复用 local-dev）：
 *      - 必须设置 DB_PATH，且解析后必须位于系统临时目录内部；
 *      - 不得指向项目 backend/data 或 /data/fsu-data；
 *      - FSU_DATA_SOURCE 若提供了具体目录，解析后也必须位于临时目录内；
 *      - 只有 local-dev 标记不足以放行 test。
 *
 * 任一规则不满足 → 抛出异常；由 index.ts 在数据库初始化前捕获并退出。
 */
export function assertDataDirectorySafe(): void {
  const source = readEnv('FSU_DATA_SOURCE');
  const mode = getEnvironmentMode();
  const allowLocal = readEnv('FSU_ALLOW_LOCAL_DATA_DIR') === LOCAL_DATA_DIR_MARKER;

  if (mode === 'production') {
    // fail-closed：生产必须显式声明数据目录，缺失/空串不再跳过检查
    if (!source) {
      throw new Error(
        '[数据目录] 生产环境必须设置 FSU_DATA_SOURCE，且必须为 ' + PRODUCTION_DATA_DIR + '。' +
        '（未设置 NODE_ENV 同样按生产处理；本地 Docker 开发请使用 docker-compose.dev.yml + docker/dev.env）'
      );
    }
    if (!path.isAbsolute(source)) {
      throw new Error(
        `[数据目录] 生产环境 FSU_DATA_SOURCE 必须是绝对路径，当前为 "${source}"。` +
        `生产必须为 ${PRODUCTION_DATA_DIR}。`
      );
    }
    if (source !== PRODUCTION_DATA_DIR) {
      throw new Error(
        `[数据目录] 生产环境禁止使用 ${source}：必须为 ${PRODUCTION_DATA_DIR}。` +
        '（FSU_ALLOW_LOCAL_DATA_DIR 不能作为生产绕过开关；' +
        '本地 Docker 开发请使用 docker-compose.dev.yml + docker/dev.env）'
      );
    }
    return;
  }

  if (mode === 'test') {
    assertTestDataDirectorySafe(source);
    return;
  }

  // development
  if (!source) {
    // 非 Compose 的本地开发（npm run dev）不经过本检查
    return;
  }
  if (!allowLocal) {
    throw new Error(
      `[数据目录] development 环境收到 FSU_DATA_SOURCE="${source}"，` +
      `但未设置 FSU_ALLOW_LOCAL_DATA_DIR=${LOCAL_DATA_DIR_MARKER}。` +
      '本地 Docker 开发请使用 docker-compose.dev.yml + docker/dev.env。'
    );
  }
  // 规范化字符串比较：反斜杠/重复斜杠/尾斜杠都视为同一路径
  if (normalizeDataDir(source) === normalizeDataDir(PRODUCTION_DATA_DIR)) {
    throw new Error(
      '[数据目录] 本地开发配置不得指向生产目录 ' + PRODUCTION_DATA_DIR + '。'
    );
  }
  console.warn(`[数据目录] 本地开发标记已启用，数据目录为：${source}（禁止用于生产）`);
}

/** 判断路径（已解析为绝对路径）是否位于指定根目录内部（不是仅字符串包含） */
function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * test 环境的独立放行规则（不复用 local-dev 标记）。
 *
 * 依据现有测试脚本的实际配置设计：
 *   - 5 个直接加载 database 的脚本设置 DB_PATH = os.tmpdir()/xxx.db；
 *   - run-tests.js / run-sse-smoke.js 以子进程启动 dist/index.js，
 *     其 DB_PATH 位于 backend/scripts/fsu-protocol-test/tmp/。
 * 因此 test 规则只看 **DB_PATH 解析结果是否在系统临时目录内**，并额外排除
 * 项目 backend/data 与 /data/fsu-data（即使有人在临时目录下建符号链接指向它们）。
 */
export function assertTestDataDirectorySafe(source: string): void {
  const prodRejected = () => {
    throw new Error(
      '[数据目录] test 环境禁止使用项目正式数据目录 backend/data 或生产目录 ' + PRODUCTION_DATA_DIR + '。'
    );
  };

  const dbPath = readEnv('DB_PATH');
  if (!dbPath) {
    throw new Error(
      '[数据目录] test 环境必须设置 DB_PATH，且必须位于系统临时目录内。'
    );
  }

  const tmpRoot = os.tmpdir();
  const resolvedDb = path.resolve(dbPath);
  if (!isInsideDir(resolvedDb, tmpRoot)) {
    throw new Error(
      `[数据目录] test 环境 DB_PATH 必须位于系统临时目录内，当前为 "${dbPath}"（解析为 ${resolvedDb}）。`
    );
  }

  // FSU_DATA_SOURCE 若提供，也必须在临时目录内，且不能指向项目数据目录/生产目录
  if (source) {
    const resolvedSource = path.resolve(source);
    if (!isInsideDir(resolvedSource, tmpRoot)) {
      throw new Error(
        `[数据目录] test 环境 FSU_DATA_SOURCE 必须位于系统临时目录内，当前为 "${source}"。`
      );
    }
  }

  // 额外排除项目正式数据目录与生产目录
  // 生产目录按规范化字符串比较（见 normalizeDataDir 的跨平台说明）；
  // 项目数据目录按“路径父目录是 backend/data 的任意文件”判断（不做字符串包含）。
  const projectDataDir = path.resolve('data');
  if (isInsideDir(resolvedDb, projectDataDir) || normalizeDataDir(dbPath) === normalizeDataDir(PRODUCTION_DATA_DIR)) {
    prodRejected();
  }
  if (source) {
    const resolvedSource = path.resolve(source);
    if (
      isInsideDir(resolvedSource, projectDataDir) ||
      normalizeDataDir(source) === normalizeDataDir(PRODUCTION_DATA_DIR)
    ) {
      prodRejected();
    }
  }
}

// 模块求值阶段立即执行（见文件头注释）：
// index.ts 第一行 import './env'，早于 import database（后者在 models/database.ts
// 文件末尾 Database.getInstance() 时就会打开/创建数据库）。不在这里执行的话，
// 等 startServices() 再调用就太晚了 —— 错误目录下的空库会被创建并执行迁移。
assertDataDirectorySafe();
