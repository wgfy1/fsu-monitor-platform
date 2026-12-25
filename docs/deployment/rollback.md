# 功能 004 数据库 Schema 兼容性回滚说明（人工回滚）

> 适用对象：生产环境（应用目录 `/opt/fsu-platform`，容器 `fsu-backend`，宿主机数据库 `/data/fsu-data/fsu.db`，容器内挂载 `/app/data/fsu.db`）。
>
> 本文说明在**功能 004（告警唯一性约束与整组消除）**部署后，需要回滚到旧版本（旧代码，如 `477fb31`）时，如何在不恢复旧数据库备份、不丢失新版运行期间新数据的前提下，安全恢复旧版本的数据库兼容性。

## 0. 核心原则（务必先读）

- **恢复旧版代码 ≠ 恢复旧数据库结构。** 功能 004 的启动迁移会在当前数据库中创建：
  - `trg_alarms_unresolved_unique_ins`（INSERT 触发器）
  - `trg_alarms_unresolved_unique_upd`（UPDATE 触发器）
  - `ux_alarms_unresolved_key`（部分唯一索引，仅当存量无重复未解决告警时创建）
  - `idx_alarms_unresolved_key`（普通查询索引，可保留）
- 旧版代码（按 `serial_no` 查重、直接 INSERT）在**同 `device_id + type + value` 已存在未解决告警但 `serial_no` 不同**时，会被新触发器（或唯一索引）以 `UNRESOLVED_ALARM_ALREADY_EXISTS` / `UNIQUE constraint failed` 拒绝，协议层返回 `-1`（失败）。
- **数据库 schema 补偿必须先于旧版容器启动**，且补偿成功并验证通过后，才允许恢复/启动旧版容器。
- **不得用旧数据库备份覆盖当前数据库**（会丢失新版运行期间新增的告警和业务数据）。部署前备份（`/data/fsu-data/deploy-backups/fsu.db.pre-deploy-*`）仅作为灾难兜底，不作为常规回滚手段。
- **不得删除或修改任何 `alarms` 记录**；不删除历史重复告警；不修改其他表结构或其他索引。
- 本流程与 `ops/deploy.sh` 自动回滚中的数据库补偿逻辑**完全一致**（同一份 SQL、同样的验证与失败停止条件）。
- **是否执行数据库补偿取决于回滚目标旧代码是否包含功能004**（见第 4.1 节）：旧代码不含功能004 → 必须执行补偿；旧代码包含功能004 → 不得删除其需要的 004 对象；无法可靠判断 → fail-closed 停止。
- **人工回滚须经授权负责人批准**（见第 1 节审批要求），未经批准不得执行；平台不自动实现审批流程。

## 1. 什么情况下需要人工回滚

> ⚠️ **审批要求（必须先执行）**：人工回滚必须先经过授权负责人批准，**未经批准不得执行人工回滚**。执行前请记录以下信息留档：审批人、审批时间、回滚目标版本、回滚原因。本文档只规定操作步骤，平台**不提供**自动审批流程或审批接口，审批由人工在操作前完成并留档。

- 新版部署失败，`ops/deploy.sh` 自动回滚也失败/中止（例如数据库补偿失败、旧代码版本无法判定，脚本输出 `[数据库补偿失败]`、`[回滚] 失败 —— 请人工处理，保留现场`），需要人工接手。
- 新版部署成功并运行了一段时间，业务方确认需要回退到旧版本。
- 新版启动后出现异常，且不能通过继续使用新版解决（注意：仅回滚镜像/代码而不做数据库补偿，会导致旧版告警写入失败；若旧版本本身已包含功能004则不需补偿，见 4.1）。

自动回滚已覆盖「部署失败且新版容器可能已执行 migration」的场景（见 `ops/deploy.sh` 中 `rollback_container()` / `detect_rollback_target_feature004()` / `rollback_db_schema_compat()` / `stop_backend_for_rollback()`）。只要自动回滚成功（输出 `[回滚] 完全成功。`），无需再执行本文人工步骤。

> ⚠️ 人工回滚与自动回滚顺序一致：**确认当前状态 → 判断旧代码版本 → 停止新版容器并确认停止 → 执行数据库补偿（仅当旧代码不含功能004）→ 验证补偿 → 恢复旧镜像标签与旧代码 → 启动旧版 → 检查健康**。数据库补偿失败或旧代码版本无法判定时，**禁止恢复镜像/代码并启动旧版**。

## 2. 回滚前确认当前版本、镜像和数据库挂载

以下均为**只读**命令：

```bash
# 当前容器状态与镜像
docker ps --filter name=fsu-backend
docker inspect fsu-backend --format '{{.Image}} {{.Config.Image}}'

# 挂载与环境变量
docker inspect fsu-backend --format '{{json .Mounts}}'
docker inspect fsu-backend --format '{{json .Config.Env}}'
# 期望：/app/data -> /data/fsu-data；NODE_ENV=production；DB_PATH=/app/data/fsu.db；
#       FSU_DATA_SOURCE=/data/fsu-data；FSU_ALLOW_LOCAL_DATA_DIR 为空

# 数据目录与数据库文件
df -h /data/fsu-data
ls -lah /data/fsu-data/fsu.db
ls -lah /data/fsu-data/deploy-backups

# 确认存在旧的部署前数据库备份（仅作灾难兜底，不用于常规回滚）
ls -lt /data/fsu-data/deploy-backups/fsu.db.pre-deploy-* | head
```

确认旧镜像仍存在（自动回滚使用的 `OLD_IMAGE_ID` 或部署时产生的回滚标签）：

```bash
docker image ls | grep -E 'fsu-platform-backend|fsu-backend'
```

## 3. 对当前数据库做 SQLite 在线备份

**先备份当前数据库**（不是回滚到旧备份），用于人工操作失败时回溯。使用 Python 标准库 `sqlite3` 的在线 backup API（生产环境没有 sqlite3 CLI）：

```bash
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="/data/fsu-data/deploy-backups/fsu.db.before-manual-rollback-${STAMP}"
python3 - "$BACKUP" /data/fsu-data/fsu.db <<'PY'
import sqlite3, sys, os
dst_path, src_path = sys.argv[1], sys.argv[2]
src = sqlite3.connect(src_path, timeout=30)
try:
    dst = sqlite3.connect(dst_path, timeout=30)
    try:
        src.backup(dst)
        r = dst.execute("PRAGMA integrity_check").fetchone()[0]
        if r != "ok":
            raise SystemExit("备份完整性检查失败: " + str(r))
        n = dst.execute("SELECT COUNT(*) FROM alarms").fetchone()[0]
        print("backup ok, alarms rows:", n)
    finally:
        dst.close()
finally:
    src.close()
if not os.path.isfile(dst_path) or os.path.getsize(dst_path) == 0:
    raise SystemExit("备份文件不存在或为空")
PY
```

## 4. 停止新版容器并确认停止

```bash
FSU_DATA_DIR=/data/fsu-data docker compose --env-file /opt/fsu-platform/frontend/.env \
  -f /opt/fsu-platform/docker-compose.yml stop backend

docker inspect fsu-backend --format '{{.State.Running}}'
# 必须输出 false
```

> 必须带 `FSU_DATA_DIR=/data/fsu-data`：`docker-compose.yml` 对 `${FSU_DATA_DIR:?...}` 做强制插值（与 `ops/deploy.sh` 中 `export FSU_DATA_DIR="$PROD_DATA_DIR"` 一致），未设置时 Compose 直接报错。

确认无其他进程占用数据库（可选，使用 Python 尝试获取写锁；会立即释放）：

```bash
python3 - /data/fsu-data/fsu.db <<'PY'
import sqlite3, sys
con = sqlite3.connect(sys.argv[1], timeout=5, isolation_level=None)
try:
    con.execute("PRAGMA busy_timeout=5000")
    con.execute("BEGIN IMMEDIATE")
    con.execute("ROLLBACK")
    print("database writable, no other writer")
finally:
    con.close()
PY
```

如果 `docker inspect` 仍显示 `Running=true`，或无法取得写锁，**停止，不要继续**。

### 4.1 判断回滚目标旧代码是否包含功能004（决定是否执行第 5 节补偿）

必须在**停止新版容器之后、执行第 5 节补偿之前**，根据部署前代码备份（`/data/fsu-data/deploy-backups/code.pre-deploy-<本次STAMP>.tar.gz`，`STAMP` 从部署日志/输出确认，不要猜测）判断旧代码是否包含功能004迁移实现。`ops/deploy.sh` 自动回滚使用同一判断（`detect_rollback_target_feature004()`，**fail-closed**）。

只读检查（与自动检测 `detect_rollback_target_feature004()` 使用相同的安全校验；**任何无法确认的情况输出 `unknown: 原因` 并以非零退出码退出**）：

```bash
python3 - /data/fsu-data/deploy-backups/code.pre-deploy-<本次STAMP>.tar.gz <<'PY'
import re, sys, tarfile, os

backup = sys.argv[1]
MARKERS = ("ensureAlarmUnresolvedUniqueness", "trg_alarms_unresolved_unique_ins",
           "trg_alarms_unresolved_unique_upd", "ux_alarms_unresolved_key")

def unknown(msg):
    print("unknown: " + msg)
    raise SystemExit(2)

def has_feature(text):
    return any(k in text for k in MARKERS)

if not os.path.isfile(backup) or os.path.islink(backup):
    unknown("旧代码备份不存在或不是普通文件: %s" % backup)

try:
    tf = tarfile.open(backup, "r:gz")
except Exception as e:
    unknown("无法打开旧代码备份归档: %s" % e)

try:
    members = tf.getmembers()
except Exception as e:
    unknown("无法读取旧代码备份成员列表: %s" % e)

db = None
ts = []
seen = set()
for m in members:
    name = m.name
    while name.startswith("./"):
        name = name[2:]
    if name in ("", "."):
        continue
    parts = name.split("/")
    if name.startswith("/") or any(p in ("", ".", "..") for p in parts):
        unknown("旧代码备份包含非法路径: %r" % m.name)
    if name in seen:
        unknown("旧代码备份包含重复路径: %r" % name)
    seen.add(name)
    if not (m.isdir() or m.isfile()):
        unknown("旧代码备份包含非普通文件成员: %r" % m.name)
    if name == "backend/src/models/database.ts":
        db = m
    if name.startswith("backend/src/") and name.endswith(".ts"):
        ts.append((name, m))

if db is None:
    unknown("旧代码备份中未找到 backend/src/models/database.ts")
if not db.isfile() or db.issym() or db.islnk():
    unknown("backend/src/models/database.ts 不是普通文件")
if not ts:
    unknown("旧代码备份中没有 backend/src 下的 TypeScript 源文件")

try:
    f = tf.extractfile(db)
    if f is None:
        raise IOError("extractfile returned None")
    text = f.read(20 * 1024 * 1024).decode("utf-8")
except Exception as e:
    unknown("无法读取/解码 backend/src/models/database.ts: %s" % e)

if not (re.search(r"\bclass\s+Database\b", text)
        and re.search(r"\binitTablesAsync\s*\(", text)
        and re.search(r"\bcreateIndexesAsync\s*\(", text)):
    unknown("database.ts 结构与已知模块不符（无法可靠判定版本）")

if has_feature(text):
    print("has: 旧代码 backend/src/models/database.ts 包含功能004迁移实现或对象名称")
    raise SystemExit(0)

for name, m in ts:
    if name == "backend/src/models/database.ts":
        continue
    if not m.isfile() or m.issym() or m.islnk():
        unknown("旧代码备份成员 %s 不是普通文件" % name)
    try:
        f = tf.extractfile(m)
        if f is None:
            raise IOError("extractfile returned None")
        t = f.read(20 * 1024 * 1024).decode("utf-8")
    except Exception as e:
        unknown("无法读取/解码旧代码源文件 %s: %s" % (name, e))
    if has_feature(t):
        print("has: 旧代码源文件 %s 包含功能004迁移实现或对象名称" % name)
        raise SystemExit(0)

print("no: 旧代码 backend/src 源文件不含功能004迁移实现或对象名称")
PY
```

判断标准与后续动作：

| 输出 | 含义 | 动作 |
|---|---|---|
| `no: 旧代码不含功能004` | 旧版本 `477fb31` 等（无功能004迁移） | **必须执行第 5 节数据库补偿** |
| `has: 旧代码包含功能004` | 回滚目标是已含功能004的版本 | **不得执行第 5 节补偿**（保留两个触发器与唯一索引，旧版仍需要）；跳过第 5 节，直接进入第 6 节只读核验后执行第 7、8 节 |
| `unknown: ...`（脚本以非零退出码退出，如备份缺失/损坏/非法路径/重复路径/非普通文件成员/结构不符/读取或解码异常）或脚本异常 | 无法可靠判断旧代码版本 | **fail-closed：立即停止**，不执行补偿、不恢复镜像/代码、不启动旧版，按第 9 节保留现场并上报 |

> 不得用 `grep` 对当前运行目录（新版代码）判断旧版本；必须以部署前代码备份为准。自动回滚失败时脚本已按同一规则输出 `[回滚-目标版本检测]` 日志，可直接查看。

## 5. 执行与自动回滚完全一致的数据库补偿

**仅在 4.1 输出 `no: 旧代码不含功能004` 且 4 节已确认新版容器停止后执行本节。**（若 4.1 为 `has` 则跳过本节；为 `unknown` 则停止。）

补偿只删除功能 004 新增的两个触发器和部分唯一索引；**保留 `idx_alarms_unresolved_key`**；不修改任何告警数据。使用单个 SQLite 事务（`BEGIN IMMEDIATE`），任一失败自动 `ROLLBACK`：

```bash
python3 - /data/fsu-data/fsu.db <<'PY'
import sqlite3, sys

db_path = sys.argv[1]
TRIGGERS = ("trg_alarms_unresolved_unique_ins", "trg_alarms_unresolved_unique_upd")
UNIQUE_INDEX = "ux_alarms_unresolved_key"

def fail(msg):
    print("[DB补偿失败] " + msg, file=sys.stderr)
    raise SystemExit(1)

con = None
try:
    try:
        con = sqlite3.connect(db_path, timeout=30, isolation_level=None)
        con.execute("PRAGMA busy_timeout=30000")
    except Exception as e:
        fail("无法打开数据库：%s" % e)

    try:
        before_count = int(con.execute("SELECT COUNT(*) FROM alarms").fetchone()[0])
    except Exception as e:
        fail("无法读取 alarms 行数（表结构异常？）：%s" % e)

    # BEGIN IMMEDIATE 获取写锁：若仍有其他进程占用写锁，会在 busy_timeout 后失败
    try:
        con.execute("BEGIN IMMEDIATE")
    except Exception as e:
        fail("无法取得数据库写锁（可能有其他进程正在写库）：%s" % e)

    try:
        con.execute("DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins")
        con.execute("DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_upd")
        con.execute("DROP INDEX IF EXISTS ux_alarms_unresolved_key")
        con.execute("COMMIT")
    except Exception as e:
        try:
            con.execute("ROLLBACK")
        except Exception:
            pass
        fail("补偿事务失败已回滚：%s" % e)

    try:
        remaining = [r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (?, ?)",
            TRIGGERS).fetchall()]
        if remaining:
            fail("补偿后触发器仍然存在：%s" % remaining)
        idx_row = con.execute(
            "SELECT name FROM sqlite_master WHERE type='index' AND name=?",
            (UNIQUE_INDEX,)).fetchone()
        if idx_row:
            fail("补偿后唯一索引仍然存在：%s" % UNIQUE_INDEX)
        ic_row = con.execute("PRAGMA integrity_check").fetchone()
        if not ic_row or ic_row[0] != "ok":
            fail("integrity_check 未通过：%s" % (ic_row[0] if ic_row else "no result"))
        after_count = int(con.execute("SELECT COUNT(*) FROM alarms").fetchone()[0])
        if after_count != before_count:
            fail("alarms 行数发生变化：before=%d after=%d" % (before_count, after_count))
        print("[DB补偿] 功能004 schema 补偿成功：已删除两个触发器与唯一索引（若存在）；"
              "alarms 行数 %d 不变；integrity_check=ok" % after_count)
    except SystemExit:
        raise
    except Exception as e:
        fail("补偿后验证异常：%s" % e)
finally:
    if con is not None:
        con.close()
PY
```

等价 SQL（供审阅核对，实际执行以上 Python 事务脚本）：

```sql
BEGIN IMMEDIATE;
DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_ins;
DROP TRIGGER IF EXISTS trg_alarms_unresolved_unique_upd;
DROP INDEX IF EXISTS ux_alarms_unresolved_key;
COMMIT;
```

## 6. 验证补偿结果

```bash
python3 - /data/fsu-data/fsu.db <<'PY'
import sqlite3, sys
con = sqlite3.connect("file:%s?mode=ro" % sys.argv[1], uri=True, timeout=30)
try:
    print("triggers:", con.execute(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN "
        "('trg_alarms_unresolved_unique_ins','trg_alarms_unresolved_unique_upd')").fetchall())
    print("unique index:", con.execute(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='ux_alarms_unresolved_key'").fetchall())
    print("ordinary index:", con.execute(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_alarms_unresolved_key'").fetchall())
    print("integrity_check:", con.execute("PRAGMA integrity_check").fetchone()[0])
    print("alarms rows:", con.execute("SELECT COUNT(*) FROM alarms").fetchone()[0])
finally:
    con.close()
PY
```

必须满足：

- 执行了第 5 节补偿时：`triggers` 为 `[]`，`unique index` 为 `[]`；
- 未执行第 5 节补偿（4.1 判定旧代码为 `has`）时：两个触发器/唯一索引保留，与旧版预期一致（只读确认，不修改）；
- `integrity_check` 为 `ok`；
- `alarms rows` 与步骤 3 备份时记录的数值一致；
- `ordinary index` 可保留 `idx_alarms_unresolved_key`（有或无均不影响旧版兼容性）。

**任意一项不满足 → 视为补偿失败，立即停止，不要启动旧版容器**（见第 9 节）。

## 7. 恢复旧镜像和旧代码

仅在本步骤前的版本判断（4.1）与补偿/验证全部通过后执行。若 4.1 判定旧代码为 `has`（含功能004），无需执行第 5 节补偿，但仍必须已经确认新版容器停止（第 4 节）。

### 7.1 从部署日志确认本次旧镜像回滚标签

`ops/deploy.sh` 在构建新镜像前会把旧镜像打上固定格式的回滚标签：

```
ROLLBACK_TAG="fsu-platform-backend:rollback-${STAMP}"
```

（`STAMP` 为 `YYYYMMDD-HHMMSS`，来自部署脚本 `docker tag "$OLD_IMAGE_ID" "$ROLLBACK_TAG"`。）

部署结束时脚本会打印 `本次旧生产镜像回滚标签：<ROLLBACK_TAG>`。先只读查看本次部署的输出/日志找到该标签，或列出当前所有回滚标签核对本次 STAMP：

```bash
docker image ls --format '{{.Repository}}:{{.Tag}} {{.ID}} {{.CreatedAt}}' \
  | grep 'fsu-platform-backend:rollback-'
```

从部署日志确认本次 `ROLLBACK_TAG` 后（不要猜测 STAMP），记录下面两个值供后续命令使用：

```bash
# 只读：当前 fsu-backend 容器原镜像标签（Config.Image，可能是 latest 或其它标签，不要假设）
OLD_IMAGE_REF="$(docker inspect fsu-backend --format '{{.Config.Image}}')"
# 本次回滚标签：将 <本次STAMP> 替换为从部署日志/上一步确认的完整 STAMP
ROLLBACK_TAG="fsu-platform-backend:rollback-<本次STAMP>"
echo "OLD_IMAGE_REF=$OLD_IMAGE_REF"
echo "ROLLBACK_TAG=$ROLLBACK_TAG"
```

确认回滚标签存在且是普通镜像（只读）：

```bash
docker image inspect "$ROLLBACK_TAG" --format '{{.Id}} {{.RepoTags}}'
# 必须成功返回镜像 ID；不存在/报错 → 停止，按旧版本 commit 重新构建旧镜像后再继续（不得猜测标签）
```

> 不要假设旧镜像一定叫 `latest`。`OLD_IMAGE_REF` 必须来自 `docker inspect fsu-backend --format '{{.Config.Image}}'` 的只读结果；`ROLLBACK_TAG` 必须来自部署日志或 `docker image ls` 中本次 `STAMP` 对应的真实标签。若无法确认，**停止，不要覆盖任何镜像标签**。

### 7.2 确认旧镜像身份并恢复标签

仅在 `ROLLBACK_TAG` 存在且确认属于本次部署前的旧镜像后执行：

```bash
# 只读确认两个镜像 ID：
docker image inspect "$ROLLBACK_TAG" --format '{{.Id}}'
docker inspect fsu-backend --format '{{.Image}}'
# 比较：回滚标签指向的镜像应为部署前旧镜像（部署日志中 OLD_IMAGE_ID/ROLLBACK_TAG 对应的 ID）；
# 若不一致或无法确认，停止，不要执行下面的 docker tag。

# 用旧镜像把当前容器镜像标签恢复到部署前的标签：
docker tag "$ROLLBACK_TAG" "$OLD_IMAGE_REF"
# 校验恢复后的标签确实指向旧镜像：
docker image inspect "$OLD_IMAGE_REF" --format '{{.Id}}'
# 必须与上面 ROLLBACK_TAG 的 .Id 输出一致。
```

> 本步骤只恢复镜像标签，不启动容器。`docker compose up --no-build` 会使用该标签指向的旧镜像。

### 7.3 恢复旧代码（与 `ops/deploy.sh` 的 `restore_code` 使用同一备份与解压规则）

`ops/deploy.sh` 在部署前以以下方式生成代码备份（见脚本 `备份当前项目代码` 段）：

```bash
tar -czf "$CODE_BACKUP" "${TAR_EXCLUDES[@]}" -C "$APP_DIR" .
```

- `CODE_BACKUP` 路径为 `/data/fsu-data/deploy-backups/code.pre-deploy-<STAMP>.tar.gz`（`STAMP` 与本次部署日志中的 `[代码备份]` 输出一致；**不要猜测 STAMP，先从日志/备份目录确认**）。
- 归档顶层为 `./`（相对于 `$APP_DIR` 即 `/opt/fsu-platform`），归档成员形如 `./backend/...`、`./frontend/...`、`./docker-compose.yml` 等。
- `TAR_EXCLUDES`（备份与恢复共用）排除了：`.git`、`node_modules`、`backend/data`、`frontend/.env`、`backend/.env`、`.env`、`uploads`、`*.log` 等。
- 恢复命令与脚本 `restore_code` 完全一致：

```bash
# 先只读确认备份文件存在且非空（不要猜测文件名，从部署日志/备份目录确认）
ls -l /data/fsu-data/deploy-backups/code.pre-deploy-<本次STAMP>.tar.gz
test -s /data/fsu-data/deploy-backups/code.pre-deploy-<本次STAMP>.tar.gz

# 只读查看归档顶层结构（确认确实是 ./ 顶层、不含受保护文件）：
tar -tzf /data/fsu-data/deploy-backups/code.pre-deploy-<本次STAMP>.tar.gz | head -20
# 期望看到 ./backend/... 等；若出现 backend/data/、backend/.env、frontend/.env、.env 等，停止并报告（不应出现在备份中）

# 恢复旧代码（与 deploy.sh restore_code 相同的解压参数与排除规则）：
tar -xzpf /data/fsu-data/deploy-backups/code.pre-deploy-<本次STAMP>.tar.gz -C /opt/fsu-platform \
  --no-same-owner --no-same-permissions --no-overwrite-dir \
  --exclude='./.git' \
  --exclude='*/.git/*' \
  --exclude='./node_modules' --exclude='*/node_modules' \
  --exclude='./backend/data' --exclude='./backend/data/*' \
  --exclude='./frontend/.env' --exclude='./backend/.env' --exclude='./.env' \
  --exclude='./uploads' --exclude='./uploads/*' \
  --exclude='./backend/uploads' --exclude='./backend/uploads/*' \
  --exclude='./public/uploads' --exclude='./public/uploads/*' \
  --exclude='*.log'
```

说明：

- 解压工作目录为 `/opt/fsu-platform`（与脚本 `APP_DIR` 一致）；`--no-same-owner --no-same-permissions --no-overwrite-dir` 与脚本 `restore_code` 完全一致；
- `TAR_EXCLUDES` 与脚本完全一致；`/opt/fsu-platform/backend/.env`、`frontend/.env`、`backend/data`（含 `/data/fsu-data/fsu.db` 经由挂载保护）不会被覆盖；如生产存在额外受保护路径，需先用只读方式确认后再执行；
- 脚本 `restore_code` 解压后还会按 `backup.manifest`（备份清单）逐项核对大小/SHA256 并清理新版本新增文件；这些中间清单位于部署临时工作目录（部署结束后会删除），人工恢复时请以只读核对归档内容为主；如现场仍保留清单文件可按其核对；
- **不得用旧数据库备份覆盖当前生产数据库**（包括 `fsu.db.pre-deploy-*` 和步骤 3 的备份）；本步骤只恢复代码与镜像标签，不恢复数据库。

> 若部署前代码备份缺失或归档损坏：不要从当前（新版）代码猜测旧代码，保持现场并按第 9 节停止条件处理（版本无法判定时 fail-closed）。此时可按旧版本 commit（如 `477fb31`）经团队既有方式重新部署旧代码，但不得用旧数据库备份覆盖当前数据库。

> 本步骤不涉及数据库备份恢复；**不要用步骤 3 的备份文件覆盖当前数据库**。

## 8. 启动旧版容器并验证健康状态

```bash
FSU_DATA_DIR=/data/fsu-data docker compose --env-file /opt/fsu-platform/frontend/.env \
  -f /opt/fsu-platform/docker-compose.yml up -d --no-deps --no-build backend

# 等待健康检查
docker inspect fsu-backend --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}'
docker inspect fsu-backend --format '{{.State.Running}}'
docker inspect fsu-backend --format '{{json .Mounts}}'
docker inspect fsu-backend --format '{{json .Config.Env}}'
docker logs --tail=100 fsu-backend
```

> 必须带 `FSU_DATA_DIR=/data/fsu-data`（同第 4 节说明）。

期望：`Running=true`，健康检查 `healthy`，`/app/data` 挂载到 `/data/fsu-data`，`NODE_ENV=production`、`DB_PATH=/app/data/fsu.db`、`FSU_DATA_SOURCE=/data/fsu-data`、`FSU_ALLOW_LOCAL_DATA_DIR` 为空；日志无迁移/启动错误。

## 9. 数据库补偿失败时的停止条件

出现以下任一情况，**必须停止，不要恢复镜像/代码，不要启动旧版容器**，保留现场并上报：

- 无法停止新版容器，或 `docker inspect` 仍显示 `Running=true`。
- 无法取得数据库写锁（仍有其他进程正在写库）。
- 4.1 旧代码版本判断输出 `unknown` 或检查命令报错（旧代码备份缺失/损坏/路径异常/结构不符）。
- 补偿事务执行报错（脚本输出 `[DB补偿失败]` 且事务已 `ROLLBACK`）。
- 补偿后两个触发器或 `ux_alarms_unresolved_key` 仍存在。
- `PRAGMA integrity_check` 非 `ok`。
- `alarms` 总行数与补偿前/备份时不一致。

处理建议：保留 `/data/fsu-data/fsu.db` 与备份文件、容器与日志现场，不要手动删除数据库文件，不要用旧备份覆盖；将失败输出和现场信息提交给开发/运维负责人判断。数据库中的触发器若因补偿失败仍保留，属于 fail-closed 状态（旧版未启动，不会产生「旧版启动后写入被拒」的情况）。

## 10. 回滚后仍然存在的历史重复告警

- 功能 004 部署前，生产库存在 **8 组**三字段重复的未解决告警（共 16 条记录，`value IS NULL` 的未解决告警为 0；这是部署前只读检查记录的实际值，回滚后这些历史行仍然存在，补偿过程不会删除/修改它们）。
- 补偿删除两个触发器和唯一索引后，旧版代码不再受三字段约束：同一 `device_id + type + value`、不同 `serial_no` 的告警可以按旧版行为继续写入；旧版`resolved=0→1` 的消除 UPDATE 一直不受影响。
- 这些历史重复记录在回滚后仍保持回滚前状态（不会因为补偿被关闭或删除）。如需后续处理，应按业务确认后单独进行（不得在回滚流程中顺带删除/修改）。
- 若再次部署功能 004：新版本启动迁移会重新创建两个触发器；当这些历史重复被消除（`dupGroups=0`）后再次重启，才会创建 `ux_alarms_unresolved_key`。
