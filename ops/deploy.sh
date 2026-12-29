#!/usr/bin/env bash
# ============================================================
# FSU 平台生产部署脚本（正式版，纳入 Git：ops/deploy.sh）
#
# 用法：sudo bash /opt/fsu-deploy/deploy.sh <代码压缩包>
#
# 安全模型：
#   1. 归档在解压前由 Python 校验器全量检查（类型/路径/重复/冲突/多根/受保护路径）；
#   2. TARGET 清单为 NUL 分隔二进制格式；PRE/TARGET/NEW 全部经 sort -z / comm -z；
#   3. 解压前、解压后、恢复前均对目标路径做逐级 lstat 检查（不跟随符号链接）；
#   4. 代码备份生成全量清单（类型/大小/SHA256）；恢复后逐项核验；
#   5. 新增文件用 rm -f 逐条安全删除，新增目录用 rmdir 自底向上清理；
#   6. 回滚状态机独立记录容器/代码/文件清理/目录清理，互不掩盖；
#   7. 所有失败路径保留原始退出码。
#
# ⚠️ TOCTOU：普通 GNU tar 解压无法消除「检查后父目录被替换为符号链接」的竞态。
#    本脚本采用 fail-closed（无法确认安全即拒绝），但不声称已彻底消除。
#
# 安全约束：本脚本不恢复/覆盖生产数据库备份，不修改业务数据；
#           仅在「已尝试启动新版容器」且部署失败自动回滚时，于启动旧版容器前
#           对当前数据库执行功能004 schema 补偿（仅删除新增的告警唯一性触发器与
#           部分唯一索引，不删除/不修改任何告警记录，保留普通查询索引）。
# ============================================================
set -Eeuo pipefail

APP_DIR="${FSU_APP_DIR:-/opt/fsu-platform}"
ARCHIVE="${1:-}"
BACKUP_DIR="/data/fsu-data/deploy-backups"
STAMP="$(date +%Y%m%d-%H%M%S)"
DB_BACKUP="${BACKUP_DIR}/fsu.db.pre-deploy-${STAMP}"
CODE_BACKUP="${BACKUP_DIR}/code.pre-deploy-${STAMP}.tar.gz"
PROD_DATA_DIR="/data/fsu-data"
PROD_DB="${PROD_DATA_DIR}/fsu.db"

COMPOSE_FILE="${APP_DIR}/docker-compose.yml"
PROD_COMPOSE_FILE="${APP_DIR}/docker-compose.yml"
ENV_FILE="${APP_DIR}/frontend/.env"

# 清单与临时文件
WORK_DIR=""
PRE_MANIFEST=""
TARGET_MANIFEST=""
NEW_MANIFEST=""
BACKUP_MANIFEST=""
NEW_FILES=""
NEW_DIRS=""
SKIPPED_LIST=""
PROTECTED_BEFORE=""
PROTECTED_AFTER=""
KEY_HASHES=""

CONFIG_JSON=""
BUILD_LOG=""

# 部署状态
DEPLOY_STARTED=0
UP_ATTEMPTED=0
DEPLOY_SUCCESS=0
CODE_BACKUP_READY=0
CODE_REPLACE_STARTED=0
CODE_RESTORED=0

# 回滚状态机（not_run | success | failure | partial）
DB_RB_STATE="not_run"
CONTAINER_RB_STATE="not_run"
CODE_RESTORE_STATE="not_run"
FILE_CLEAN_STATE="not_run"
DIR_CLEAN_STATE="not_run"
ROLLBACK_RAN=0
ROLLBACK_IN_PROGRESS=0
CONTAINER_RB_REQUIRED=0
CODE_RESTORE_REQUIRED=0

OLD_IMAGE_ID=""
OLD_IMAGE_REF=""
ROLLBACK_TAG=""

log() { printf '\n[%s] %s\n' "$(date '+%F %T')" "$*"; }
die() { printf '\n[错误] %s\n' "$*" >&2; exit 1; }

compose() {
  docker compose --env-file "$ENV_FILE" -f "$PROD_COMPOSE_FILE" "$@"
}

# ============================================================
# 受保护路径规则（五个阶段共用）
# ============================================================
PROTECTED_PREFIXES=(
  ".env" "backend/.env" "frontend/.env"
  "backend/data" ".git"
  "node_modules" "backend/node_modules" "frontend/node_modules"
  "uploads" "backend/uploads" "public/uploads"
)
PROTECTED_DB_SUFFIXES=( ".db" ".db-wal" ".db-shm" ".db-journal" ".sqlite" ".sqlite3" )

# 返回 0 = 受保护
is_protected_rel() {
  local p="$1"
  p="${p#./}"
  local pre
  for pre in "${PROTECTED_PREFIXES[@]}"; do
    if [[ "$p" == "$pre" || "$p" == "$pre"/* ]]; then return 0; fi
  done
  # 数据库后缀仅在 backend/data 下生效，避免宽泛 *.db 误伤源码
  if [[ "$p" == "backend/data"/* ]]; then
    local suf
    for suf in "${PROTECTED_DB_SUFFIXES[@]}"; do
      if [[ "$p" == *"$suf" ]]; then return 0; fi
    done
  fi
  return 1
}

# ============================================================
# 严格校验：容器实际挂载 + 环境变量
# ============================================================
verify_running_backend() {
  local context_label="$1"
  local running
  local mounts_json="" env_json=""
  local ok=0
  # 标记本次调用正在进行；若被信号/异常退出中断，EXIT trap 可经动态作用域读取局部临时路径并清理
  local __fsu_verify_backend_tmp_active=1

  running="$(docker inspect fsu-backend --format '{{.State.Running}}' 2>/dev/null || true)"
  if [[ "$running" != "true" ]]; then
    printf '[校验失败-%s] fsu-backend 未处于运行状态（Running=%s）\n' "$context_label" "${running:-unknown}" >&2
    return 1
  fi

  # 每次调用独立创建临时文件，不依赖调用方预置的全局变量
  if ! mounts_json="$(mktemp /tmp/fsu-mounts.XXXXXX.json)"; then
    printf '[校验失败-%s] 无法创建临时挂载信息文件\n' "$context_label" >&2
    return 1
  fi
  if ! env_json="$(mktemp /tmp/fsu-env.XXXXXX.json)"; then
    rm -f -- "$mounts_json" 2>/dev/null || true
    printf '[校验失败-%s] 无法创建临时环境变量文件\n' "$context_label" >&2
    return 1
  fi

  if ! docker inspect fsu-backend --format '{{json .Mounts}}' > "$mounts_json" 2>/dev/null; then
    printf '[校验失败-%s] 无法读取容器挂载信息\n' "$context_label" >&2
  elif ! docker inspect fsu-backend --format '{{json .Config.Env}}' > "$env_json" 2>/dev/null; then
    printf '[校验失败-%s] 无法读取容器环境变量\n' "$context_label" >&2
  elif ! python3 - "$mounts_json" "$env_json" "$PROD_DATA_DIR" <<'PY_VERIFY_CONTAINER'
import json, sys

mounts_path, env_path, prod_dir = sys.argv[1], sys.argv[2], sys.argv[3]

with open(mounts_path, encoding="utf-8") as f:
    mounts = json.load(f)
with open(env_path, encoding="utf-8") as f:
    env_items = json.load(f)

errors = []
destinations = [m.get("Destination") for m in mounts if isinstance(m, dict)]
dups = {d for d in destinations if destinations.count(d) > 1}
if dups:
    errors.append("存在重复挂载目标：%s" % sorted(dups))

app_data = [m for m in mounts if isinstance(m, dict) and m.get("Destination") == "/app/data"]
if len(app_data) != 1:
    errors.append("/app/data 挂载数量必须为 1，实际为 %d" % len(app_data))
elif app_data[0].get("Source") != prod_dir:
    errors.append("/app/data 挂载来源必须为 %s，实际为 %s"
                  % (prod_dir, app_data[0].get("Source")))

nested = [m.get("Destination") for m in mounts
          if isinstance(m, dict) and str(m.get("Destination", "")).startswith("/app/data/")]
if nested:
    errors.append("存在 /app/data 子路径嵌套挂载：%s" % nested)

env = {}
for item in env_items:
    if isinstance(item, str) and "=" in item:
        k, _, v = item.partition("=")
        env[k] = v

def expect(key, value):
    actual = env.get(key)
    if actual != value:
        errors.append("容器环境变量 %s 期望 %r，实际 %r" % (key, value, actual))

expect("NODE_ENV", "production")
expect("DB_PATH", "/app/data/fsu.db")
expect("FSU_DATA_SOURCE", prod_dir)

if env.get("FSU_ALLOW_LOCAL_DATA_DIR", "") != "":
    errors.append("容器环境变量 FSU_ALLOW_LOCAL_DATA_DIR 必须为空，实际为 %r"
                  % env.get("FSU_ALLOW_LOCAL_DATA_DIR"))

if errors:
    for e in errors:
        print("[容器校验] " + e, file=sys.stderr)
    raise SystemExit(1)
print("[容器校验] 通过：/app/data 唯一挂载 -> %s；环境变量符合生产要求" % prod_dir)
PY_VERIFY_CONTAINER
  then
    printf '[校验失败-%s] 容器实际挂载或环境变量不符合生产要求\n' "$context_label" >&2
  elif ! docker exec fsu-backend sh -lc 'test -s /app/data/fsu.db' >/dev/null 2>&1; then
    printf '[校验失败-%s] 容器内 /app/data/fsu.db 不存在或为空\n' "$context_label" >&2
  else
    ok=1
  fi

  # 本次调用创建的临时文件必须清理；清理失败不得判为验证成功
  if ! rm -f -- "$mounts_json" "$env_json" 2>/dev/null; then
    printf '[校验失败-%s] 无法清理临时校验文件\n' "$context_label" >&2
    ok=0
  fi
  if [[ "$ok" != "1" ]]; then
    return 1
  fi
  return 0
}

# ============================================================
# 严格校验：Compose 解析结果
# ============================================================
verify_compose_config() {
  local cfg="$1"
  python3 - "$cfg" "$APP_DIR" "$PROD_DATA_DIR" <<'PY_VERIFY_COMPOSE'
import json, sys

cfg_path, app_dir, prod_dir = sys.argv[1], sys.argv[2], sys.argv[3]
with open(cfg_path, encoding="utf-8") as f:
    cfg = json.load(f)

backend = (cfg.get("services") or {}).get("backend")
if not backend:
    raise SystemExit("Compose 中找不到 backend 服务")

errors = []
volumes = [v for v in (backend.get("volumes") or []) if isinstance(v, dict)]
targets = [v.get("target") for v in volumes]
dups = {t for t in targets if targets.count(t) > 1}
if dups:
    errors.append("Compose 存在重复挂载目标：%s" % sorted(dups))

app_data = [v for v in volumes if v.get("target") == "/app/data"]
if len(app_data) != 1:
    errors.append("/app/data 挂载数量必须为 1，实际为 %d" % len(app_data))
elif app_data[0].get("source") != prod_dir:
    errors.append("/app/data 挂载来源必须为 %s，实际为 %s"
                  % (prod_dir, app_data[0].get("source")))

nested = [v.get("target") for v in volumes
          if str(v.get("target", "")).startswith("/app/data/")]
if nested:
    errors.append("存在 /app/data 子路径嵌套挂载：%s" % nested)

env = backend.get("environment") or {}
if isinstance(env, list):
    parsed = {}
    for item in env:
        if isinstance(item, str):
            k, _, v = item.partition("=")
            parsed[k] = v
    env = parsed
else:
    env = {str(k): "" if v is None else str(v) for k, v in env.items()}

def expect(key, value):
    actual = env.get(key)
    if actual != value:
        errors.append("Compose 环境变量 %s 期望 %r，实际 %r" % (key, value, actual))

expect("NODE_ENV", "production")
expect("DB_PATH", "/app/data/fsu.db")
expect("FSU_DATA_SOURCE", prod_dir)

if env.get("FSU_ALLOW_LOCAL_DATA_DIR", "") != "":
    errors.append("Compose 环境变量 FSU_ALLOW_LOCAL_DATA_DIR 必须为空")

build = backend.get("build") or {}
if build.get("context") != app_dir:
    errors.append("Docker 构建上下文必须是 %s，当前为 %s" % (app_dir, build.get("context")))
if build.get("dockerfile") not in (app_dir + "/backend/Dockerfile", "backend/Dockerfile"):
    errors.append("Dockerfile 路径不符合预期：%s" % build.get("dockerfile"))

args = build.get("args") or {}
if isinstance(args, list):
    parsed = {}
    for item in args:
        if isinstance(item, str) and "=" in item:
            k, v = item.split("=", 1)
            parsed[k] = v
    args = parsed
if not isinstance(args, dict):
    raise SystemExit("无法识别 backend.build.args，停止部署")
for key in ("REACT_APP_AMAP_KEY", "REACT_APP_AMAP_SECURITY_CODE"):
    value = args.get(key)
    if value is None or str(value).strip() == "":
        errors.append("地图构建参数缺失或为空：%s" % key)

if errors:
    for e in errors:
        print("[Compose 校验] " + e, file=sys.stderr)
    raise SystemExit(1)
print("[Compose 校验] 通过：/app/data 唯一挂载 -> %s；环境变量与构建参数符合要求" % prod_dir)
PY_VERIFY_COMPOSE
}

# ============================================================
# 归档校验器：全量检查并生成 TARGET（NUL 分隔，二进制 stdout）
# 用法：validate_archive.py <archive> <strip 0|1> <target_manifest>
# ============================================================
validate_archive() {
  local arc="$1" strip="$2" out="$3"
  python3 - "$arc" "$strip" "$out" <<'PY_VALIDATE_ARCHIVE'
import io, os, sys, tarfile, hashlib
from pathlib import PurePosixPath

arc, strip_s, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
strip = strip_s == "1"

PROTECTED_PREFIXES = [
    ".env", "backend/.env", "frontend/.env",
    "backend/data", ".git",
    "node_modules", "backend/node_modules", "frontend/node_modules",
    "uploads", "backend/uploads", "public/uploads",
]
DB_SUFFIXES = (".db", ".db-wal", ".db-shm", ".db-journal", ".sqlite", ".sqlite3")

def fail(msg):
    sys.stderr.write("ARCHIVE-REJECT: " + msg + "\n")
    raise SystemExit(1)

def normalize(name):
    p = PurePosixPath(name)
    if p.is_absolute():
        fail("absolute path: %r" % name)
    parts = [x for x in p.parts if x not in ("", ".")]
    if any(x == ".." for x in parts):
        fail("path traversal: %r" % name)
    return parts

def check_chars(parts, name):
    for seg in parts:
        for ch in seg:
            o = ord(ch)
            if o < 0x20 or o == 0x7f:
                fail("control char in name: %r" % name)

def protected(rel):
    for pre in PROTECTED_PREFIXES:
        if rel == pre or rel.startswith(pre + "/"):
            return "protected-prefix:" + pre
    if rel.startswith("backend/data/"):
        low = rel.lower()
        for suf in DB_SUFFIXES:
            if low.endswith(suf):
                return "protected-db"
    return None

try:
    tf = tarfile.open(arc, "r:gz")
except (tarfile.TarError, OSError, EOFError) as e:
    fail("cannot open archive: %s" % e)

files = {}          # logical path -> size
dirs = set()
seen = set()
roots = set()
strip_check = []

with tf:
    try:
        members = tf.getmembers()
    except (tarfile.TarError, OSError, EOFError) as e:
        fail("cannot read members: %s" % e)

    # 校验器只读取成员元数据与大小；内容完整性由后续 gzip/tar 解压与备份清单保证。
    # 这里额外做一次完整流读取，以便在归档被截断时于解压前失败。
    try:
        for m in members:
            if m.isfile():
                f = tf.extractfile(m)
                if f is None:
                    fail("cannot extract member: %r" % m.name)
                while f.read(1 << 20):
                    pass
    except (tarfile.TarError, OSError, EOFError) as e:
        fail("corrupt or truncated archive: %s" % e)

    for m in members:
        if m.isdir():
            kind = "D"
        elif m.isfile():
            kind = "F"
        else:
            fail("disallowed member type %r: %r" % (m.type, m.name))

        parts = normalize(m.name)
        if not parts:
            if kind == "D":
                continue        # 顶层 ./ 合法
            fail("empty path: %r" % m.name)

        check_chars(parts, m.name)
        roots.add(parts[0])

        if strip:
            if len(parts) < 2:
                if kind == "D":
                    continue
                fail("empty after strip: %r" % m.name)
            parts = parts[1:]

        rel = "/".join(parts)
        if not rel:
            fail("empty logical path: %r" % m.name)
        if rel in seen:
            fail("duplicate path after strip: %r" % rel)
        seen.add(rel)
        strip_check.append(rel)

        bad = protected(rel)
        if bad:
            fail("%s -> %r" % (bad, rel))

        if kind == "D":
            dirs.add(rel)
        else:
            files[rel] = m.size

# 单根校验：strip 时必须恰好一个顶层目录
if strip:
    if len(roots) != 1:
        fail("multiple top-level roots: %r" % sorted(roots))

# 必要文件校验（解压前）：基于**已规范化 + strip 后**的 files/dirs 集合，
# 而不是原始归档成员名或文件名后缀。缺任一文件即拒绝整个归档。
REQUIRED_FILES = ("docker-compose.yml", "backend/Dockerfile")
for req in REQUIRED_FILES:
    if req not in files:
        fail("required file missing after normalization/strip: %r" % req)

# 父子冲突：文件 a 与 a/b 冲突；同名文件/目录冲突
all_paths = set(files) | dirs
for f in files:
    parent = PurePosixPath(f).parent
    while str(parent) not in ("", "."):
        pa = str(parent)
        if pa in files:
            fail("file/dir conflict: %r is file but used as parent of %r" % (pa, f))
        parent = parent.parent
for d in dirs:
    if d in files:
        fail("same path is both file and dir: %r" % d)

# 隐式父目录补齐为目录条目（确保清理时有依据）
for f in list(files) + list(dirs):
    parent = PurePosixPath(f).parent
    while str(parent) not in ("", "."):
        dirs.add(str(parent))
        parent = parent.parent

# 原子写出 TARGET：先写临时文件，成功后 rename
tmp = out_path + ".tmp"
with open(tmp, "wb") as fh:
    for rel in sorted(files):
        fh.write(b"F\t" + rel.encode("utf-8", "surrogateescape") + b"\0")
    for rel in sorted(dirs):
        if rel in files:
            continue
        fh.write(b"D\t" + rel.encode("utf-8", "surrogateescape") + b"\0")
os.replace(tmp, out_path)
print("ARCHIVE-OK: %d files, %d dirs" % (len(files), len(dirs)))
PY_VALIDATE_ARCHIVE
}

# ============================================================
# 逐级路径安全检查（lstat 语义，不跟随符号链接）
# 参数：清单文件（NUL：类型<TAB>路径<NUL>...）
# 返回 0 = 全部安全；1 = 发现不安全并打印
# ============================================================
check_target_paths() {
  local manifest="$1" label="$2"
  local kind rel cur part i
  local -a parts
  local bad=0

  while IFS= read -r -d '' rec; do
    [[ -z "$rec" ]] && continue
    kind="${rec%%$'\t'*}"; rel="${rec#*$'\t'}"
    [[ "$rec" == *$'\t'* ]] || { printf '[路径检查-%s] 记录格式非法：%s\n' "$label" "$rec" >&2; bad=1; continue; }
    [[ -z "$rel" ]] && continue
    case "$rel" in
      /*) printf '[路径检查-%s] 绝对路径：%s\n' "$label" "$rel" >&2; bad=1; continue;;
    esac
    case "/$rel/" in
      */../*) printf '[路径检查-%s] 路径穿越：%s\n' "$label" "$rel" >&2; bad=1; continue;;
    esac

    cur="$APP_DIR"
    IFS='/' read -r -a parts <<< "$rel"
    for ((i=0; i<${#parts[@]}; i++)); do
      part="${parts[i]}"
      [[ -z "$part" || "$part" == "." ]] && continue
      cur="$cur/$part"
      # 不跟随符号链接：使用 -L 判断
      if [[ -L "$cur" ]]; then
        printf '[路径检查-%s] 存在符号链接组件：%s\n' "$label" "$cur" >&2
        bad=1; break
      fi
      if [[ -e "$cur" ]]; then
        if (( i < ${#parts[@]} - 1 )); then
          if [[ ! -d "$cur" ]]; then
            printf '[路径检查-%s] 父组件不是目录：%s\n' "$label" "$cur" >&2
            bad=1; break
          fi
        else
          if [[ "$kind" == "F" && ( ! -f "$cur" || -L "$cur" ) ]]; then
            printf '[路径检查-%s] 目标不是普通文件：%s\n' "$label" "$cur" >&2
            bad=1; break
          fi
          if [[ "$kind" == "D" && ( ! -d "$cur" || -L "$cur" ) ]]; then
            printf '[路径检查-%s] 目标不是目录：%s\n' "$label" "$cur" >&2
            bad=1; break
          fi
        fi
      else
        break   # 该组件及以下不存在，后续由 tar 创建；已存在父级均安全
      fi
    done
  done < "$manifest"

  return "$bad"
}

# ============================================================
# 生成 PRE 清单（部署前受管理范围的文件与目录）
# ============================================================
generate_pre_manifest() {
  local out="$1"
  local tmp="$out.tmp"
  local count=0 find_rc=0 line

  # 干净起点：旧临时文件不得参与本次生成
  rm -f -- "$tmp" || return 1
  : > "$tmp" || return 1

  # find 的退出码必须被捕获（进程替换 <(...) 会吞掉它，因此先落盘再判断）。
  # stderr 丢弃不影响判定：失败与否由 find 的退出码体现，不依赖错误文本。
  local raw="$out.raw"
  rm -f -- "$raw" || return 1
  if ! ( cd "$APP_DIR" && find . -mindepth 1 -printf '%y\0%P\0' ) > "$raw" 2>/dev/null; then
    find_rc=1
  fi

  if [[ "$find_rc" -ne 0 ]]; then
    printf '[PRE] find 遍历失败，拒绝继续（不能把空清单当成功）\n' >&2
    rm -f -- "$tmp" "$raw"
    return 1
  fi

  # 按 NUL 成对读取（%y + %P）。条目数必须成对，否则视为输出异常。
  while IFS= read -r -d '' kind && IFS= read -r -d '' rel; do
    [[ -z "$rel" ]] && continue
    is_protected_rel "$rel" && continue
    # 统一为 F/D（find 的 %y 输出小写 f/d，TARGET 使用大写）
    local k="F"
    [[ "$kind" == "d" ]] && k="D"
    if ! printf '%s\t%s\0' "$k" "$rel" >> "$tmp"; then
      printf '[PRE] 写入临时清单失败\n' >&2
      rm -f -- "$tmp" "$raw"
      return 1
    fi
    count=$((count + 1))
  done < "$raw"

  rm -f -- "$raw"

  # 空 PRE 一律视为失败：正常项目至少有 docker-compose.yml / backend/ 等。
  # 这防止"APP_DIR 不可读 / find 异常静默"导致 NEW = 整个 TARGET 的误删。
  if [[ "$count" -eq 0 ]]; then
    printf '[PRE] 清单为空（APP_DIR 不可读或 find 异常），拒绝继续\n' >&2
    rm -f -- "$tmp"
    return 1
  fi

  if ! mv -f -- "$tmp" "$out"; then
    rm -f -- "$tmp"
    return 1
  fi
  return 0
}

# ============================================================
# 计算 NEW = TARGET − PRE（NUL 分隔，按 类型+路径 复合键）
# ============================================================
generate_new_manifest() {
  local pre="$1" target="$2" out_files="$3" out_dirs="$4"
  local pre_sorted="${pre}.sorted" tgt_sorted="${target}.sorted"
  local merge_tmp="${out_files}.merge"
  local f_tmp="${out_files}.part" d_tmp="${out_dirs}.part"
  local rc=0 rec k r

  # 每一步显式检查返回码：本函数常在 || die 上下文中执行，set -e 被抑制，
  # 裸命令失败不会中止，必须自行捕获，否则会静默产出空清单。
  # 所有中间产物先写临时文件，全部成功后才原子替换为最终清单；
  # 任一失败：清理全部中间文件与最终文件，绝不留下看似有效的空清单。
  rm -f -- "$pre_sorted" "$tgt_sorted" "$merge_tmp" "$f_tmp" "$d_tmp" \
           "$out_files" "$out_dirs" || true

  if [[ "$rc" -eq 0 ]]; then
    LC_ALL=C sort -z "$pre" > "$pre_sorted" || rc=1
  fi
  if [[ "$rc" -eq 0 ]]; then
    LC_ALL=C sort -z "$target" > "$tgt_sorted" || rc=1
  fi
  if [[ "$rc" -eq 0 ]]; then
    comm -z -13 "$pre_sorted" "$tgt_sorted" > "$merge_tmp" || rc=1
  fi
  # 拆分文件与目录（单字段记录 "类型<TAB>路径"）
  if [[ "$rc" -eq 0 ]]; then
    : > "$f_tmp" || rc=1
  fi
  if [[ "$rc" -eq 0 ]]; then
    : > "$d_tmp" || rc=1
  fi
  if [[ "$rc" -eq 0 ]]; then
    while IFS= read -r -d '' rec; do
      [[ -z "$rec" ]] && continue
      k="${rec%%$'\t'*}"
      [[ "$rec" == *$'\t'* ]] || continue
      r="${rec#*$'\t'}"
      if [[ "$k" == "F" ]]; then
        printf '%s\0' "$r" >> "$f_tmp" || { rc=1; break; }
      else
        printf '%s\0' "$r" >> "$d_tmp" || { rc=1; break; }
      fi
    done < "$merge_tmp" || rc=1
  fi
  if [[ "$rc" -eq 0 ]]; then
    mv -f -- "$f_tmp" "$out_files" || rc=1
  fi
  if [[ "$rc" -eq 0 ]]; then
    mv -f -- "$d_tmp" "$out_dirs" || rc=1
  fi

  rm -f -- "$pre_sorted" "$tgt_sorted" "$merge_tmp" || true
  if [[ "$rc" -ne 0 ]]; then
    rm -f -- "$f_tmp" "$d_tmp" "$out_files" "$out_dirs" || true
    return 1
  fi
  return 0
}

# ============================================================
# 备份清单：全量记录类型/大小/SHA256/路径
# ============================================================
generate_backup_manifest() {
  local backup="$1" out="$2"
  python3 - "$backup" "$out" <<'PY_BACKUP_MANIFEST'
import sys, tarfile, hashlib

backup, out_path = sys.argv[1], sys.argv[2]
tmp = out_path + ".tmp"
with tarfile.open(backup, "r:gz") as tf, open(tmp, "w", encoding="utf-8", newline="\n") as out:
    seen = set()
    for m in tf.getmembers():
        name = m.name
        while name.startswith("./"):
            name = name[2:]
        if not name:
            continue
        if name in seen:
            raise SystemExit("备份包含重复路径：%r" % name)
        seen.add(name)
        if m.isdir():
            out.write("D\t0\t-\t%s\n" % name)
        elif m.isfile():
            h = hashlib.sha256()
            f = tf.extractfile(m)
            if f is None:
                raise SystemExit("无法读取备份成员：%r" % name)
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
            out.write("F\t%d\t%s\t%s\n" % (m.size, h.hexdigest(), name))
        else:
            raise SystemExit("备份包含不允许的成员类型：%r" % name)
import os
os.replace(tmp, out_path)
print("BACKUP-MANIFEST-OK")
PY_BACKUP_MANIFEST
}

# ============================================================
# 恢复代码（含逐项核验、新增文件/目录清理）
# ============================================================
restore_code() {
  local bad=0

  [[ "$CODE_REPLACE_STARTED" == "1" ]] || { printf '[代码恢复] 未开始替换代码，无需恢复。\n' >&2; return 0; }
  [[ "$CODE_RESTORED" == "1" ]] && { printf '[代码恢复] 已恢复过，跳过（幂等）。\n' >&2; return 0; }

  if [[ "$CODE_BACKUP_READY" != "1" || ! -s "$CODE_BACKUP" ]]; then
    printf '[代码恢复失败] 代码备份不可用：%s\n' "$CODE_BACKUP" >&2
    return 1
  fi

  # 1) 恢复前路径检查
  if ! check_target_paths "$BACKUP_MANIFEST_RESTORE" "恢复前"; then
    printf '[代码恢复失败] 恢复前路径安全检查未通过。\n' >&2
    return 1
  fi

  # 2) 从备份恢复（统一排除规则）
  if ! tar -xzpf "$CODE_BACKUP" -C "$APP_DIR" \
      --no-same-owner --no-same-permissions --no-overwrite-dir \
      "${TAR_EXCLUDES[@]}" 2>/dev/null; then
    printf '[代码恢复失败] tar 恢复未能完成。\n' >&2
    return 1
  fi

  # 3) 逐项核验（类型/大小/SHA256）
  if ! verify_restored ; then
    printf '[代码恢复失败] 恢复后逐项核验未通过。\n' >&2
    return 1
  fi

  # 4) 受保护数据前后一致
  # PRE/POST 两份快照都必须有效：任一缺失或生成失败即判 failure，
  # 不得继续用 diff 得出"数据未变化"（缺失基线时 diff 结果无意义）。
  if [[ ! -s "$PROTECTED_BEFORE" ]]; then
    printf '[代码恢复失败] 部署前受保护数据快照缺失或为空，无法比对。\n' >&2
    bad=1
  elif ! snapshot_protected "$PROTECTED_AFTER"; then
    printf '[代码恢复失败] 恢复后受保护数据快照无法生成（不能当作一致）。\n' >&2
    bad=1
  elif ! diff -u "$PROTECTED_BEFORE" "$PROTECTED_AFTER" >/dev/null 2>&1; then
    printf '[代码恢复失败] 受保护数据在恢复过程中发生变化。\n' >&2
    bad=1
  fi

  # 5) 清理新增文件与目录
  #
  # 区分两类结果（不得混为一谈）：
  #   - 清理 failure   → 真正的失败（rm/rmdir 执行出错），代码恢复必须判为失败；
  #   - 清理 partial   → 有若干条目因"无法确认安全"被保留（状态已写入
  #                      FILE_CLEAN_STATE/DIR_CLEAN_STATE 的 partial），
  #                      代码本身已成功恢复，**不得**判为恢复失败。
  # 两者都写在状态变量里，由 rollback_overall_state 汇总为 failure / partial。
  local clean_failed=0 clean_partial=0
  # 显式捕获返回码：不依赖调用方处于 || 上下文（否则 set -e 会在捕获前退出）
  local f_rc=0
  clean_new_files || f_rc=$?
  case "$f_rc" in
    0) ;;
    2) clean_partial=1 ;;
    *) clean_failed=1 ;;
  esac
  local d_rc=0
  clean_new_dirs || d_rc=$?
  case "$d_rc" in
    0) ;;
    2) clean_partial=1 ;;
    *) clean_failed=1 ;;
  esac

  if [[ "$clean_failed" -ne 0 || "$bad" -ne 0 ]]; then
    return 1
  fi

  CODE_RESTORED=1
  if [[ "$clean_partial" -ne 0 ]]; then
    printf '[代码恢复完成] 代码已恢复，但有部分新增文件/目录因无法确认安全而被保留（见上方保留项）。\n' >&2
    return 2
  fi

  printf '[代码恢复成功] 代码目录已恢复到部署前状态，新增文件/目录清理完成。\n' >&2
  return 0
}

# 逐项核验恢复结果
verify_restored() {
  local bad=0 kind size hash rel
  while IFS=$'\t' read -r kind size hash rel; do
    [[ -z "$rel" ]] && continue
    case "$rel" in ./*) rel="${rel#./}";; esac
    if [[ "$kind" == "D" ]]; then
      if [[ ! -d "$APP_DIR/$rel" || -L "$APP_DIR/$rel" ]]; then
        printf '[核验] 目录缺失或类型错误：%s\n' "$rel" >&2; bad=1
      fi
      continue
    fi
    if [[ ! -f "$APP_DIR/$rel" || -L "$APP_DIR/$rel" ]]; then
      printf '[核验] 文件缺失或类型错误：%s\n' "$rel" >&2; bad=1; continue
    fi
    local actual_size actual_hash
    actual_size="$(stat -c '%s' -- "$APP_DIR/$rel" 2>/dev/null || echo -1)"
    actual_hash="$(sha256sum -- "$APP_DIR/$rel" 2>/dev/null | cut -d' ' -f1)"
    if [[ "$actual_size" != "$size" ]]; then
      printf '[核验] 大小不符：%s（期望 %s 实际 %s）\n' "$rel" "$size" "$actual_size" >&2; bad=1
    fi
    if [[ "$actual_hash" != "$hash" ]]; then
      printf '[核验] SHA256 不符：%s\n' "$rel" >&2; bad=1
    fi
  done < "$BACKUP_MANIFEST"
  return "$bad"
}

# 受保护数据快照（只记录 size/mtime/mode，不读取 .env 内容）
# 返回码：0=成功；1=find/写入/原子替换任一失败。
# 失败时不产出快照并清理临时文件，调用方不得把"缺失/空快照"当作有效基线。
snapshot_protected() {
  local out="$1"
  local tmp="$out.tmp"
  local raw="$out.raw"
  local p

  # APP_DIR 不可用时不得产出空快照：空对空的 diff 会被误判为"受保护数据未变化"。
  if [[ ! -d "$APP_DIR" ]]; then
    printf '[快照] 项目目录不存在或不是目录：%s\n' "$APP_DIR" >&2
    return 1
  fi

  rm -f -- "$tmp" "$raw" || return 1
  : > "$tmp" || return 1

  for p in "${PROTECTED_PREFIXES[@]}"; do
    [[ -e "$APP_DIR/$p" ]] || continue

    # find 的退出码必须显式捕获：进程替换 <(...) 会吞掉失败退出码，
    # 从而留下"空/残缺但看似有效"的快照。先落盘再判断，失败即整体作废。
    if ! ( cd "$APP_DIR" && find "$p" -mindepth 0 -printf '%y|%s|%T@|%m\0%P\0' ) > "$raw" 2>/dev/null; then
      printf '[快照] find 遍历失败：%s\n' "$p" >&2
      rm -f -- "$tmp" "$raw"
      return 1
    fi
    if ! cat -- "$raw" >> "$tmp"; then
      printf '[快照] 写入快照失败：%s\n' "$out" >&2
      rm -f -- "$tmp" "$raw"
      return 1
    fi
  done
  rm -f -- "$raw"

  # 空快照不得当作成功：受保护路径一个都不存在时无法证明"数据未变化"，
  # 且空对空 diff 会恒等，必须显式拒绝，避免把无效基线当成有效结果。
  if [[ ! -s "$tmp" ]]; then
    printf '[快照] 快照为空（未找到任何受保护路径），拒绝作为有效基线：%s\n' "$out" >&2
    rm -f -- "$tmp"
    return 1
  fi

  if ! mv -f -- "$tmp" "$out"; then
    printf '[快照] 原子替换失败：%s\n' "$out" >&2
    rm -f -- "$tmp"
    return 1
  fi
  return 0
}

# 清理新增普通文件
clean_new_files() {
  local deleted=0 skipped=0 failed=0 rel
  local -a skipped_list=()
  [[ -s "$NEW_FILES" ]] || { FILE_CLEAN_STATE="not_run"; return 0; }

  while IFS= read -r -d '' rel; do
    [[ -z "$rel" ]] && continue
    case "$rel" in ''|/*) skipped_list+=("$rel:bad-format"); skipped=$((skipped+1)); continue;; esac
    case "/$rel/" in */../*) skipped_list+=("$rel:dotdot"); skipped=$((skipped+1)); continue;; esac
    is_protected_rel "$rel" && { skipped_list+=("$rel:protected"); skipped=$((skipped+1)); continue; }

    local target="$APP_DIR/$rel"
    if [[ -L "$target" ]]; then skipped_list+=("$rel:symlink"); skipped=$((skipped+1)); continue; fi
    if [[ ! -e "$target" ]]; then continue; fi
    if [[ ! -f "$target" ]]; then skipped_list+=("$rel:not-regular"); skipped=$((skipped+1)); continue; fi

    # 删除前复核：逐级检查 + inode/size/mtime 比对
    local real
    real="$(readlink -f -- "$target" 2>/dev/null || true)"
    if [[ -z "$real" || "$real" != "$APP_DIR"/* ]]; then
      skipped_list+=("$rel:outside"); skipped=$((skipped+1)); continue
    fi
    local before after
    before="$(stat -c '%i|%s|%Y' -- "$target" 2>/dev/null || true)"
    if ! check_single_path "$rel"; then
      skipped_list+=("$rel:recheck-failed"); skipped=$((skipped+1)); continue
    fi
    after="$(stat -c '%i|%s|%Y' -- "$target" 2>/dev/null || true)"
    if [[ -z "$before" || "$before" != "$after" ]]; then
      skipped_list+=("$rel:changed"); skipped=$((skipped+1)); continue
    fi
    if rm -f -- "$target"; then
      deleted=$((deleted+1))
    else
      failed=$((failed+1))
    fi
  done < "$NEW_FILES"

  printf '[清理-文件] 删除 %d，跳过 %d，失败 %d\n' "$deleted" "$skipped" "$failed" >&2
  if (( ${#skipped_list[@]} > 0 )); then
    printf '%s\n' "${skipped_list[@]}" > "${SKIPPED_LIST:-/dev/null}"
    printf '[清理-文件] 保留项：\n' >&2
    printf '  %s\n' "${skipped_list[@]}" >&2
  fi
  # 返回码语义：0=success，2=partial（有保留项但非失败），1=failure（rm 出错）
  if [[ "$failed" -gt 0 ]]; then FILE_CLEAN_STATE="failure"; return 1; fi
  if [[ "$skipped" -gt 0 ]]; then FILE_CLEAN_STATE="partial"; return 2; fi
  FILE_CLEAN_STATE="success"; return 0
}

# 清理新增空目录（自底向上，仅 rmdir）
clean_new_dirs() {
  local deleted=0 skipped=0 failed=0 rel
  local -a skipped_list=()
  [[ -s "$NEW_DIRS" ]] || { DIR_CLEAN_STATE="not_run"; return 0; }

  # 自底向上：路径越长越深
  while IFS= read -r -d '' rel; do
    [[ -z "$rel" ]] && continue
    case "$rel" in ''|/*) skipped=$((skipped+1)); skipped_list+=("$rel:bad-format"); continue;; esac
    is_protected_rel "$rel" && { skipped=$((skipped+1)); skipped_list+=("$rel:protected"); continue; }
    local target="$APP_DIR/$rel"
    if [[ -L "$target" ]]; then skipped=$((skipped+1)); skipped_list+=("$rel:symlink"); continue; fi
    if [[ ! -d "$target" ]]; then continue; fi
    # rmdir 只删空目录；非空则保留
    if rmdir -- "$target" 2>/dev/null; then
      deleted=$((deleted+1))
    else
      skipped=$((skipped+1)); skipped_list+=("$rel:non-empty")
    fi
  done < <(LC_ALL=C sort -z -r "$NEW_DIRS")

  printf '[清理-目录] 删除 %d，跳过 %d\n' "$deleted" "$skipped" >&2
  if (( ${#skipped_list[@]} > 0 )); then
    printf '%s\n' "${skipped_list[@]}" >> "${SKIPPED_LIST:-/dev/null}"
  fi
  # 返回码语义：0=success，2=partial（非空目录等被保留），1=failure
  if [[ "$skipped" -gt 0 ]]; then DIR_CLEAN_STATE="partial"; return 2; fi
  DIR_CLEAN_STATE="success"; return 0
}

# 单路径逐级检查（用于删除前复核）
check_single_path() {
  local rel="$1" cur="$APP_DIR" part i
  local -a parts
  IFS='/' read -r -a parts <<< "$rel"
  for ((i=0; i<${#parts[@]}; i++)); do
    part="${parts[i]}"
    [[ -z "$part" || "$part" == "." ]] && continue
    cur="$cur/$part"
    [[ -L "$cur" ]] && return 1
  done
  [[ -f "$cur" && ! -L "$cur" ]]
}

# ============================================================
# 回滚：查询 fsu-backend 容器是否存在（fail-closed）
#   - 只根据 docker 查询命令退出码与输出判断，不匹配错误文本
#   - 返回码：0=查询成功且容器存在；2=查询成功且明确不存在；1=无法确认
#     （Docker daemon 不可用/权限不足/超时/输出异常等，全部 fail-closed）
# ============================================================
query_backend_container_presence() {
  local out rc id count
  rc=0
  out="$(docker container ls -a --filter "name=^/fsu-backend$" --format '{{.ID}}' 2>/dev/null)" || rc=$?
  if [[ $rc -ne 0 ]]; then
    printf '[回滚-停止容器] docker 查询容器失败（退出码=%s；Docker daemon 不可用/权限不足/超时等），无法确认容器状态。\n' "$rc" >&2
    return 1
  fi
  # 查询成功且输出为空 → 明确不存在；非空但只有空白 → 无法确认识别（fail-closed）
  if [[ -z "$out" ]]; then
    return 2
  fi
  id="$(printf '%s\n' "$out" | sed '/^[[:space:]]*$/d')"
  if [[ -z "$id" ]]; then
    printf '[回滚-停止容器] docker 查询输出非空但仅含空白，无法确认容器状态。\n' >&2
    return 1
  fi
  count="$(printf '%s\n' "$id" | wc -l | tr -d ' ')"
  if [[ "$count" -ne 1 || "$id" =~ [[:space:]] ]]; then
    printf '[回滚-停止容器] docker 查询输出无法识别（期望单个容器 ID，行数=%s）。\n' "$count" >&2
    return 1
  fi
  return 0
}

# ============================================================
# 回滚：停止新版容器（数据库 schema 补偿前必须先停止写入方）
#   - 容器明确不存在 / 已停止 / 成功停止并确认停止 → 返回 0
#   - Docker 查询失败、状态无法确认、停止命令失败、停止后仍未确认停止 → 返回 1
#   - 不得以 docker inspect 失败直接视为“容器不存在/已停止”
# ============================================================
stop_backend_for_rollback() {
  local qrc=0 state="" src=0 after="" arc=0

  qrc=0
  query_backend_container_presence || qrc=$?
  if [[ "$qrc" -eq 2 ]]; then
    printf '[回滚-停止容器] docker 查询成功且 fsu-backend 容器不存在（未创建或已移除），视为已停止。\n' >&2
    return 0
  fi
  if [[ "$qrc" -ne 0 ]]; then
    printf '[回滚-停止容器失败] 无法确认 fsu-backend 容器是否存在（Docker 查询失败），不能继续数据库操作。\n' >&2
    return 1
  fi

  # 容器存在：检查真实运行状态（inspect 退出码必须为 0，输出必须恰为 true/false）
  src=0
  state="$(docker inspect --format '{{.State.Running}}' fsu-backend 2>/dev/null)" || src=$?
  if [[ $src -ne 0 ]]; then
    printf '[回滚-停止容器失败] 查询 fsu-backend 运行状态失败（退出码=%s）。\n' "$src" >&2
    return 1
  fi
  if [[ "$state" == "false" ]]; then
    printf '[回滚-停止容器] fsu-backend 已处于停止状态（Running=false）。\n' >&2
    return 0
  fi
  if [[ "$state" != "true" ]]; then
    printf '[回滚-停止容器失败] 无法确认 fsu-backend 运行状态（输出=%s）。\n' "${state:-<empty>}" >&2
    return 1
  fi

  # 正在运行：执行停止（compose stop 失败时回退 docker stop；都失败即失败）
  if ! compose stop backend >/dev/null 2>&1; then
    if ! docker stop fsu-backend >/dev/null 2>&1; then
      printf '[回滚-停止容器失败] 无法停止 fsu-backend（compose stop 与 docker stop 均失败）。\n' >&2
      return 1
    fi
  fi

  # 停止后再次确认：必须查询成功且输出恰为 false
  arc=0
  after="$(docker inspect --format '{{.State.Running}}' fsu-backend 2>/dev/null)" || arc=$?
  if [[ $arc -ne 0 ]]; then
    printf '[回滚-停止容器失败] 停止后查询 fsu-backend 运行状态失败（退出码=%s），无法确认已停止。\n' "$arc" >&2
    return 1
  fi
  if [[ "$after" != "false" ]]; then
    printf '[回滚-停止容器失败] 停止后 fsu-backend 状态未确认停止（Running=%s）。\n' "${after:-<empty>}" >&2
    return 1
  fi
  printf '[回滚-停止容器] fsu-backend 已停止（Running=false）。\n' >&2
  return 0
}

# ============================================================
# 回滚：功能004 数据库 schema 补偿
#   - 仅删除：trg_alarms_unresolved_unique_ins / trg_alarms_unresolved_unique_upd
#             ux_alarms_unresolved_key（部分唯一索引，若存在）
#   - 保留 idx_alarms_unresolved_key（普通查询索引）
#   - 不删除/不修改任何 alarms 记录，不恢复旧备份
#   - 单事务执行；失败 ROLLBACK；提交后校验对象不存在、integrity_check=ok、
#     alarms 总行数前后一致；任一失败返回非 0
# ============================================================
rollback_db_schema_compat() {
  if [[ -L "$PROD_DATA_DIR" || ! -d "$PROD_DATA_DIR" ]]; then
    printf '[DB补偿失败] 数据目录不存在或是符号链接：%s\n' "$PROD_DATA_DIR" >&2
    return 1
  fi
  if [[ -L "$PROD_DB" || ! -f "$PROD_DB" || ! -s "$PROD_DB" ]]; then
    printf '[DB补偿失败] 数据库文件不存在、为空或是符号链接：%s\n' "$PROD_DB" >&2
    return 1
  fi
  if ! python3 - "$PROD_DB" <<'PY_ROLLBACK_ALARM_SCHEMA'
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
PY_ROLLBACK_ALARM_SCHEMA
  then
    printf '[DB补偿失败] 功能004 schema 补偿未通过验证。\n' >&2
    return 1
  fi
  return 0
}

# ============================================================
# 回滚：检测旧代码（部署前代码备份）是否包含功能004迁移实现
#   - 依赖部署前生成的 CODE_BACKUP（code.pre-deploy-<STAMP>.tar.gz），
#     该备份是在解压新代码之前从 APP_DIR 打包的旧版本代码。
#   - 输出状态（stdout）：has | no | unknown
#       has     = 旧代码包含 ensureAlarmUnresolvedUniqueness 或功能004对象名称
#       no      = 旧代码结构可识别且不含功能004迁移标记
#       unknown = 备份缺失/损坏/路径不匹配/结构无法识别（调用方必须 fail-closed）
#   - 检测仅读取归档与源码文本，不读写数据库，不改动 APP_DIR。
# ============================================================
detect_rollback_target_feature004() {
  local state
  if [[ "$CODE_BACKUP_READY" != "1" || -L "$CODE_BACKUP" || ! -f "$CODE_BACKUP" || ! -s "$CODE_BACKUP" ]]; then
    printf '[回滚-目标版本检测] 旧代码备份不可用（未生成/缺失/为空/符号链接）：%s → fail-closed\n' \
      "$CODE_BACKUP" >&2
    echo "unknown"
    return 0
  fi
  if ! state="$(python3 - "$CODE_BACKUP" <<'PY_DETECT_ROLLBACK_TARGET_FEATURE004'
import re, sys, tarfile, os

backup = sys.argv[1]
FEATURE_MARKERS = (
    "ensureAlarmUnresolvedUniqueness",
    "trg_alarms_unresolved_unique_ins",
    "trg_alarms_unresolved_unique_upd",
    "ux_alarms_unresolved_key",
)

def finish(state, reason):
    print("[回滚-目标版本检测] " + reason, file=sys.stderr)
    print(state)
    raise SystemExit(0)

def has_feature(text):
    return any(k in text for k in FEATURE_MARKERS)

if not os.path.isfile(backup) or os.path.islink(backup):
    finish("unknown", "旧代码备份不存在或不是普通文件: %s" % backup)

try:
    tf = tarfile.open(backup, "r:gz")
except Exception as e:
    finish("unknown", "无法打开旧代码备份归档: %s" % e)

try:
    members = tf.getmembers()
except Exception as e:
    finish("unknown", "无法读取旧代码备份成员列表: %s" % e)

db_member = None
ts_members = []
seen = set()
for m in members:
    name = m.name
    while name.startswith("./"):
        name = name[2:]
    if name in ("", "."):
        continue
    parts = name.split("/")
    if name.startswith("/") or any(p in ("", ".", "..") for p in parts):
        finish("unknown", "旧代码备份包含非法路径: %r" % m.name)
    if name in seen:
        finish("unknown", "旧代码备份包含重复路径: %r" % name)
    seen.add(name)
    if not (m.isdir() or m.isfile()):
        finish("unknown", "旧代码备份包含非普通文件成员: %r" % m.name)
    if name == "backend/src/models/database.ts":
        db_member = m
    if name.startswith("backend/src/") and name.endswith(".ts"):
        ts_members.append((name, m))

if db_member is None:
    finish("unknown", "旧代码备份中未找到 backend/src/models/database.ts")
if not db_member.isfile() or db_member.issym() or db_member.islnk():
    finish("unknown", "backend/src/models/database.ts 不是普通文件")
if not ts_members:
    finish("unknown", "旧代码备份中没有 backend/src 下的 TypeScript 源文件")

try:
    f = tf.extractfile(db_member)
    if f is None:
        raise IOError("extractfile returned None")
    db_text = f.read(20 * 1024 * 1024).decode("utf-8")
except Exception as e:
    finish("unknown", "无法读取/解码 backend/src/models/database.ts: %s" % e)

if not (re.search(r"\bclass\s+Database\b", db_text)
        and re.search(r"\binitTablesAsync\s*\(", db_text)
        and re.search(r"\bcreateIndexesAsync\s*\(", db_text)):
    finish("unknown", "backend/src/models/database.ts 结构与已知数据库模块不符（无法可靠判定版本）")

if has_feature(db_text):
    finish("has", "旧代码 backend/src/models/database.ts 包含功能004迁移实现或对象名称")

for name, m in ts_members:
    if name == "backend/src/models/database.ts":
        continue
    if not m.isfile() or m.issym() or m.islnk():
        finish("unknown", "旧代码备份成员 %s 不是普通文件" % name)
    try:
        f = tf.extractfile(m)
        if f is None:
            raise IOError("extractfile returned None")
        text = f.read(20 * 1024 * 1024).decode("utf-8")
    except Exception as e:
        finish("unknown", "无法读取/解码旧代码源文件 %s: %s" % (name, e))
    if has_feature(text):
        finish("has", "旧代码源文件 %s 包含功能004迁移实现或对象名称" % name)

finish("no", "旧代码 backend/src 源文件不含功能004迁移实现或对象名称")
PY_DETECT_ROLLBACK_TARGET_FEATURE004
  )"; then
    printf '[回滚-目标版本检测] 解析旧代码备份失败 → fail-closed\n' >&2
    echo "unknown"
    return 0
  fi
  case "$state" in
    has|no) echo "$state" ;;
    *)
      printf '[回滚-目标版本检测] 无法识别的检测结果：%s → fail-closed\n' "$state" >&2
      echo "unknown" ;;
  esac
  return 0
}

# ============================================================
# 容器回滚
# ============================================================
rollback_container() {
  [[ "$DEPLOY_SUCCESS" != "1" ]] || return 0
  if [[ "$CONTAINER_RB_REQUIRED" != "1" && "$CODE_RESTORE_REQUIRED" != "1" ]]; then
    return 0
  fi
  [[ "$ROLLBACK_IN_PROGRESS" == "1" ]] && { printf '[回滚] 已在进行中。\n' >&2; return 1; }
  ROLLBACK_IN_PROGRESS=1
  ROLLBACK_RAN=1

  # ---------- 0) 数据库 schema 补偿（仅当已尝试启动新版容器，migration 可能已执行） ----------
  # 先根据部署前代码备份判断回滚目标（旧代码）是否包含功能004：
  #   no      -> 执行 schema 补偿（删除 004 新增对象）
  #   has     -> 保留 004 对象（旧版本仍需要），只停止新版容器
  #   unknown -> fail-closed：不删除对象、不启动旧版，保留现场
  # 补偿未成功或目标无法判定前禁止恢复旧镜像/启动旧版容器，也禁止继续代码恢复覆盖现场。
  if [[ "$UP_ATTEMPTED" == "1" ]]; then
    local target_feature004=""
    printf '\n[自动回滚-数据库] 检测回滚目标旧代码是否包含功能004...\n' >&2
    target_feature004="$(detect_rollback_target_feature004)"
    if [[ "$target_feature004" == "unknown" ]]; then
      printf '[自动回滚-数据库] 旧代码版本无法可靠判定，按 fail-closed 处理：不删除数据库对象、不启动旧版容器。\n' >&2
      if ! stop_backend_for_rollback; then
        printf '[回滚-停止容器] 无法停止新版容器；保留现场，需人工处理。\n' >&2
      fi
      DB_RB_STATE="failure"
    elif [[ "$target_feature004" == "no" ]]; then
      printf '[自动回滚-数据库] 旧代码不含功能004：停止新版容器并执行功能004 schema 补偿...\n' >&2
      if ! stop_backend_for_rollback; then
        printf '[数据库补偿失败] 无法确认新版容器已停止。保留现场，不启动旧版容器。\n' >&2
        DB_RB_STATE="failure"
      elif ! rollback_db_schema_compat; then
        printf '[数据库补偿失败] 功能004 schema 补偿未通过。保留现场，不启动旧版容器。\n' >&2
        DB_RB_STATE="failure"
      else
        DB_RB_STATE="success"
      fi
    else
      # has：旧代码包含功能004，保留两个触发器与唯一索引
      printf '[自动回滚-数据库] 旧代码包含功能004：保留两个触发器与唯一索引，跳过 schema 补偿；停止新版容器...\n' >&2
      if ! stop_backend_for_rollback; then
        printf '[数据库补偿失败] 无法确认新版容器已停止。保留现场，不启动旧版容器。\n' >&2
        DB_RB_STATE="failure"
      else
        DB_RB_STATE="skipped_target_has_004"
      fi
    fi
  else
    DB_RB_STATE="not_run"
    printf '[回滚] 本次未尝试启动新版容器，无需执行数据库 schema 补偿。\n' >&2
  fi

  if [[ "$UP_ATTEMPTED" == "1" && "$DB_RB_STATE" != "success" && "$DB_RB_STATE" != "skipped_target_has_004" ]]; then
    # 数据库补偿失败或旧代码版本无法判定：不得恢复旧镜像、不得启动旧版容器、不得执行代码恢复（保留现场）
    CONTAINER_RB_STATE="failure"
    CODE_RESTORE_STATE="not_run"
    print_rollback_summary
    rollback_overall_state >/dev/null
    return 1
  fi

  # ---------- 1) 容器回滚 ----------
  if [[ "$CONTAINER_RB_REQUIRED" == "1" ]]; then
    printf '\n[自动回滚-容器] 正在恢复旧生产镜像...\n' >&2
    local container_ok=1
    if [[ -z "$OLD_IMAGE_ID" || -z "$OLD_IMAGE_REF" ]]; then
      printf '[容器回滚失败] 缺少旧镜像 ID 或标签。\n' >&2; container_ok=0
    elif ! docker image inspect "$OLD_IMAGE_ID" >/dev/null 2>&1; then
      printf '[容器回滚失败] 旧镜像不存在。\n' >&2; container_ok=0
    elif ! docker tag "$OLD_IMAGE_ID" "$OLD_IMAGE_REF"; then
      printf '[容器回滚失败] 无法恢复旧镜像标签。\n' >&2; container_ok=0
    elif ! compose up -d --no-deps --no-build backend; then
      printf '[容器回滚失败] Compose 无法恢复旧容器。\n' >&2; container_ok=0
    else
      local restored_image
      restored_image="$(docker inspect fsu-backend --format '{{.Image}}' 2>/dev/null || true)"
      if [[ "$restored_image" != "$OLD_IMAGE_ID" ]]; then
        printf '[容器回滚失败] 镜像 ID 不一致：%s\n' "${restored_image:-unknown}" >&2; container_ok=0
      elif ! verify_running_backend "回滚后"; then
        printf '[容器回滚失败] 回滚后挂载/环境变量/数据库校验未通过。\n' >&2; container_ok=0
      fi
    fi
    if [[ "$container_ok" == "1" ]]; then
      CONTAINER_RB_STATE="success"
      printf '[容器回滚成功] 已恢复旧镜像并通过校验。\n' >&2
    else
      CONTAINER_RB_STATE="failure"
    fi
  else
    CONTAINER_RB_STATE="not_run"
    printf '[回滚] 本次未更新容器，跳过容器回滚。\n' >&2
  fi

  # ---------- 2) 代码恢复（独立于容器状态） ----------
  # restore_code 返回码：0=完全成功，2=代码已恢复但有保留项（partial），其他=失败。
  # 不得用 SKIPPED_LIST 反推 partial —— 保留项也可能来自清理阶段之外。
  if [[ "$CODE_RESTORE_REQUIRED" == "1" ]]; then
    # 显式捕获返回码：不依赖调用方处于 || 上下文（否则 set -e 会在捕获前退出）
    local restore_rc=0
    restore_code || restore_rc=$?
    case "$restore_rc" in
      0) CODE_RESTORE_STATE="success" ;;
      2) CODE_RESTORE_STATE="partial" ;;
      *) CODE_RESTORE_STATE="failure" ;;
    esac
  else
    CODE_RESTORE_STATE="not_run"
  fi

  # ---------- 3) 汇总 ----------
  print_rollback_summary
  local overall
  overall="$(rollback_overall_state)"
  case "$overall" in
    success) return 0;;
    failure) return 1;;
    partial) return 2;;
    *) return 1;;
  esac
}

print_rollback_summary() {
  printf '\n[回滚结果] 数据库=%s 容器=%s 代码=%s 文件清理=%s 目录清理=%s\n' \
    "$DB_RB_STATE" "$CONTAINER_RB_STATE" "$CODE_RESTORE_STATE" "$FILE_CLEAN_STATE" "$DIR_CLEAN_STATE" >&2
}

# 整体状态判定（与原型一致）
rollback_overall_state() {
  if [[ "$CONTAINER_RB_REQUIRED" != "1" && "$CODE_RESTORE_REQUIRED" != "1" ]]; then
    echo "not_run"; return
  fi
  if [[ "$DB_RB_STATE" == "failure" || "$CONTAINER_RB_STATE" == "failure" || "$CODE_RESTORE_STATE" == "failure" \
        || "$FILE_CLEAN_STATE" == "failure" || "$DIR_CLEAN_STATE" == "failure" ]]; then
    echo "failure"; return
  fi
  if [[ "$CONTAINER_RB_STATE" == "partial" || "$CODE_RESTORE_STATE" == "partial" \
        || "$FILE_CLEAN_STATE" == "partial" || "$DIR_CLEAN_STATE" == "partial" ]]; then
    echo "partial"; return
  fi
  # 需要但未执行 → 失败
  if [[ "$CONTAINER_RB_REQUIRED" == "1" && "$DB_RB_STATE" != "success" && "$DB_RB_STATE" != "skipped_target_has_004" ]]; then echo "failure"; return; fi
  if [[ "$CONTAINER_RB_REQUIRED" == "1" && "$CONTAINER_RB_STATE" != "success" ]]; then echo "failure"; return; fi
  if [[ "$CODE_RESTORE_REQUIRED" == "1" && "$CODE_RESTORE_STATE" != "success" ]]; then echo "failure"; return; fi
  echo "success"
}

# ============================================================
# EXIT trap
# ============================================================
on_exit() {
  local rc=$?
  local rb_rc=0

  if [[ "$rc" -ne 0 && "$DEPLOY_SUCCESS" != "1" ]]; then
    if [[ "$CONTAINER_RB_REQUIRED" == "1" || "$CODE_RESTORE_REQUIRED" == "1" ]]; then
      rollback_container || rb_rc=$?
    fi
  fi

  # verify_running_backend() 被信号/异常退出中断时，函数末尾的清理可能不会执行；
  # 此时该函数局部变量仍处于动态作用域，仅清理本次调用生成的规范命名临时文件，
  # 不扫描/不删除其他进程创建的 /tmp/fsu-* 文件；清理失败仅告警，不覆盖退出码。
  if [[ "${__fsu_verify_backend_tmp_active:-0}" == "1" ]]; then
    local verify_tmp_mounts="${mounts_json:-}"
    local verify_tmp_env="${env_json:-}"
    if [[ "$verify_tmp_mounts" =~ ^/tmp/fsu-mounts\.[A-Za-z0-9]{6}\.json$ ]]; then
      if ! rm -f -- "$verify_tmp_mounts" 2>/dev/null; then
        printf '[清理警告] 无法移除临时挂载信息文件：%s\n' "$verify_tmp_mounts" >&2
      fi
    fi
    if [[ "$verify_tmp_env" =~ ^/tmp/fsu-env\.[A-Za-z0-9]{6}\.json$ ]]; then
      if ! rm -f -- "$verify_tmp_env" 2>/dev/null; then
        printf '[清理警告] 无法移除临时环境变量文件：%s\n' "$verify_tmp_env" >&2
      fi
    fi
  fi

  # 临时文件清理（不得覆盖退出码）
  rm -f "${CONFIG_JSON:-}" 2>/dev/null || true
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" && "$WORK_DIR" == /tmp/fsu-deploy-work.* ]]; then
    # 只删除本脚本创建的已知文件，避免不受限 rm -rf
    find "$WORK_DIR" -mindepth 1 -maxdepth 1 -type f -delete 2>/dev/null || true
    rmdir -- "$WORK_DIR" 2>/dev/null || true
  fi

  if [[ $rc -ne 0 ]]; then
    printf '\n[部署中止] 退出码：%s\n' "$rc" >&2
    if [[ "$ROLLBACK_RAN" != "1" ]]; then
      printf '[回滚] 未执行（失败发生在代码替换/容器更新之前，无需回滚）。\n' >&2
    else
      case "$(rollback_overall_state)" in
        success) printf '[回滚] 完全成功。\n' >&2;;
        partial) printf '[回滚] 部分成功 —— 存在未处理项，见上方明细。\n' >&2;;
        *) printf '[回滚] 失败 —— 请人工处理，保留现场。\n' >&2;;
      esac
    fi
    [[ -f "$DB_BACKUP" ]] && printf '[数据库备份] %s\n' "$DB_BACKUP" >&2
    [[ -f "$CODE_BACKUP" ]] && printf '[代码备份] %s\n' "$CODE_BACKUP" >&2
    [[ -n "${BUILD_LOG:-}" && -f "$BUILD_LOG" ]] && printf '[构建日志] %s\n' "$BUILD_LOG" >&2
    if [[ $DEPLOY_STARTED -eq 1 ]]; then
      printf '[提示] 请查看：docker compose -f %s ps && docker logs --tail=100 fsu-backend\n' "$PROD_COMPOSE_FILE" >&2
      if [[ "$DB_RB_STATE" == "failure" ]]; then
        printf '[提示] 自动回滚数据库处理未完成（功能004 schema补偿失败或回滚目标旧代码版本无法判定）：已保留数据库与部署现场，未启动旧版容器。请按 docs/deployment/rollback.md 人工处理。\n' >&2
      elif [[ "$DB_RB_STATE" == "skipped_target_has_004" ]]; then
        printf '[提示] 回滚目标旧代码包含功能004：已保留功能004触发器与唯一索引，未执行 schema 补偿。\n' >&2
      else
        printf '[提示] 自动回滚会在启动旧版容器前执行功能004数据库schema补偿（仅删除新增告警唯一性触发器与部分唯一索引，不改告警数据）。\n' >&2
      fi
    fi
  fi
}
trap on_exit EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# ============================================================
# 参数与运行环境
# ============================================================
[[ -n "$ARCHIVE" ]] || die "请指定代码压缩包。用法：bash $0 /tmp/pt-deploy.tar.gz"
[[ -f "$ARCHIVE" ]] || die "找不到代码压缩包：$ARCHIVE"
ARCHIVE="$(readlink -f "$ARCHIVE")"

[[ "$(id -u)" -eq 0 ]] || die "请使用 root 执行此脚本。"
for cmd in docker python3 tar sha256sum flock mountpoint readlink sort comm find mktemp; do
  command -v "$cmd" >/dev/null 2>&1 || die "缺少命令：$cmd"
done

# 能力探测（不能仅凭命令存在就认定兼容）
python3 -c 'import tarfile, hashlib, sys; assert sys.version_info >= (3,6)' 2>/dev/null \
  || die "python3 版本或 tarfile 不可用（需要 >= 3.6）"
python3 -c 'import sqlite3; print(sqlite3.sqlite_version)' 2>/dev/null \
  || die "python3 标准库 sqlite3 不可用（部署前能力检查失败；回滚数据库补偿依赖 python3 sqlite3）"
printf 'a\0' | sort -z >/dev/null 2>&1 || die "sort 不支持 -z"
comm -z -13 <(printf 'a\0') <(printf 'b\0') >/dev/null 2>&1 || die "comm 不支持 -z"
find "$APP_DIR" -maxdepth 0 -printf '%P\n' >/dev/null 2>&1 || die "find 不支持 -printf"

[[ -d "$APP_DIR" ]] || die "项目目录不存在：$APP_DIR（可用 FSU_APP_DIR 覆盖）"
[[ -f "$COMPOSE_FILE" ]] || die "项目目录缺少 docker-compose.yml：$COMPOSE_FILE"

cd "$APP_DIR"

if [[ -n "${FSU_DATA_DIR:-}" && "$FSU_DATA_DIR" != "$PROD_DATA_DIR" ]]; then
  die "FSU_DATA_DIR 必须为 $PROD_DATA_DIR，当前为：$FSU_DATA_DIR"
fi
export FSU_DATA_DIR="$PROD_DATA_DIR"

unset COMPOSE_PROFILES COMPOSE_PROJECT_NAME 2>/dev/null || true
unset COMPOSE_FILE 2>/dev/null || true
PROD_COMPOSE_FILE="${APP_DIR}/docker-compose.yml"

exec 9>/var/lock/fsu-platform-deploy.lock
flock -n 9 || die "另一个部署任务正在运行，请稍后再试。"

# ============================================================
# 生产数据目录前置检查
# ============================================================
log "检查生产数据盘与数据库"

[[ ! -e "${APP_DIR}/.env" ]] || die "项目根目录存在 .env：${APP_DIR}/.env，拒绝部署。"
mountpoint -q /data || die "/data 不是独立挂载点。"
[[ -d "$PROD_DATA_DIR" ]] || die "生产数据目录不存在：$PROD_DATA_DIR"
[[ ! -L "$PROD_DATA_DIR" ]] || die "生产数据目录不能是符号链接：$PROD_DATA_DIR"
[[ -r "$PROD_DATA_DIR" && -x "$PROD_DATA_DIR" ]] || die "生产数据目录不可访问：$PROD_DATA_DIR"
[[ -w "$PROD_DATA_DIR" ]] || die "生产数据目录不可写：$PROD_DATA_DIR"
[[ -f "$PROD_DB" ]] || die "生产数据库不存在：$PROD_DB"
[[ ! -L "$PROD_DB" ]] || die "生产数据库不能是符号链接：$PROD_DB"
[[ -s "$PROD_DB" ]] || die "生产数据库大小为 0：$PROD_DB"

printf '[数据目录] %s 属主：%s；fsu.db 大小：%s 字节\n' \
  "$PROD_DATA_DIR" "$(stat -c '%U:%G' "$PROD_DATA_DIR" 2>/dev/null || echo unknown)" \
  "$(stat -c '%s' "$PROD_DB" 2>/dev/null || echo unknown)"

case "$(readlink -f "$PROD_DATA_DIR")" in
  "$(readlink -f "$APP_DIR")"/backend/data) die "生产数据目录不能指向项目内 backend/data" ;;
esac

[[ -s "$ENV_FILE" ]] || die "缺少前端地图配置文件：$ENV_FILE"
[[ -s "${APP_DIR}/backend/.env" ]] || die "缺少后端运行环境文件：${APP_DIR}/backend/.env"

# ============================================================
# 工作目录与清单
# ============================================================
WORK_DIR="$(mktemp -d /tmp/fsu-deploy-work.XXXXXX)"
PRE_MANIFEST="$WORK_DIR/pre.manifest"
TARGET_MANIFEST="$WORK_DIR/target.manifest"
NEW_MANIFEST="$WORK_DIR/new.manifest"
NEW_FILES="$WORK_DIR/new.files"
NEW_DIRS="$WORK_DIR/new.dirs"
BACKUP_MANIFEST="$WORK_DIR/backup.manifest"
BACKUP_MANIFEST_RESTORE="$WORK_DIR/backup.restore.manifest"
SKIPPED_LIST="$WORK_DIR/skipped.list"
PROTECTED_BEFORE="$WORK_DIR/protected.before"
PROTECTED_AFTER="$WORK_DIR/protected.after"
KEY_HASHES="$WORK_DIR/key.hashes"

# 统一 tar 排除规则（备份/恢复共用）
TAR_EXCLUDES=(
  --exclude='./.git'
  --exclude='*/.git/*'
  --exclude='./node_modules' --exclude='*/node_modules'
  --exclude='./backend/data' --exclude='./backend/data/*'
  --exclude='./frontend/.env' --exclude='./backend/.env' --exclude='./.env'
  --exclude='./uploads' --exclude='./uploads/*'
  --exclude='./backend/uploads' --exclude='./backend/uploads/*'
  --exclude='./public/uploads' --exclude='./public/uploads/*'
  --exclude='*.log'
)

# ============================================================
# 归档校验（解压前全量检查）
# ============================================================
log "校验发布归档（全量结构检查）"

# 先判断是否需要 strip：标准项目根（含 docker-compose.yml 且 backend/Dockerfile）
STRIP_COMPONENTS=0
if ! tar -tzf "$ARCHIVE" 2>/dev/null | awk -F/ '{print $1}' | grep -qx 'docker-compose.yml'; then
  STRIP_COMPONENTS=1
fi
# 更可靠：由 Python 判断（见下），这里仅作初判
if tar -tzf "$ARCHIVE" 2>/dev/null | sed 's|^\./||' | grep -qx 'docker-compose.yml'; then
  STRIP_COMPONENTS=0
else
  STRIP_COMPONENTS=1
fi

validate_archive "$ARCHIVE" "$STRIP_COMPONENTS" "$TARGET_MANIFEST" \
  || die "归档校验失败（存在不安全或非法成员），已在解压前终止。"

if [[ "$STRIP_COMPONENTS" == "1" ]]; then
  log "识别到单一顶层目录，将剥离一层。"
else
  log "识别到标准项目根，无需剥离。"
fi

# ============================================================
# 备份
# ============================================================
# 备份目录安全检查（防止符号链接 / 非目录 / 路径被替换）：
#   - 已存在且是符号链接 → 拒绝；
#   - 已存在但不是目录 → 拒绝；
#   - 不存在时创建，失败明确报错（不依赖 set -e 隐式处理）；
#   - 创建后再次确认类型；
#   - realpath 必须严格等于 /data/fsu-data/deploy-backups；
#   - 不自动修改属主/权限，不删除/移动/覆盖已有内容。
# ⚠️ 上述检查与后续写入之间仍存在理论竞态，普通 shell 无法彻底消除，
#    依赖 /data 为独立挂载点、BACKUP_DIR 上级目录由 root 控制的前提。
if [[ -L "$BACKUP_DIR" ]]; then
  die "备份目录不能是符号链接：$BACKUP_DIR"
fi
if [[ -e "$BACKUP_DIR" && ! -d "$BACKUP_DIR" ]]; then
  die "备份路径存在但不是目录：$BACKUP_DIR"
fi
if [[ ! -e "$BACKUP_DIR" ]]; then
  if ! mkdir -p -- "$BACKUP_DIR"; then
    die "无法创建备份目录：$BACKUP_DIR"
  fi
fi
if [[ -L "$BACKUP_DIR" || ! -d "$BACKUP_DIR" ]]; then
  die "备份目录不是普通目录：$BACKUP_DIR"
fi
BACKUP_DIR_REAL="$(readlink -f -- "$BACKUP_DIR" 2>/dev/null || true)"
if [[ -z "$BACKUP_DIR_REAL" || "$BACKUP_DIR_REAL" != "/data/fsu-data/deploy-backups" ]]; then
  die "备份目录真实路径不符合预期：$BACKUP_DIR_REAL（必须为 /data/fsu-data/deploy-backups）"
fi

log "备份生产数据库并校验"
python3 - "$DB_BACKUP" "$PROD_DB" <<'PY'
import sqlite3, sys, os
dst_path, src_path = sys.argv[1], sys.argv[2]
src = sqlite3.connect(src_path, timeout=30)
try:
    dst = sqlite3.connect(dst_path, timeout=30)
    try:
        src.backup(dst)
        result = dst.execute("PRAGMA integrity_check").fetchone()[0]
        if result != "ok":
            raise SystemExit("数据库备份完整性检查失败：" + str(result))
        tables = {r[0] for r in dst.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        needed = {"users", "tenants", "devices", "sites"}
        missing = needed - tables
        if missing:
            raise SystemExit("生产库缺少核心表，停止部署：" + ", ".join(sorted(missing)))
        counts = {name: dst.execute(f'SELECT COUNT(*) FROM "{name}"').fetchone()[0]
                  for name in sorted(needed)}
        if any(counts[n] < 1 for n in ("users", "tenants", "devices")):
            raise SystemExit("生产库核心数据为空，停止部署：" + str(counts))
        print("备份完整性：ok；核心表记录数：" + str(counts))
    finally:
        dst.close()
finally:
    src.close()
if not os.path.isfile(dst_path) or os.path.getsize(dst_path) == 0:
    raise SystemExit("数据库备份文件不存在或为空")
PY

log "备份当前项目代码（统一排除规则）"
if ! tar -czf "$CODE_BACKUP" "${TAR_EXCLUDES[@]}" -C "$APP_DIR" .; then
  die "代码备份创建失败，未开始替换代码。"
fi
if [[ ! -s "$CODE_BACKUP" ]]; then
  die "代码备份为空，未开始替换代码。"
fi
CODE_BACKUP_READY=1

log "生成代码备份清单（类型/大小/SHA256）"
generate_backup_manifest "$CODE_BACKUP" "$BACKUP_MANIFEST" || die "备份清单生成失败。"

# 恢复前检查用的路径清单（从备份清单提取；协议与 check_target_paths 一致：kind<TAB>path<NUL>）
python3 - "$BACKUP_MANIFEST" "$BACKUP_MANIFEST_RESTORE" <<'PY_PREP_RESTORE'
import sys
src, dst = sys.argv[1], sys.argv[2]
with open(src, encoding="utf-8") as f, open(dst, "wb") as out:
    for line in f:
        line = line.rstrip("\n")
        if not line:
            continue
        kind, size, h, rel = line.split("\t", 3)
        out.write(kind.encode() + b"\t" + rel.encode("utf-8", "surrogateescape") + b"\0")
print("RESTORE-MANIFEST-OK")
PY_PREP_RESTORE

# ============================================================
# PRE / NEW 清单
# ============================================================
log "生成部署前清单（PRE）"
generate_pre_manifest "$PRE_MANIFEST" || die "PRE 清单生成失败。"

log "计算本次发布新增内容（NEW = TARGET - PRE）"
generate_new_manifest "$PRE_MANIFEST" "$TARGET_MANIFEST" "$NEW_FILES" "$NEW_DIRS" \
  || die "NEW 清单计算失败。"

# NEW 中不得出现受保护路径（第二道防线）
while IFS= read -r -d '' rel; do
  [[ -z "$rel" ]] && continue
  if is_protected_rel "$rel"; then
    die "NEW 清单包含受保护路径：$rel"
  fi
done < "$NEW_FILES"

log "受保护数据快照（恢复前）"
snapshot_protected "$PROTECTED_BEFORE" \
  || die "部署前受保护数据快照生成失败（不能在没有基线的情况下继续）。"

# ============================================================
# 解压前路径安全检查
# ============================================================
log "检查目标路径（解压前）"
check_target_paths "$TARGET_MANIFEST" "解压前" \
  || die "目标路径存在符号链接/类型异常，拒绝解压（fail-closed）。"

# ============================================================
# 解压
# ============================================================
CODE_REPLACE_STARTED=1
CODE_RESTORE_REQUIRED=1
log "解压新代码（已记录替换开始，失败将自动恢复代码目录）"
if ! tar -xzf "$ARCHIVE" -C "$APP_DIR" --strip-components="$STRIP_COMPONENTS" \
    --no-same-owner --no-same-permissions --no-overwrite-dir; then
  die "解压新代码失败，准备恢复代码目录。"
fi
cd "$APP_DIR"

log "检查目标路径（解压后）"
check_target_paths "$TARGET_MANIFEST" "解压后" \
  || die "解压后目标路径异常（可能发生并发替换），准备恢复。"

[[ -s "$ENV_FILE" ]] || die "更新后 frontend/.env 不存在或为空。"
[[ -s "${APP_DIR}/backend/.env" ]] || die "更新后 backend/.env 不存在或为空。"
[[ -s "${APP_DIR}/backend/Dockerfile" ]] || die "更新后缺少 backend/Dockerfile。"

for arg in REACT_APP_AMAP_KEY REACT_APP_AMAP_SECURITY_CODE; do
  grep -Eq "^[[:space:]]*ARG[[:space:]]+$arg([=[:space:]]|$)" "${APP_DIR}/backend/Dockerfile" \
    || die "Dockerfile 缺少构建参数 ARG $arg。"
  grep -Eq "^[[:space:]]*ENV[[:space:]]+$arg=" "${APP_DIR}/backend/Dockerfile" \
    || die "Dockerfile 缺少构建环境变量 ENV $arg。"
done

# ============================================================
# Compose 解析检查
# ============================================================
log "检查 Docker Compose 解析结果"
CONFIG_JSON="$(mktemp /tmp/fsu-compose-config.XXXXXX.json)"
compose config --format json > "$CONFIG_JSON" || die "Compose 配置解析失败。"
verify_compose_config "$CONFIG_JSON" \
  || die "Compose 解析检查未通过，禁止继续部署。"
rm -f "$CONFIG_JSON"; CONFIG_JSON=""

# ============================================================
# 旧镜像保护
# ============================================================
log "记录当前生产容器镜像，建立回滚保护"
CURRENT_RUNNING="$(docker inspect fsu-backend --format '{{.State.Running}}' 2>/dev/null || true)"
[[ "$CURRENT_RUNNING" == "true" ]] || die "当前生产容器未运行，拒绝继续部署。"

OLD_IMAGE_ID="$(docker inspect fsu-backend --format '{{.Image}}' 2>/dev/null || true)"
OLD_IMAGE_REF="$(docker inspect fsu-backend --format '{{.Config.Image}}' 2>/dev/null || true)"
[[ "$OLD_IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]] || die "无法确认当前生产镜像 ID。"
[[ -n "$OLD_IMAGE_REF" && "$OLD_IMAGE_REF" != "<none>:<none>" ]] || die "无法确认当前生产镜像标签。"

ROLLBACK_TAG="fsu-platform-backend:rollback-${STAMP}"
docker tag "$OLD_IMAGE_ID" "$ROLLBACK_TAG" || die "创建回滚镜像标签失败。"
ROLLBACK_IMAGE_ID="$(docker image inspect "$ROLLBACK_TAG" --format '{{.Id}}' 2>/dev/null || true)"
[[ "$ROLLBACK_IMAGE_ID" == "$OLD_IMAGE_ID" ]] || die "回滚标签镜像 ID 不一致。"
log "旧生产镜像保护完成：$ROLLBACK_TAG"

# ============================================================
# 构建
# ============================================================
log "开始构建 backend 镜像"
DEPLOY_STARTED=1
BUILD_LOG="${BACKUP_DIR}/docker-build-${STAMP}.log"

set +e
compose --progress plain build backend 2>&1 | tee "$BUILD_LOG"
PIPE_STATUS=("${PIPESTATUS[@]}")
set -e
BUILD_RC="${PIPE_STATUS[0]:-1}"
TEE_RC="${PIPE_STATUS[1]:-1}"

if [[ "$BUILD_RC" -ne 0 ]]; then
  printf '\n[构建失败] Docker build 退出码：%s\n' "$BUILD_RC" >&2
  printf '[构建日志] %s\n' "$BUILD_LOG" >&2
  tail -n 120 "$BUILD_LOG" >&2 || true
  die "Docker 镜像构建失败。"
fi
[[ "$TEE_RC" -eq 0 ]] || die "构建日志写入失败（tee 退出码：$TEE_RC）。"

# ============================================================
# 启动 + 校验
# ============================================================
log "Docker 镜像构建成功，更新 backend 容器"
UP_ATTEMPTED=1
CONTAINER_RB_REQUIRED=1
if ! compose up -d --no-deps backend; then
  die "容器启动失败（compose up 返回非 0），准备自动回滚。"
fi

log "检查容器运行状态"
RUNNING="$(docker inspect fsu-backend --format '{{.State.Running}}' 2>/dev/null || true)"
[[ "$RUNNING" == "true" ]] || die "fsu-backend 容器未处于运行状态。"

log "等待 backend 容器健康检查通过（最长约 120 秒）"
HEALTHY=0
for ((i=1; i<=60; i++)); do
  HEALTH_STATUS="$(docker inspect fsu-backend --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}' 2>/dev/null || true)"
  case "$HEALTH_STATUS" in
    healthy) HEALTHY=1; log "容器健康检查通过。"; break;;
    unhealthy) die "容器健康检查失败，准备自动回滚。";;
    no-healthcheck)
      RUNNING="$(docker inspect fsu-backend --format '{{.State.Running}}' 2>/dev/null || true)"
      [[ "$RUNNING" == "true" ]] || die "容器未配置健康检查且当前未运行。"
      HEALTHY=1; log "容器未配置 Docker healthcheck，已确认运行状态。"; break;;
    starting) ;;
    *) log "等待容器健康状态：${HEALTH_STATUS:-未知}（${i}/60）";;
  esac
  sleep 2
done
[[ "$HEALTHY" == "1" ]] || die "等待容器健康检查超时，准备自动回滚。"

log "严格校验容器实际挂载、环境变量与数据库文件"
verify_running_backend "部署后" || die "容器实际挂载/环境变量校验未通过，准备自动回滚。"

log "再次检查生产数据库完整性和关键数据"
python3 - "$PROD_DB" <<'PY'
import sqlite3, sys
p = sys.argv[1]
con = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=30)
try:
    result = con.execute("PRAGMA integrity_check").fetchone()[0]
    if result != "ok":
        raise SystemExit("生产数据库完整性检查失败：" + str(result))
    counts = {t: con.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]
              for t in ("users", "tenants", "devices", "sites")}
    if any(counts[t] < 1 for t in ("users", "tenants", "devices")):
        raise SystemExit("生产库关键数据为空：" + str(counts))
    print("生产库完整性：ok；关键表记录数：" + str(counts))
finally:
    con.close()
PY

DEPLOY_SUCCESS=1
log "部署完成"
echo "本次旧生产镜像回滚标签：$ROLLBACK_TAG"
echo "注意：自动回滚会在恢复旧镜像/容器与部署前代码之前，执行功能004数据库schema补偿（仅删除新增告警唯一性触发器与部分唯一索引，不删除业务数据）。"

echo "容器状态："
compose ps
echo
echo "最近启动日志："
docker logs --tail=60 fsu-backend 2>&1 || true
echo
echo "数据库备份：$DB_BACKUP"
echo "代码备份：$CODE_BACKUP"
echo "请登录后台确认租户、设备和地图显示正常。"
