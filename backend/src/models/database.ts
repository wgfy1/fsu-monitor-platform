import sqlite3 from 'sqlite3';
import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { generateMqttPassword } from '../utils/mqttCredentials';

/**
 * 数据库配置
 */
const DB_CONFIG = {
  path: process.env.DB_PATH || './data/fsu.db'
};

/** 初始化状态：只有 ready 允许业务数据库操作 */
type InitState = 'pending' | 'ready' | 'failed';

/** 连接生命周期状态 */
type DbState = 'open' | 'closing' | 'closed' | 'broken';

/** 事务上下文（AsyncLocalStorage 存储值） */
interface TxContext {
  kind: 'transaction';
  /** 唯一事务标识（日志排查用） */
  id: string;
  /** 业务标签 */
  label: string;
  /** 是否仍然有效；事务结束（无论成败）立即置 false */
  active: boolean;
  startedAt: number;
  /** 本事务内已执行的 SQL 条数（诊断） */
  ops: number;
}

/** 迁移上下文：绕过业务队列与 ready 检查，但**不绕过**连接状态检查 */
interface MigrationContext {
  kind: 'migration';
  active: boolean;
}

type DbContext = TxContext | MigrationContext;

/**
 * 数据库类
 */
export class Database {
  private static instance: Database;
  private db: sqlite3.Database;

  // ===== 统一调度核心 =====

  /** AsyncLocalStorage：区分「事务内 / 迁移内 / 事务外」三种调用来源 */
  private ctx = new AsyncLocalStorage<DbContext>();

  /** 全局操作队列：事务之外的 SQL 与事务本身按入队顺序串行执行 */
  private opQueue: Promise<unknown> = Promise.resolve();

  /** 初始化状态：仅 ready 允许业务数据库操作 */
  private initState: InitState = 'pending';
  /** 初始化失败时保留的原始错误（便于排查） */
  private initError: unknown = null;

  /** 连接生命周期状态 */
  private state: DbState = 'open';
  /** close 的幂等 Promise */
  private closePromise: Promise<void> | null = null;

  /** 事务自增序号（仅用于日志标识） */
  private txSeq = 0;

  /**
   * 最近一次观测到的队列深度 / 最长等待（性能记录，供诊断）
   * 不参与调度逻辑，只做统计。
   */
  private stats = {
    queued: 0,
    maxQueued: 0,
    maxQueueWaitMs: 0,
    maxTxMs: 0,
  };

  /**
   * 慢事务日志阈值（毫秒）。
   * 超过该值的事务会输出一行 `[DB][慢事务]` 日志（只含 label/id/ops/耗时，
   * 不含任何 SQL 或参数）。可用环境变量覆盖，便于按环境调整。
   */
  private readonly slowTxThresholdMs =
    Number(process.env.DB_SLOW_TX_MS) > 0 ? Number(process.env.DB_SLOW_TX_MS) : 500;

  private constructor() {
    const fs = require('fs');
    const dbDir = path.dirname(DB_CONFIG.path);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    this.db = new sqlite3.Database(DB_CONFIG.path, (err) => {
      if (err) {
        console.error('数据库连接失败:', err.message);
        throw err;
      }
      console.log('SQLite数据库已连接:', DB_CONFIG.path);
    });

    // 初始化链改为**显式 Promise 顺序**，不再依赖 sqlite3 的全局 serialize 模式：
    //   建表 → 数据迁移 → 创建索引 → ready
    // 任一环节失败 → initState='failed' + 保留原始错误 → 业务数据库操作全部拒绝。
    //
    // 迁移内部通过 migration context 绕过「业务队列 + ready 检查」，
    // 避免 this.run 等待 ready 造成自死锁。
    const migCtx: MigrationContext = { kind: 'migration', active: true };
    const migration = this.ctx.run(migCtx, async () => {
      await this.initTablesAsync();
      await this.migrateColumns();
      await this.migrateToFormalTenants();
      await this.dropLegacyWorkOrderTable();
      await this.dropUsersNameColumn();
      await this.addAlarmProtocolColumns();
      await this.createFsuDataHistoryTable();
      await this.dropLegacyDeviceData();
      await this.dropLegacyDeviceColumns();
      await this.createIndexesAsync();
      await this.ensureAlarmUnresolvedUniqueness();
    });

    this.ready = migration
      .then(() => {
        this.initState = 'ready';
      })
      .catch((err) => {
        // 初始化失败：保留原始错误，业务操作全部拒绝。
        // finally 不得把 failed 改成可用状态。
        this.initState = 'failed';
        this.initError = err;
        throw err;
      })
      .finally(() => {
        // 迁移上下文在链结束后失效：遗留异步任务不得再绕过业务队列。
        migCtx.active = false;
      });

    // 先挂空 catch，避免调用方 attach handler 前触发 unhandledRejection；
    // ready 本身仍会 reject，由启动入口 await 并 fail-fast。
    this.ready.catch(() => undefined);
  }

  /**
   * 启动阶段迁移完成信号
   *
   * 迁移全部成功 → resolve；任一步失败 → reject。
   * 启动入口**必须** await 本 Promise 后再监听端口，实现 fail-fast
   * （数据库结构不完整时禁止服务带病启动）。
   */
  public readonly ready: Promise<void>;

  static getInstance(): Database {
    if (!Database.instance) {
      Database.instance = new Database();
    }
    return Database.instance;
  }

  /**
   * ⛔ 已废弃：直接暴露底层连接会绕过统一调度（事务串行化 / 失效上下文拒绝 / fail-fast）。
   *
   * 所有数据库访问必须通过 `run` / `query` / `get` / `transaction`。
   * 保留该方法仅为在有人误用时**立即报错**，而不是静默绕过调度器。
   */
  getConnection(): never {
    throw new Error(
      '[DB] getConnection() 已废弃：直接访问连接会绕过统一事务调度。' +
      '请改用 database.run/query/get/transaction。'
    );
  }

  private async initTablesAsync(): Promise<void> {
    const run = (sql: string, label: string): Promise<void> =>
      new Promise((resolve, reject) => {
        this.db.run(sql, (err) => {
          if (err) {
            console.error(`创建${label}失败:`, err.message);
            reject(new Error(`创建${label}失败: ${err.message}`));
          } else {
            console.log(`${label}创建/已存在`);
            resolve();
          }
        });
      });

    {
      // 设备信息表（包含新列，CREATE OR REPLACE 不会影响已有表）
      await run(`
        CREATE TABLE IF NOT EXISTS devices (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          -- 归属租户（NULL=未分配设备，仅平台管理员可见）
          tenant_id TEXT,
          name TEXT,
          imei TEXT,
          iccid TEXT,
          manufacturer TEXT,
          terminalType TEXT,
          moduleType TEXT,
          hardwareVersion TEXT,
          softwareVersion TEXT,
          reportPeriod INTEGER,
          location TEXT,
          status TEXT NOT NULL DEFAULT 'offline',
          activationStatus TEXT NOT NULL DEFAULT 'inactive',
          mqttConnected INTEGER NOT NULL DEFAULT 0,
          last_seen INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
          -- 设备序列号等接入信息（历史字段）
          device_sn TEXT,
          protocol_type TEXT,
          -- 历史遗留的 MQTT 凭据字段。平台已改为全设备统一账号认证
          -- （MQTT_USERNAME/MQTT_PASSWORD），这两列不再参与认证，仅作设备档案留档
          mqttUsername TEXT,
          mqttPassword TEXT,
          -- 厂家协议原始电表数据（JSON: { devId: { meterId: value } }）
          latest_meters TEXT,
          -- 最后心跳时间（厂家协议 heartbeat，仅证明设备在线；last_seen 仅由数据上报更新）
          last_heartbeat INTEGER
        )
      `, '设备表');

      // 告警记录表
      await run(`
        CREATE TABLE IF NOT EXISTS alarms (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id TEXT NOT NULL,
          type TEXT NOT NULL,
          severity TEXT NOT NULL,
          message TEXT NOT NULL,
          value TEXT,
          source TEXT NOT NULL DEFAULT 'MQTT',
          resolved INTEGER NOT NULL DEFAULT 0,
          resolved_at INTEGER,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
          -- 厂家协议（4.4 告警上报）扩展字段，均为可空：
          -- serial_no  = 厂家原始告警序号（保留原始报文信息；不再参与唯一性/消除匹配）
          -- alarm_level= 告警级别 [1,5]
          -- is_history = 1 历史告警 / 0 非历史
          -- 未解决告警唯一键：device_id + type + value（部分唯一索引见 ensureAlarmUnresolvedUniqueness）
          serial_no TEXT,
          alarm_level INTEGER,
          is_history INTEGER,
          FOREIGN KEY (device_id) REFERENCES devices (id)
        )
      `, '告警表');

      // 厂家电表字典表（gw/v1/uploadDevInfo 上传的 meterId→meterName/meterType 定义）
      await run(`
        CREATE TABLE IF NOT EXISTS device_meters (
          device_id TEXT PRIMARY KEY,
          meters_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `, '电表字典表');

      // 用户账号表（多角色账号管理）
      // username 不区分大小写（UNIQUE COLLATE NOCASE），密码仅存 bcrypt 哈希
      await run(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          -- 归属租户（NULL=平台运维账号，可查看全部租户数据）
          -- UNIQUE：一个租户最多只能绑定一个用户（NULL 不受限，平台管理员可多个）
          tenant_id TEXT UNIQUE,
          status INTEGER NOT NULL DEFAULT 1,
          last_login_at INTEGER,
          -- 最近一次成功登录的客户端 IP（从未登录为 NULL）
          last_login_ip TEXT,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
        )
      `, '用户表');

      // 站点表（租户 → 站点 → 设备）
      // 站点状态不作为列存储：由关联设备与告警实时计算（避免维护一份与设备脱节的假状态）
      await run(`
        CREATE TABLE IF NOT EXISTS sites (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          -- 站点编号（系统生成，全局唯一，如 SITE-0001）
          code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          -- 所属租户（NULL=平台未分配）
          tenant_id TEXT,
          -- 行政区划只存 code，名称由 RegionService 解析，保证与基础数据一致
          province_code TEXT,
          city_code TEXT,
          district_code TEXT,
          -- 详细地址（用户自行填写，不含省市县）
          address TEXT,
          remark TEXT,
          -- 站点经纬度（可为空；未填写时首页地图不显示该站点 Marker）
          -- 坐标系：GCJ-02（高德/腾讯坐标），与前端高德地图底图一致
          latitude REAL,
          longitude REAL,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
          updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
        )
      `, '站点表');

      // 租户级告警推送配置（与平台级 alarm_notify_config 同结构）
      // 平台管理员用 alarm_notify_config(id=1)；租户账号用本表，一租户一行，互不可见
      await run(`
        CREATE TABLE IF NOT EXISTS tenant_notify_config (
          tenant_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 0,
          dingtalk_enabled INTEGER NOT NULL DEFAULT 0,
          dingtalk_webhook TEXT,
          dingtalk_secret TEXT,
          sms_enabled INTEGER NOT NULL DEFAULT 0,
          sms_numbers TEXT,
          dedupe_minutes INTEGER NOT NULL DEFAULT 30,
          updated_at INTEGER NOT NULL
        )
      `, '租户推送配置表');

      // 告警推送配置表（单行: id 恒为 1，整体 upsert；钉钉群机器人 + 短信通道(短信暂预留)）
      await run(`
        CREATE TABLE IF NOT EXISTS alarm_notify_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL DEFAULT 0,
          dingtalk_enabled INTEGER NOT NULL DEFAULT 0,
          dingtalk_webhook TEXT,
          dingtalk_secret TEXT,
          sms_enabled INTEGER NOT NULL DEFAULT 0,
          sms_numbers TEXT,
          dedupe_minutes INTEGER NOT NULL DEFAULT 30,
          updated_at INTEGER NOT NULL
        )
      `, '告警推送配置表');

      // 告警推送记录表（每次真实发送尝试留痕：成败/原因/目标脱敏）
      await run(`
        CREATE TABLE IF NOT EXISTS alarm_push_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          alarm_id INTEGER,
          action TEXT NOT NULL DEFAULT 'alarm',
          device_id TEXT,
          type TEXT,
          severity TEXT,
          message TEXT,
          channel TEXT NOT NULL,
          target TEXT,
          status TEXT NOT NULL,
          detail TEXT,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
        )
      `, '告警推送记录表');

      // 操作日志表（当前只记录用户登录成功事件，见 LogService）
      //
      // 与 alarm_push_logs 的区别：后者是「告警推送投递记录」，本表是「用户操作留痕」，
      // 字段语义完全不同，因此独立建表而不是复用。
      // created_at 沿用全库统一的秒级时间戳（strftime('%s')），与 alarms.created_at 一致。
      await run(`
        CREATE TABLE IF NOT EXISTS operation_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          -- 操作者（登录日志即被登录账号；用户被删除后日志仍保留，故不设外键）
          user_id INTEGER NOT NULL,
          username TEXT NOT NULL,
          -- 事件类型：当前仅 'login_success'
          event_type TEXT NOT NULL,
          description TEXT NOT NULL,
          -- 客户端 IP；无法可靠获取时允许为空
          ip_address TEXT,
          created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
        )
      `, '操作日志表');

      // 查询索引：列表默认按时间倒序 + 支持按用户名筛选
      await run(
        `CREATE INDEX IF NOT EXISTS idx_operation_logs_created ON operation_logs (created_at DESC)`,
        '操作日志时间索引'
      );
      await run(
        `CREATE INDEX IF NOT EXISTS idx_operation_logs_username ON operation_logs (username)`,
        '操作日志用户名索引'
      );
    }
  }

  /**
   * 为已有表添加新列（迁移兼容）
   */
  /**
   * 判断是否为「列已存在」错误（迁移中唯一可以安全忽略的异常）
   *
   * SQLite 添加已存在的列时报：`SQLITE_ERROR: duplicate column name: latitude`
   * 取 message 与 code 一起匹配，避免不同驱动封装导致漏判。
   */
  private static isDuplicateColumnError(err: unknown): boolean {
    const message = String((err as any)?.message ?? '').toLowerCase();
    const code = String((err as any)?.code ?? '').toLowerCase();
    return message.includes('duplicate column name') || code.includes('duplicate column name');
  }

  private async migrateColumns(): Promise<void> {
    const migrations = [
      // devices 表新列
      `ALTER TABLE devices ADD COLUMN imei TEXT`,
      `ALTER TABLE devices ADD COLUMN iccid TEXT`,
      `ALTER TABLE devices ADD COLUMN manufacturer TEXT`,
      `ALTER TABLE devices ADD COLUMN terminalType TEXT`,
      `ALTER TABLE devices ADD COLUMN moduleType TEXT`,
      `ALTER TABLE devices ADD COLUMN hardwareVersion TEXT`,
      `ALTER TABLE devices ADD COLUMN softwareVersion TEXT`,
      `ALTER TABLE devices ADD COLUMN reportPeriod INTEGER`,
      `ALTER TABLE devices ADD COLUMN activationStatus TEXT DEFAULT 'inactive'`,
      `ALTER TABLE devices ADD COLUMN mqttConnected INTEGER DEFAULT 0`,
      `ALTER TABLE devices ADD COLUMN device_sn TEXT`,
      `ALTER TABLE devices ADD COLUMN protocol_type TEXT`,
      `ALTER TABLE devices ADD COLUMN mqttUsername TEXT`,
      `ALTER TABLE devices ADD COLUMN mqttPassword TEXT`,
      `ALTER TABLE devices ADD COLUMN latest_meters TEXT`,
      `ALTER TABLE devices ADD COLUMN last_heartbeat INTEGER`,
      // 多租户：devices/users 归属租户（存量数据均为 NULL=平台/未分配）
      `ALTER TABLE devices ADD COLUMN tenant_id TEXT`,
      `ALTER TABLE users ADD COLUMN tenant_id TEXT`,
      // 最近一次成功登录 IP（存量账号为 NULL，不回填）
      `ALTER TABLE users ADD COLUMN last_login_ip TEXT`,
      // 站点：设备归属站点（NULL=未分配）。仅新增列，不动存量数据
      `ALTER TABLE devices ADD COLUMN site_id INTEGER`,
      // 告警推送记录归属租户（存量记录为 NULL=平台级）
      `ALTER TABLE alarm_push_logs ADD COLUMN tenant_id TEXT`,
      // 站点经纬度（存量站点保持 NULL，不影响任何现有数据）
      // 列已存在时 ALTER 会报错并被下面的 catch 忽略，因此不会重复添加
      `ALTER TABLE sites ADD COLUMN latitude REAL`,
      `ALTER TABLE sites ADD COLUMN longitude REAL`,
      // 平台主动校时配置（协议 4.8，平台→网关；每台设备独立持久化）
      //   ntp_sync_enabled       是否启用**定时**校时（上线校时不受此开关影响）
      //   ntp_sync_interval_hours 定时校时间隔（小时），只允许 1/6/12/24/48
      //   ntp_last_sent_at       最近一次校时发布时间（毫秒）
      //   ntp_last_type          最近一次校时类型：online | scheduled
      //   ntp_next_due_at        下一次计划校时时间（毫秒）；NULL=尚未安排
      // 存量设备默认：启用、24 小时、尚未安排（首次上线校时时写入）
      `ALTER TABLE devices ADD COLUMN ntp_sync_enabled INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE devices ADD COLUMN ntp_sync_interval_hours INTEGER NOT NULL DEFAULT 24`,
      `ALTER TABLE devices ADD COLUMN ntp_last_sent_at INTEGER`,
      `ALTER TABLE devices ADD COLUMN ntp_last_type TEXT`,
      `ALTER TABLE devices ADD COLUMN ntp_next_due_at INTEGER`,
    ];

    for (const sql of migrations) {
      try {
        await this.run(sql);
      } catch (err) {
        // 只忽略"列已存在"（重复添加列）：SQLite 报
        //   SQLITE_ERROR: duplicate column name: xxx
        // 其他任何数据库异常（表不存在、语法错误、磁盘/权限问题等）都必须抛出，
        // 否则迁移失败会被静默吞掉，后续代码将在缺列的表上运行。
        if (!Database.isDuplicateColumnError(err)) {
          console.error(`[迁移] 执行失败: ${sql}`);
          throw err;
        }
      }
    }

    // 为存量设备回填激活状态：当前在线的设备视为已激活、已连接
    await this.run(
      `UPDATE devices SET activationStatus = 'active', mqttConnected = 1 WHERE status = 'online' AND activationStatus = 'inactive'`
    );

    // 为存量设备回填 MQTT 凭据字段（历史遗留：平台现已使用统一 MQTT 账号，
    // 该字段不再参与认证，仅为兼容旧数据结构、避免列值为空）
    const legacyDevices = await this.query(
      `SELECT id FROM devices WHERE mqttUsername IS NULL OR mqttUsername = '' OR mqttPassword IS NULL OR mqttPassword = ''`
    );
    if (legacyDevices.length > 0) {
      for (const device of legacyDevices) {
        await this.run(
          `UPDATE devices SET mqttUsername = ?, mqttPassword = ? WHERE id = ?`,
          [device.id, generateMqttPassword(), device.id]
        );
      }
      console.log(`已为 ${legacyDevices.length} 台存量设备生成 MQTT 凭据`);
    }
  }

  /**
   * 一次性迁移：把「字符串租户」升级为「正式租户模型」
   *
   * 迁移前：users/sites/devices/... 的 tenant_id 直接存租户名称字符串（如 "江杰"），
   *         且没有独立的租户实体。
   * 迁移后：新增 tenants 表（id 为正式租户标识，name 唯一），各表 tenant_id 关联 tenants.id；
   *         users.tenant_id 加唯一约束（一个租户最多一个用户）。
   *
   * 迁移是**一次性**的：以 tenants 表是否存在作为标记（本方法内创建，成功提交后才存在）。
   * 新库首次启动同样会走一遍（无旧数据可清理，只是建表 + 建约束）。
   *
   * 关于旧测试数据的处理（经用户确认，当前为测试阶段）：
   *   - 只清理【租户维度】的数据（字符串租户的账号/站点/设备/历史数据/告警/推送配置与记录）
   *   - 【平台级】数据一律保留：平台管理员账号、平台推送配置(alarm_notify_config)、
   *     未归属租户的设备与站点、MQTT/FSU 相关数据
   *   - 不保留 "tenant_id = 名称字符串" 的旧值
   *
   * 全过程在一个事务内完成，任一步失败即整体回滚。
   */
  private async migrateToFormalTenants(): Promise<void> {
    try {
      const migrated = await this.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenants'`
      );
      if (migrated) return; // 已迁移过

      console.log('[租户迁移] 检测到旧版租户模型，开始一次性迁移（平台数据保留，旧租户测试数据清理）...');

      const statements: string[] = [
        // 1) 清理旧的字符串租户数据（平台级数据不动）
        `DELETE FROM alarm_push_logs WHERE tenant_id IS NOT NULL`,
        `DELETE FROM tenant_notify_config`,
        `DELETE FROM alarms WHERE device_id IN (SELECT id FROM devices WHERE tenant_id IS NOT NULL)`,
        `DELETE FROM device_meters WHERE device_id IN (SELECT id FROM devices WHERE tenant_id IS NOT NULL)`,
        `DELETE FROM devices WHERE tenant_id IS NOT NULL`,
        `DELETE FROM sites WHERE tenant_id IS NOT NULL`,
        `DELETE FROM users WHERE tenant_id IS NOT NULL`,

        // 2) 重建 users：为 tenant_id 加唯一约束（一个租户最多一个用户）
        //    注意：本迁移只在「尚无 tenants 表的极旧库」上执行，此时 users
        //    可能还没有 last_login_ip 列（migrateColumns 已先行加列，但为兼容
        //    从更早备份恢复的库，这里 SELECT 不引用该列 —— 旧库中它必然为 NULL）。
        `CREATE TABLE users_new (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           username TEXT NOT NULL UNIQUE COLLATE NOCASE,
           password TEXT NOT NULL,
           role TEXT NOT NULL DEFAULT 'user',
           tenant_id TEXT UNIQUE,
           status INTEGER NOT NULL DEFAULT 1,
           last_login_at INTEGER,
           last_login_ip TEXT,
           created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
         )`,
        `INSERT INTO users_new (id, username, password, role, tenant_id, status, last_login_at, created_at)
           SELECT id, username, password, role, tenant_id, status, last_login_at, created_at FROM users`,
        `DROP TABLE users`,
        `ALTER TABLE users_new RENAME TO users`,

        // 3) 正式租户表（id 为正式租户标识；name 唯一）
        `CREATE TABLE tenants (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL UNIQUE,
           remark TEXT,
           status INTEGER NOT NULL DEFAULT 1,
           created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
           updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
         )`,
      ];

      await this.run('BEGIN TRANSACTION');
      try {
        for (const sql of statements) {
          await this.run(sql);
        }
        await this.run('COMMIT');
      } catch (err) {
        await this.run('ROLLBACK').catch(() => undefined);
        throw err;
      }

      console.log('[租户迁移] 完成：已建立正式 tenants 表，users.tenant_id 已加唯一约束');
    } catch (error) {
      // 迁移失败不阻断服务启动（事务已回滚，数据保持一致）
      console.error('[租户迁移] 失败（已回滚）:', error);
    }
  }

  /**
   * 一次性迁移：删除已下线的工单表 work_orders（及其随表删除的 4 个索引）。
   *
   * 安全策略：仅当表存在且为空时才 DROP。若表中仍有数据则跳过并告警，
   * 交由运维自行备份后手工处理——绝不静默丢弃业务数据。
   * 只动 work_orders 一张表，devices/alarms/users/device_meters
   * 以及告警推送相关表（alarm_notify_config / alarm_push_logs）一律不受影响。
   */
  private async dropLegacyWorkOrderTable(): Promise<void> {
    try {
      const table = await this.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_orders'`
      );
      if (!table) return; // 全新库或已迁移过，无需处理

      const counted = await this.get(`SELECT COUNT(*) as count FROM work_orders`);
      const rows = counted?.count || 0;
      if (rows > 0) {
        console.warn(
          `[迁移] work_orders 表存在 ${rows} 条历史工单数据，为免误删已跳过 DROP。` +
          `请确认无需保留后手工执行: DROP TABLE work_orders;`
        );
        return;
      }

      await this.run(`DROP TABLE work_orders`);
      console.log('[迁移] 已删除下线的空表 work_orders（工单功能已移除）');
    } catch (error) {
      // 迁移失败不应阻断服务启动：表保留也不影响告警/设备等主链路
      console.error('[迁移] 删除 work_orders 表失败:', error);
    }
  }

  /**
   * 自动备份数据库文件（迁移前调用，失败即抛错中止迁移）
   *
   * 仅做整库文件拷贝：迁移在启动阶段串行执行，此刻不会有并发写入，
   * 且当前库未开启 WAL，拷贝 fsu.db 即为完整快照。
   */
  private backupDatabase(reason: string): string {
    const fs = require('fs');
    const src = DB_CONFIG.path;
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
      `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const dest = `${src}.bak-${stamp}-${reason}`;
    fs.copyFileSync(src, dest);
    console.log(`[迁移] 已备份数据库: ${dest}`);
    return dest;
  }

  /**
   * 正式迁移：删除 users.name 列（"用户姓名"业务概念已废弃）
   *
   * 最终用户模型只保留：username（登录账号）/ password（登录密码）/ role / status /
   * tenant_id / last_login_at / created_at —— 不再有"姓名"。
   *
   * 实现方式：SQLite 旧版本不支持 DROP COLUMN，采用**表重建**：
   *   1) 迁移前整库文件备份（失败即中止，不进入重建）
   *   2) 事务内：建 users_new（无 name，其余列与约束逐字保留）→ 全量拷贝数据
   *              → DROP users → RENAME users_new TO users
   *   3) 任一步失败整体 ROLLBACK，不会留下半迁移状态
   *
   * 失败策略：**fail-fast** —— 本方法任何一步失败都会向上抛错，
   * database.ready 随之 reject，启动入口 process.exit(1)，
   * 进程在监听端口 / 启动 MQTT 之前就退出。
   * 幂等：users 表不存在该列时直接正常返回，不重复迁移。
   *
   * 保留项：id / username（含 UNIQUE COLLATE NOCASE）/ password / role /
   *        tenant_id（含 UNIQUE，即"一个租户最多一个账号"）/ status /
   *        last_login_at / created_at，数据逐行原样拷贝。
   * 受影响项：仅 name 列的取值（admin 的"系统管理员"）随列删除，属预期结果。
   */
  private async dropUsersNameColumn(): Promise<void> {
    const LEGACY_COLUMN = 'name';
    try {
      // 1) 是否需要迁移：users 表存在且仍含 name 列
      const table = await this.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'`
      );
      if (!table) return; // 全新库（users 表由 initTables 建出，本就走无 name 结构）

      const cols = await this.query(`PRAGMA table_info(users)`);
      if (!cols.some((c: any) => c.name === LEGACY_COLUMN)) return; // 已迁移过

      const before = await this.get(`SELECT COUNT(*) AS count FROM users`);
      console.log(
        `[迁移] 检测到 users.name 列，开始重建 users 表删除该列（现有 ${before?.count || 0} 个账号，先备份）...`
      );

      // 2) 自动备份（备份失败会抛错，直接中止，不进入重建）
      const backupFile = this.backupDatabase('before-drop-users-name');

      // 3) 事务内重建表
      await this.run('BEGIN TRANSACTION');
      try {
        await this.run(`CREATE TABLE users_new (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           username TEXT NOT NULL UNIQUE COLLATE NOCASE,
           password TEXT NOT NULL,
           role TEXT NOT NULL DEFAULT 'user',
           tenant_id TEXT UNIQUE,
           status INTEGER NOT NULL DEFAULT 1,
           last_login_at INTEGER,
           last_login_ip TEXT,
           created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
         )`);
        // SELECT 不引用 last_login_ip：本迁移针对「仍含 name 列的极旧库」，
        // 该列可能尚不存在（migrateColumns 已先行加列，但这里不依赖它）。
        await this.run(
          `INSERT INTO users_new (id, username, password, role, tenant_id, status, last_login_at, created_at)
             SELECT id, username, password, role, tenant_id, status, last_login_at, created_at FROM users`
        );
        await this.run(`DROP TABLE users`);
        await this.run(`ALTER TABLE users_new RENAME TO users`);
        await this.run('COMMIT');
      } catch (err) {
        await this.run('ROLLBACK').catch(() => undefined);
        throw err;
      }

      const after = await this.get(`SELECT COUNT(*) AS count FROM users`);
      console.log(
        `[迁移] users.name 已删除：账号数 ${before?.count || 0} → ${after?.count || 0}，` +
        `备份文件 ${path.basename(backupFile)}`
      );
    } catch (error) {
      // fail-fast：本迁移失败必须向上抛出，让 database.ready reject，
      // 由启动入口 process.exit(1) 终止进程（不监听端口，也不启动 MQTT / API），
      // 避免"结构迁移只做了一半还对外服务"。
      //
      // 失败发生在事务内的，上面的 catch 已执行 ROLLBACK，
      // users 表保持迁移前原样（仍含 name 列），不会留下半迁移状态；
      // 备份阶段失败则根本没有进入重建。
      console.error('[迁移] 删除 users.name 失败，数据库结构未完成，服务将终止启动:', error);
      throw error;
    }
  }

  /**
   * 正式迁移：为厂家协议补充 alarms 表字段
   *
   * 背景（厂家《网关 MQTT 通信协议》4.4 网关上报告警数据）：
   *   - serialNo 是厂家定义的**告警唯一标识**，协议要求按它做告警去重/关联；
   *   - alarmLevel 是告警级别 [1,5]，协议要求保留；
   *   - isHistory 表示历史告警，需保留其历史语义。
   * 现有 alarms 表只有 (device_id,type,severity,message,value,source,resolved,...)，
   * 无法表达这三个字段，故按"最小化数据库变更"原则**新增三个可空列**：
   *   - 纯新增可空列，不重写任何既有行，不改表结构其余部分；
   *   - 不动 devices / sites / tenants / tenant_id / site_id / device_id；
   *   - 不删除任何历史告警。
   *
   * 安全策略（与 dropUsersNameColumn 一致）：迁移前整库备份 → 事务内执行 →
   * 任一步失败整体 ROLLBACK 并抛错（fail-fast，database.ready 随之 reject，
   * 启动入口 process.exit(1)，不带病对外服务）。
   * 幂等：三个列都已存在时直接返回，不重复迁移、不重复备份。
   */
  private async addAlarmProtocolColumns(): Promise<void> {
    const COLUMNS: [string, string][] = [
      ['serial_no', 'TEXT'],
      ['alarm_level', 'INTEGER'],
      ['is_history', 'INTEGER'],
    ];
    try {
      const table = await this.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'alarms'`
      );
      if (!table) return; // 全新库：initTables 已按最新结构建表

      const cols = await this.query(`PRAGMA table_info(alarms)`);
      const existing = new Set(cols.map((c: any) => c.name));
      const missing = COLUMNS.filter(([name]) => !existing.has(name));
      if (missing.length === 0) return; // 已迁移过

      console.log(
        `[迁移] 检测到 alarms 表缺少厂家协议字段，开始补充: ${missing.map((m) => m[0]).join(', ')}（先备份）`
      );

      // 自动备份（备份失败会抛错，直接中止，不进入 ALTER）
      this.backupDatabase('before-add-alarm-protocol-columns');

      await this.run('BEGIN TRANSACTION');
      try {
        for (const [name, type] of missing) {
          await this.run(`ALTER TABLE alarms ADD COLUMN ${name} ${type}`);
        }
        await this.run('COMMIT');
      } catch (err) {
        await this.run('ROLLBACK').catch(() => undefined);
        throw err;
      }

      console.log(`[迁移] alarms 厂家协议字段已补充: ${missing.map((m) => m[0]).join(', ')}`);
    } catch (error) {
      // fail-fast：抛给 database.ready，由启动入口退出进程
      console.error('[迁移] 补充 alarms 厂家协议字段失败，数据库结构未完成，服务将终止启动:', error);
      throw error;
    }
  }

  /**
   * 正式迁移：新增厂家 FSU 协议历史数据表 fsu_data_history
   *
   * 旧 device_data.properties 属于**旧物模型**结构（把 devId/meterId 转成
   * powerOutputVoltage / temperature 等平台字段），无法表达"哪个子设备的哪个测量点"。
   * 本表为厂家 FSU 协议建立**独立**的正式历史存储，语义严格对应协议原始数据：
   *   device_id = 网关 gwId ｜ dev_id = 厂家子设备 ｜ meter_id = 厂家测量点
   *   value     = 厂家原始值（string，不做任何转换）
   *
   * 时间字段统一毫秒：data_timestamp 数据时间 / received_at 接收时间 / created_at 入库时间。
   *
   * 安全策略：整库备份 → 事务内建表+建索引 → 失败 ROLLBACK 并抛错（fail-fast）。
   * 幂等：表已存在直接返回；SQL 全部 IF NOT EXISTS。
   * 不删除任何已有数据、不修改任何现有表结构。
   */
  private async createFsuDataHistoryTable(): Promise<void> {
    try {
      const exists = await this.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fsu_data_history'`
      );
      if (exists) return; // 幂等

      console.log('[迁移] 创建厂家 FSU 历史数据表 fsu_data_history（先备份）...');
      this.backupDatabase('before-create-fsu-data-history');

      await this.run('BEGIN TRANSACTION');
      try {
        await this.run(`CREATE TABLE IF NOT EXISTS fsu_data_history (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id      TEXT    NOT NULL,
          dev_id         TEXT    NOT NULL,
          meter_id       TEXT    NOT NULL,
          value          TEXT    NOT NULL,
          is_history     INTEGER NOT NULL DEFAULT 0,
          data_timestamp INTEGER NOT NULL,
          received_at    INTEGER NOT NULL,
          created_at     INTEGER NOT NULL
        )`);
        await this.run(`CREATE INDEX IF NOT EXISTS idx_fsu_hist_dev_meter_ts
          ON fsu_data_history(device_id, dev_id, meter_id, data_timestamp)`);
        await this.run(`CREATE INDEX IF NOT EXISTS idx_fsu_hist_device_ts
          ON fsu_data_history(device_id, data_timestamp)`);
        await this.run('COMMIT');
      } catch (err) {
        await this.run('ROLLBACK').catch(() => undefined);
        throw err;
      }
      console.log('[迁移] fsu_data_history 已创建（含 2 个索引）');
    } catch (error) {
      console.error('[迁移] 创建 fsu_data_history 失败，数据库结构未完成，服务将终止启动:', error);
      throw error;
    }
  }

  /**
   * 正式迁移：删除旧物模型遗留表 device_data（最终退出）
   *
   * device_data 属旧物模型（CTWING 物模型）时代的历史数据表。正式链路早已迁移为：
   *   实时 → devices.latest_meters ｜ 历史 → fsu_data_history ｜ 字典 → device_meters
   * 运行代码已**无任何读写方**（含设备删除链、租户删除链、每日清理任务均已移除依赖），
   * 仅剩本文件的历史 migration 会创建它——因此新库也走完整路径后在此自删，保证幂等。
   *
   * 实现（备份 → 事务 → DROP → 校验）：
   *   1) 表不存在 → 直接返回（全新库或已迁移过）
   *   2) 记录行数 + **整库备份**（备份失败即中止，绝不无备份 DROP）
   *   3) 事务内 DROP TABLE，任何一步失败整体 ROLLBACK
   *   4) DROP 后校验 sqlite_master 中确实不再存在该表
   *
   * 失败策略：**fail-fast** —— 任何一步失败都向上抛错，database.ready 随之 reject，
   * 启动入口 process.exit(1)，进程在监听端口 / 启动 MQTT 之前退出。
   *
   * 表中历史数据**不迁移**：属已废弃的旧物模型历史，经确认无需保留（有整库备份兜底）。
   */
  private async dropLegacyDeviceData(): Promise<void> {
    const table = await this.get(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'device_data'`
    );
    if (!table) return; // 全新库或已迁移过，无需处理

    const counted = await this.get(`SELECT COUNT(*) as count FROM device_data`);
    const rows = counted?.count || 0;

    // 幂等：新库不再创建该表，现存库中也已删除 → 稳态下每次启动到这里即 return。
    // 仅**旧版本数据库**（仍带 device_data）会走到备份 + DROP。
    // 另：若该表存在但为空（异常残留），不备份、静默删除，避免产生无意义的备份文件。
    if (rows > 0) {
      console.log(`[迁移] 检测到旧物模型遗留表 device_data（${rows} 行），准备删除（历史数据不迁移）...`);
      // 整库备份：失败即抛错中止，绝不进入 DROP
      this.backupDatabase('before-drop-device-data');
    }

    await this.run('BEGIN TRANSACTION');
    try {
      await this.run('DROP TABLE device_data');
      await this.run('COMMIT');
    } catch (err) {
      await this.run('ROLLBACK').catch(() => undefined);
      throw err;
    }

    // DROP 后校验：表必须确实已不存在
    const still = await this.get(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'device_data'`
    );
    if (still) {
      throw new Error('[迁移] device_data 删除后校验失败：sqlite_master 中仍存在该表');
    }

    if (rows > 0) {
      console.log(
        `[迁移] 已删除旧物模型遗留表 device_data（${rows} 行，未迁移历史数据）。` +
        `删除原因：正式链路为 devices.latest_meters + fsu_data_history + device_meters，运行代码已无依赖。`
      );
    }
  }

  /** devices 表中已废弃的历史列（旧物模型 17 个测量字段 + device_name 孤儿列） */
  private static readonly LEGACY_DEVICE_COLUMNS: string[] = [
    'door_state',
    'powerOutputVoltage', 'powerOutputCurrent',
    'inputVoltage', 'inputCurrent',
    'loopType', 'loadRate',
    'temperature', 'humidity', 'signal',
    'sinr', 'pci', 'ecl', 'cellId', 'powerStatus', 'errorCode', 'deviceTime',
    // 历史孤儿列：源码 schema 中从未定义，仅存在于老库，全库零数据
    'device_name',
  ];

  /**
   * 正式迁移：删除 devices 表中的历史遗留列（旧物模型 17 列 + 孤儿列 device_name）
   *
   * 这 18 列已无任何运行时代码引用（读写均为 0）。正式链路为：
   *   实时 devices.latest_meters ｜ 历史 fsu_data_history ｜ 字典 device_meters
   *
   * 实现（幂等 + 动态判断 + fail-fast）：
   *   1) 读 PRAGMA table_info(devices)，取**实际存在**的待删列（不假设 18 列全在）
   *   2) 一列都不存在 → 直接返回（新库 / 已迁移库；不备份、不打日志）
   *   3) 整库备份（失败即中止，绝不无备份 DROP）
   *   4) 事务内**逐列** ALTER TABLE devices DROP COLUMN（便于失败定位），
   *      任一列失败整体 ROLLBACK 并抛错
   *   5) 再次 PRAGMA table_info(devices) 校验待删列全部消失，否则抛错
   *
   * 失败策略：**fail-fast** —— 任一步失败向上抛错，database.ready reject，
   * 启动入口 process.exit(1)，进程在监听端口 / 启动 MQTT 之前退出。
   */
  private async dropLegacyDeviceColumns(): Promise<void> {
    const info = await this.query(`PRAGMA table_info(devices)`);
    const existing = new Set<string>(info.map((c: any) => String(c.name)));
    const toDrop = Database.LEGACY_DEVICE_COLUMNS.filter((c) => existing.has(c));
    if (toDrop.length === 0) return; // 全新库或已迁移过

    console.log(
      `[迁移] devices 表存在 ${toDrop.length} 个历史遗留列，准备删除: ${toDrop.join(', ')}`
    );

    // 整库备份：失败即抛错中止，绝不进入 DROP
    this.backupDatabase('before-drop-legacy-device-columns');

    await this.run('BEGIN TRANSACTION');
    try {
      // 逐列执行：便于失败时定位具体是哪一列
      for (const col of toDrop) {
        await this.run(`ALTER TABLE devices DROP COLUMN "${col}"`);
      }
      await this.run('COMMIT');
    } catch (err) {
      await this.run('ROLLBACK').catch(() => undefined);
      throw err;
    }

    // DROP 后校验：待删列必须全部消失
    const after = await this.query(`PRAGMA table_info(devices)`);
    const afterCols = new Set<string>(after.map((c: any) => String(c.name)));
    const remaining = toDrop.filter((c) => afterCols.has(c));
    if (remaining.length > 0) {
      throw new Error(`[迁移] devices 历史列删除后校验失败，仍存在: ${remaining.join(', ')}`);
    }

    console.log(
      `[迁移] 已删除 devices 历史遗留列 ${toDrop.length} 个（旧物模型测量字段 + device_name 孤儿列）`
    );
  }

  private async createIndexesAsync(): Promise<void> {
    const run = (sql: string, label: string): Promise<void> =>
      new Promise((resolve, reject) => {
        this.db.run(sql, (err) => {
          if (err) {
            console.error(`${label}失败:`, err.message);
            reject(new Error(`${label}失败: ${err.message}`));
          } else {
            resolve();
          }
        });
      });

    await run(`
      CREATE INDEX IF NOT EXISTS idx_devices_tenant_id
      ON devices(tenant_id)
    `, '设备tenant_id索引');

    // 设备按站点筛选（列表"未分配/各站点"过滤）与站点删除时解绑
    await run(`
      CREATE INDEX IF NOT EXISTS idx_devices_site_id
      ON devices(site_id)
    `, '设备site_id索引');

    // 站点按租户隔离查询
    await run(`
      CREATE INDEX IF NOT EXISTS idx_sites_tenant_id
      ON sites(tenant_id)
    `, '站点tenant_id索引');

    // 推送记录按租户查询
    await run(`
      CREATE INDEX IF NOT EXISTS idx_alarm_push_logs_tenant
      ON alarm_push_logs(tenant_id)
    `, '推送记录tenant索引');

    await run(`
      CREATE INDEX IF NOT EXISTS idx_alarms_device_id
      ON alarms(device_id)
    `, '告警device_id索引');

    await run(`
      CREATE INDEX IF NOT EXISTS idx_alarms_resolved
      ON alarms(resolved)
    `, '告警resolved索引');

    await run(`
      CREATE INDEX IF NOT EXISTS idx_alarms_created_at
      ON alarms(created_at DESC)
    `, '告警created_at索引');

    // 推送去重按 device_id+type 查最近成功记录，列表按时间倒序
    await run(`
      CREATE INDEX IF NOT EXISTS idx_alarm_push_logs_device_type
      ON alarm_push_logs(device_id, type)
    `, '推送记录device_type索引');

    await run(`
      CREATE INDEX IF NOT EXISTS idx_alarm_push_logs_created_at
      ON alarm_push_logs(created_at DESC)
    `, '推送记录created_at索引');

    // 厂家协议告警按 (device_id, serial_no) 做追溯查询，建索引避免全表扫描。
    // 该索引在 addAlarmProtocolColumns() 之后创建（列必须先存在）。
    await run(`
      CREATE INDEX IF NOT EXISTS idx_alarms_device_serial
      ON alarms(device_id, serial_no)
    `, '告警serial_no索引');

    // 未解决告警按 (device_id, type, value) 查找（唯一性规则），建覆盖索引
    await run(`
      CREATE INDEX IF NOT EXISTS idx_alarms_unresolved_key
      ON alarms(device_id, type, value)
      WHERE resolved = 0 AND value IS NOT NULL
    `, '告警未解决唯一键索引');
  }

  /**
   * 告警未解决唯一性：数据库层约束 + 存量重复识别
   *
   * 业务规则：同一设备(device_id) + 同一告警类型(type) + 同一测点(value)
   * 最多只能存在一条未解决(resolved=0)告警。serial_no / alarm_level 不参与唯一性。
   *
   * 约束组成：
   *   1) 触发器 trg_alarms_unresolved_unique_ins / _upd：无论存量是否已有重复行，
   *      都拒绝任何产生新的重复未解决记录的写入（直接 SQL 也会被拦截）。
   *      _upd 覆盖把已解决改回未解决，以及修改 device_id/type/value 造成的新重复。
   *   2) 部分唯一索引 ux_alarms_unresolved_key：仅当存量**不存在**重复组时创建。
   *      存量已有重复时**不创建**（CREATE UNIQUE INDEX 会因重复失败），
   *      也**不修改/删除/关闭**任何历史记录；由触发器继续保护新写入，
   *      并在启动日志中列出重复组供人工确认后清理（方案见 README）。
   *
   * 升级安全：触发器必须 DROP 后 CREATE（CREATE TRIGGER IF NOT EXISTS 不会替换
   * 已存在的同名旧定义）；DROP/CREATE 在启动迁移阶段的事务内完成，任一失败整体回滚并
   * 抛错（fail-fast），不会带病启动。
   */
  private async ensureAlarmUnresolvedUniqueness(): Promise<void> {
    // 1) 重建触发器（旧定义必须被替换，不能使用 IF NOT EXISTS）：
    //    - ins：新增未解决记录时做三字段重复检查；
    //    - upd：把已解决改回未解决，或修改 device_id/type/value 引入重复时均拒绝，
    //      且不阻止「未解决记录改 resolved=1」或普通字段更新。
    await this.run('BEGIN TRANSACTION');
    try {
      await this.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins');
      await this.run(`
        CREATE TRIGGER trg_alarms_unresolved_unique_ins
        BEFORE INSERT ON alarms
        WHEN NEW.resolved = 0 AND NEW.value IS NOT NULL
        BEGIN
          SELECT RAISE(ABORT, 'UNRESOLVED_ALARM_ALREADY_EXISTS')
          WHERE EXISTS (
            SELECT 1 FROM alarms
            WHERE device_id = NEW.device_id
              AND type = NEW.type
              AND value = NEW.value
              AND resolved = 0
          );
        END
      `);
      await this.run('DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_upd');
      await this.run(`
        CREATE TRIGGER trg_alarms_unresolved_unique_upd
        BEFORE UPDATE OF resolved, device_id, type, value ON alarms
        WHEN NEW.resolved = 0 AND NEW.value IS NOT NULL
          AND (
            OLD.resolved <> 0
            OR OLD.device_id IS NOT NEW.device_id
            OR OLD.type IS NOT NEW.type
            OR OLD.value IS NOT NEW.value
          )
        BEGIN
          SELECT RAISE(ABORT, 'UNRESOLVED_ALARM_ALREADY_EXISTS')
          WHERE EXISTS (
            SELECT 1 FROM alarms
            WHERE device_id = NEW.device_id
              AND type = NEW.type
              AND value = NEW.value
              AND resolved = 0
              AND id <> NEW.id
          );
        END
      `);
      await this.run('COMMIT');
    } catch (err) {
      await this.run('ROLLBACK').catch(() => undefined);
      throw err;
    }

    // 2) 只读识别存量重复未解决组（不改动任何行）
    const dupGroups = await this.query(
      `SELECT device_id, type, value, COUNT(*) AS count, GROUP_CONCAT(id) AS ids
         FROM alarms
        WHERE resolved = 0 AND value IS NOT NULL
        GROUP BY device_id, type, value
       HAVING COUNT(*) > 1
        ORDER BY count DESC, device_id, type, value`
    );

    // 3) 对账部分唯一索引 ux_alarms_unresolved_key：
    //    - 定义与三字段规则完全一致 → 保留（存量无重复时即可提供唯一约束）；
    //    - 存在同名但定义不同的旧索引 → 删除（避免错误索引继续存在）；
    //    - 存量**无**重复 → 按正确定义创建；
    //    - 存量**有**重复 → 不创建唯一索引（避免 CREATE UNIQUE INDEX 失败），
    //      继续由触发器保护新写入。
    //    读取 / DROP / CREATE 在同一事务内，失败整体回滚，不会留下半完成状态。
    await this.run('BEGIN TRANSACTION');
    try {
      const existingIndex = await this.get(
        `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'ux_alarms_unresolved_key'`
      );
      let needsCreate = dupGroups.length === 0;
      if (existingIndex) {
        const normalize = (sql: string) => String(sql || '')
          .replace(/\s+/g, ' ')
          .replace(/IF NOT EXISTS\s+/i, '')
          .trim()
          .toLowerCase();
        const desired = normalize(`
          CREATE UNIQUE INDEX ux_alarms_unresolved_key
          ON alarms(device_id, type, value)
          WHERE resolved = 0 AND value IS NOT NULL
        `);
        if (normalize(existingIndex.sql) !== desired) {
          // 同名但定义不同的旧索引：无论是否存在存量重复都应清理，防止错误约束残留
          await this.run('DROP INDEX IF EXISTS ux_alarms_unresolved_key');
          needsCreate = dupGroups.length === 0;
        } else {
          // 定义已经正确：无需重复创建
          needsCreate = false;
        }
      }
      if (needsCreate) {
        await this.run(`
          CREATE UNIQUE INDEX IF NOT EXISTS ux_alarms_unresolved_key
          ON alarms(device_id, type, value)
          WHERE resolved = 0 AND value IS NOT NULL
        `);
      }
      await this.run('COMMIT');
    } catch (err) {
      await this.run('ROLLBACK').catch(() => undefined);
      throw err;
    }

    if (dupGroups.length > 0) {
      const extraRows = dupGroups.reduce((n: number, g: any) => n + (Number(g.count) - 1), 0);
      console.warn(
        `[迁移] 检测到存量重复未解决告警: ${dupGroups.length} 组（多余记录 ${extraRows} 条）。` +
        '不会自动删除、关闭或修改任何历史记录（不随机选择、不批量关闭）。'
      );
      for (const g of dupGroups.slice(0, 20)) {
        console.warn(
          `[迁移] 存量重复组: device_id=${g.device_id}, type=${g.type}, value=${g.value}, ` +
          `count=${g.count}, ids=${g.ids}`
        );
      }
      if (dupGroups.length > 20) {
        console.warn(`[迁移] 其余 ${dupGroups.length - 20} 组未逐条打印，请使用重复检测 SQL 查看完整清单`);
      }
      console.warn(
        '[迁移] 因存量重复未创建部分唯一索引 ux_alarms_unresolved_key；' +
        '新写入仍由触发器 trg_alarms_unresolved_unique_ins/_upd 与事务保护。' +
        '存量处理方式见 README「存量重复未解决告警的处理方式」，须经人工确认后执行。'
      );
      return;
    }
    console.log(
      '[迁移] 告警未解决唯一约束已就绪: ux_alarms_unresolved_key + ' +
      'trg_alarms_unresolved_unique_ins/_upd（device_id + type + value, resolved=0）'
    );
  }

  // ============================================================
  // 底层直通实现（不排队、不检查上下文）—— 仅供 _dispatch 与迁移调用
  // ============================================================

  private _query(sql: string, params: any[]): Promise<any[]> {
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      });
    });
  }

  private _get(sql: string, params: any[]): Promise<any> {
    return new Promise((resolve, reject) => {
      this.db.get(sql, params, (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
  }

  private _run(sql: string, params: any[]): Promise<sqlite3.RunResult> {
    return new Promise((resolve, reject) => {
      this.db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve(this);
      });
    });
  }

  // ============================================================
  // 状态 / 上下文 / 队列
  // ============================================================

  /** 连接生命周期检查（迁移上下文同样受限，不可绕过） */
  private assertConnUsable(): void {
    if (this.state === 'closed') {
      throw new Error('[DB] 数据库连接已关闭，拒绝执行数据库操作');
    }
    if (this.state === 'closing') {
      throw new Error('[DB] 数据库正在关闭，拒绝接受新的数据库操作');
    }
    if (this.state === 'broken') {
      throw new Error('[DB] 数据库连接处于不可恢复状态（ROLLBACK 失败），需重启服务');
    }
  }

  /** 业务可用性检查：连接状态 + 初始化状态 */
  private assertBusinessUsable(): void {
    this.assertConnUsable();
    if (this.initState === 'failed') {
      const detail = (this.initError as any)?.message || String(this.initError ?? '');
      throw new Error(`[DB] 数据库初始化失败，拒绝业务操作${detail ? `：${detail}` : ''}`);
    }
    if (this.initState === 'pending') {
      throw new Error('[DB] 数据库尚未初始化完成（database.ready 未 resolve），拒绝业务操作');
    }
  }

  private currentCtx(): DbContext | undefined {
    return this.ctx.getStore();
  }

  /** 事务上下文且仍然有效 */
  private activeTx(): TxContext | null {
    const c = this.currentCtx();
    return c && c.kind === 'transaction' && c.active ? c : null;
  }

  /** 迁移上下文且仍然有效 */
  private activeMigration(): MigrationContext | null {
    const c = this.currentCtx();
    return c && c.kind === 'migration' && c.active ? c : null;
  }

  /** 失效上下文（事务/迁移已结束）→ 拒绝，绝不重新入队 */
  private assertNoStaleContext(sql: string): void {
    const c = this.currentCtx();
    if (c && !c.active) {
      const kind = c.kind === 'transaction' ? `事务 id=${c.id} label=${c.label}` : '迁移';
      throw new Error(
        `[DB] ${kind} 已结束，但仍有异步任务尝试执行数据库操作：` +
        `"${String(sql).slice(0, 80)}"。事务内不得创建未 await 的数据库调用。`
      );
    }
  }

  /**
   * 统一分派：判断本次调用属于「迁移内 / 事务内 / 事务外」。
   *
   * - 迁移内：绕过业务队列与 ready 检查，但仍检查连接状态
   * - 事务内：直通（不排队）
   * - 事务外：入队，执行前再次检查连接与可用性
   * - 失效上下文：拒绝（**以 rejected Promise 形式**，不得同步抛错）
   *
   * ⚠️ 必须是 `async`：内部所有检查（含 assertNoStaleContext）抛出的同步异常
   * 会被自动转换为 rejected Promise，保证 run/query/get 的调用方
   * 无论用 `await`/try-catch 还是 `.catch()` 都能捕获，
   * 不会因遗留异步任务触发未捕获异常而打崩 Node 进程。
   */
  private async dispatch<T>(sql: string, op: () => Promise<T>): Promise<T> {
    if (this.activeMigration()) {
      this.assertConnUsable();            // 迁移不可绕过连接状态
      return op();
    }

    const tx = this.activeTx();
    if (tx) {
      tx.ops += 1;
      return op();
    }

    // 失效上下文 → 拒绝（不得重新入队）
    this.assertNoStaleContext(sql);
    // 业务上下文：检查连接 + 初始化状态
    this.assertBusinessUsable();

    return this.enqueue(() => op());
  }

  /**
   * 全局串行队列
   *
   * 任务执行前**再次**检查状态 —— 覆盖「排队期间进入 closed/broken
   * 或初始化失败」的竞态。
   *
   * 关键：**close 之前已接受的任务必须允许执行完毕**。
   * 入队时记录 `acceptedBeforeClosing`，执行时：
   *   - close 前已接受 → 只检查 closed / broken / 初始化状态，**不检查 closing**
   *   - close 后新入队（理论不可达，调用方已在 dispatch 拦截）→ 完整检查
   * 队列串行语义不变：所有任务仍按入队顺序依次执行。
   *
   * 注意：close 自己不入此检查（见 close 实现）。
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    // ★ 入队时快照：本次任务是否在 close 之前被接受
    const acceptedBeforeClosing = this.state === 'open';

    this.stats.queued += 1;
    if (this.stats.queued > this.stats.maxQueued) this.stats.maxQueued = this.stats.queued;
    const queuedAt = Date.now();

    const guarded = async (): Promise<T> => {
      this.stats.queued -= 1;
      const waited = Date.now() - queuedAt;
      if (waited > this.stats.maxQueueWaitMs) this.stats.maxQueueWaitMs = waited;

      if (acceptedBeforeClosing) {
        // close 前已接受：closing 不阻止执行，但 broken/closed/初始化失败仍然拒绝
        this.assertStateForAcceptedTask();
      } else {
        // close 后新任务：（正常路径已在 dispatch 拦截，这里兜底）
        this.assertBusinessUsable();
      }
      return task();
    };

    const next = this.opQueue.then(guarded, guarded);
    this.opQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * 对「close 之前已接受」的任务做执行前检查。
   *
   * 与 assertBusinessUsable 的唯一区别：**不拒绝 closing**（关闭是后发生的，
   * 不能追溯性作废已接受的工作），但仍拒绝 closed / broken / 初始化未就绪。
   */
  private assertStateForAcceptedTask(): void {
    if (this.state === 'closed') {
      throw new Error('[DB] 数据库连接已关闭，拒绝执行数据库操作');
    }
    if (this.state === 'broken') {
      throw new Error('[DB] 数据库连接处于不可恢复状态（ROLLBACK 失败），需重启服务');
    }
    if (this.initState === 'failed') {
      const detail = (this.initError as any)?.message || String(this.initError ?? '');
      throw new Error(`[DB] 数据库初始化失败，拒绝业务操作${detail ? `：${detail}` : ''}`);
    }
    if (this.initState === 'pending') {
      throw new Error('[DB] 数据库尚未初始化完成（database.ready 未 resolve），拒绝业务操作');
    }
  }

  // ============================================================
  // 公开数据库操作（签名与返回值保持不变）
  // ============================================================

  query(sql: string, params: any[] = []): Promise<any[]> {
    return this.dispatch(sql, () => this._query(sql, params));
  }

  get(sql: string, params: any[] = []): Promise<any> {
    return this.dispatch(sql, () => this._get(sql, params));
  }

  run(sql: string, params: any[] = []): Promise<sqlite3.RunResult> {
    return this.dispatch(sql, () => this._run(sql, params));
  }

  // ============================================================
  // 事务
  // ============================================================

  /**
   * 在全局队列中独占执行一个事务
   *
   * 锁覆盖完整生命周期：BEGIN → callback 全部 SQL → COMMIT / ROLLBACK。
   * 事务内的 run/query/get 通过 AsyncLocalStorage 直通，不会再次入队（无死锁）。
   *
   * 错误处理：
   *   - BEGIN 失败        → 不回滚（此时没有活动事务），原样抛出
   *   - callback 失败     → 回滚后抛出原始错误
   *   - COMMIT 失败       → 事务仍处于打开状态（SQLite 语义），必须回滚后抛出
   *   - ROLLBACK 失败     → 连接标记 broken，同时记录原始错误与回滚错误
   */
  async transaction<T>(fn: () => Promise<T>, label = 'transaction'): Promise<T> {
    if (this.activeMigration()) {
      throw new Error(`[DB][${label}] 迁移期间禁止开启业务事务`);
    }
    if (this.activeTx()) {
      const parent = this.activeTx()!;
      throw new Error(
        `[DB][${label}] 禁止嵌套事务：当前已在事务 id=${parent.id} label=${parent.label} 内`
      );
    }
    this.assertNoStaleContext(`transaction(${label})`);
    this.assertBusinessUsable();

    return this.enqueue(async () => {
      // 排队期间状态可能变化，BEGIN 前再次确认
      this.assertBusinessUsable();

      const tx: TxContext = {
        kind: 'transaction',
        id: `tx-${++this.txSeq}`,
        label,
        active: true,
        startedAt: Date.now(),
        ops: 0,
      };

      // 整个事务（成功或失败）都统计实际耗时并输出慢事务日志。
      // 不输出任何 SQL / 参数，避免泄露业务数据。
      let txSettled = false;
      const recordTxDuration = (outcome: string): void => {
        if (txSettled) return;
        txSettled = true;
        const ms = Date.now() - tx.startedAt;
        if (ms > this.stats.maxTxMs) this.stats.maxTxMs = ms;
        if (ms >= this.slowTxThresholdMs) {
          console.warn(
            `[DB][慢事务] label=${tx.label} id=${tx.id} ops=${tx.ops} ` +
            `耗时=${ms}ms 结果=${outcome}`
          );
        }
      };

      // ---- BEGIN ----
      try {
        await this._run('BEGIN TRANSACTION', []);
      } catch (beginErr: any) {
        tx.active = false;
        recordTxDuration('begin_failed');
        console.error(
          `[DB][${label}] BEGIN 失败（不执行 ROLLBACK，因为事务未开始） id=${tx.id}:`,
          beginErr?.message || beginErr
        );
        throw beginErr;
      }

      // ---- callback ----
      let result: T;
      try {
        result = await this.ctx.run(tx, () => fn());
      } catch (fnErr: any) {
        tx.active = false;
        recordTxDuration('callback_failed');
        await this.rollbackOrBreak(tx, fnErr, 'callback');
        throw fnErr;
      }

      // ---- COMMIT ----
      try {
        await this._run('COMMIT', []);
        tx.active = false;
        recordTxDuration('committed');
        return result;
      } catch (commitErr: any) {
        tx.active = false;
        recordTxDuration('commit_failed');
        console.error(
          `[DB][${label}] COMMIT 失败（事务仍打开，尝试回滚） id=${tx.id} ops=${tx.ops}:`,
          commitErr?.message || commitErr
        );
        await this.rollbackOrBreak(tx, commitErr, 'commit');
        throw commitErr;
      }
    });
  }

  /**
   * 尝试 ROLLBACK；失败则把连接标记为 broken（fail-fast）。
   *
   * 必须同时保留原始错误与回滚错误，绝不静默吞掉。
   * 注意：不宣称「COMMIT 失败 = 数据未提交」—— 最终状态以回滚结果为准。
   */
  private async rollbackOrBreak(tx: TxContext, originalErr: unknown, phase: string): Promise<void> {
    try {
      await this._run('ROLLBACK', []);
    } catch (rollbackErr: any) {
      this.state = 'broken';
      console.error(
        `[DB][${tx.label}] ROLLBACK 失败，连接已标记不可用（需重启服务）\n` +
        `  阶段     : ${phase}\n` +
        `  事务     : id=${tx.id} ops=${tx.ops} 耗时=${Date.now() - tx.startedAt}ms\n` +
        `  原始错误 : ${(originalErr as any)?.message || originalErr}\n` +
        `  回滚错误 : ${rollbackErr?.message || rollbackErr}`
      );
    }
  }

  // ============================================================
  // 关闭
  // ============================================================

  /**
   * 关闭连接
   *
   * - 幂等：closed/closing 时返回同一个 Promise
   * - 排队屏障：排在所有**已接受**的操作之后
   * - 调用后拒绝新操作（state='closing'）
   * - broken 状态仍允许关闭（跳过业务健康检查）
   * - 事务内部禁止调用（否则会等待自己而死锁）
   */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;

    if (this.activeTx()) {
      throw new Error('[DB] 禁止在事务内部关闭数据库连接（会死锁）');
    }
    if (this.activeMigration()) {
      throw new Error('[DB] 禁止在迁移过程中关闭数据库连接');
    }

    this.state = 'closing';

    const doClose = (): Promise<void> =>
      new Promise((resolve, reject) => {
        this.db.close((err) => {
          if (err) {
            this.state = 'broken';
            reject(err);
          } else {
            this.state = 'closed';
            console.log('数据库连接已关闭');
            resolve();
          }
        });
      });

    // 注意：这里**不**调用 assertBusinessUsable —— close 不受 broken/ready 阻挡，
    // 但排在队列末尾，保证之前已接受的任务先执行完。
    const next = this.opQueue.then(doClose, doClose);
    this.opQueue = next.then(() => undefined, () => undefined);
    this.closePromise = next;
    return next;
  }

  /** 调度统计快照（诊断 / 测试用；不参与调度逻辑） */
  getStats(): {
    initState: InitState; state: DbState;
    queued: number; maxQueued: number; maxQueueWaitMs: number; maxTxMs: number;
  } {
    return { initState: this.initState, state: this.state, ...this.stats };
  }
}

export default Database.getInstance();