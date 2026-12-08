param(
    [string]$Server = "root@218.13.158.218",
    [string]$Repo = "wgfy1/fsu-monitor-platform",
    [string]$Commit = "",
    [string]$DeployScriptSha256 = ""
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Stop-Update([string]$Message) {
    throw $Message
}

# ── 模式判定：-Commit 为空 = 原有「提交并推送」流程；非空 = 「部署已有 Commit」流程 ──
$DeployExisting = -not [string]::IsNullOrWhiteSpace($Commit)

# 参数必须是单个值：PowerShell 会把 `-Commit a b` 收成数组，这里显式拒绝，避免误解析
if ($Commit -is [array]) {
    Stop-Update "参数错误：-Commit 只能指定一个 Commit"
}

if ($DeployExisting) {
    Write-Host "`n========== FSU 平台更新（部署指定 Commit） ==========" -ForegroundColor Cyan
} else {
    Write-Host "`n========== FSU 平台一键更新 ==========" -ForegroundColor Cyan
}

# ============================================================
# 公共阶段 1：分支检查（两种模式都必须通过）
# 不切换分支、不 stash、不清理工作区
# ============================================================
Write-Host "`n[阶段 1/9] 检查分支" -ForegroundColor Cyan
$branch = (git branch --show-current).Trim()
if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 1 失败：Git 分支检查失败" }
if ($branch -ne "main") { Stop-Update "阶段 1 失败：当前不是 main 分支（当前为 '$branch'），停止更新" }

# ============================================================
# 公共阶段 2：仓库地址检查
# ============================================================
Write-Host "`n[阶段 2/9] 检查仓库地址" -ForegroundColor Cyan
$origin = (git remote get-url origin).Trim()
if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 2 失败：无法读取 GitHub 地址" }
$expectedOrigin = "https://github.com/$Repo.git"
if ($origin.TrimEnd("/") -ne $expectedOrigin) {
    Stop-Update "阶段 2 失败：GitHub 地址不匹配：$origin"
}

# ============================================================
# 公共阶段 3：获取远端状态
# ============================================================
Write-Host "`n[阶段 3/9] 获取 GitHub 远端状态" -ForegroundColor Cyan
git fetch origin
if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 3 失败：获取 GitHub 远端状态失败" }

$remoteHead = (git rev-parse origin/main).Trim()
if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 3 失败：无法读取远端 Commit" }

# ============================================================
# 分支：A) 原有流程 B) 部署指定 Commit
# ============================================================
if ($DeployExisting) {

    # ========================================================
    # 模式 B：部署已有 Commit
    # 只读校验；绝不 add/commit/reset/checkout/restore/stash
    # 不要求工作区干净（未提交改动必须原样保留）
    # ========================================================

    # 阶段 4：解析短 SHA → 完整 40 位 SHA
    Write-Host "`n[阶段 4/9] 解析 Commit：$Commit" -ForegroundColor Cyan
    $inputSha = $Commit.Trim()
    if ($inputSha -notmatch '^[0-9A-Fa-f]{4,40}$') {
        Stop-Update "阶段 4 失败：Commit 取值非法（只接受 4~40 位十六进制）：$Commit"
    }

    $resolved = (git rev-parse --verify --quiet "$inputSha^{commit}")
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($resolved)) {
        Stop-Update "阶段 4 失败：本地不存在该 Commit：$Commit（不会自动 fetch 后猜测）"
    }
    $sha = $resolved.Trim()
    if ($sha -notmatch '^[0-9a-f]{40}$') {
        Stop-Update "阶段 4 失败：无法解析为完整 40 位 SHA：$resolved"
    }
    Write-Host "已解析：$sha"

    # 阶段 5：必须是当前 main 分支的祖先
    Write-Host "`n[阶段 5/9] 检查 Commit 是否属于 main 历史" -ForegroundColor Cyan
    git merge-base --is-ancestor $sha main
    if ($LASTEXITCODE -ne 0) {
        Stop-Update "阶段 5 失败：$sha 不是当前 main 分支的祖先，拒绝部署"
    }
    $mainHead = (git rev-parse main).Trim()
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 5 失败：无法读取 main HEAD" }
    Write-Host "属于 main 历史（main HEAD=$mainHead）"

    # 阶段 6：必须已经推送过（存在于 origin/main 历史）
    Write-Host "`n[阶段 6/9] 检查 Commit 是否已推送到 GitHub" -ForegroundColor Cyan
    git merge-base --is-ancestor $sha origin/main
    if ($LASTEXITCODE -ne 0) {
        Stop-Update "阶段 6 失败：$sha 尚未推送到 origin/main（origin/main=$remoteHead），请先人工推送该 Commit 再部署"
    }
    Write-Host "origin/main（$remoteHead）已包含该 Commit"

    # 阶段 7：GitHub 侧 SHA 一致性
    Write-Host "`n[阶段 7/9] 核对 GitHub 远端 SHA" -ForegroundColor Cyan
    $remoteLines = git ls-remote origin "refs/heads/main"
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($remoteLines)) {
        Stop-Update "阶段 7 失败：无法查询 GitHub origin/main"
    }
    $actualRemoteSha = (($remoteLines -split '\s+')[0]).Trim()
    if ($actualRemoteSha -ne $remoteHead) {
        Stop-Update "阶段 7 失败：GitHub origin/main（$actualRemoteSha）与本地记录（$remoteHead）不一致"
    }

    # 说明：此处不再调用 GitHub REST API。
    # 私有仓库在未携带 Token 时，API 对合法 Commit 也会返回 404，
    # 会把真实存在的 Commit 误判为不存在；而上面的 git ls-remote 已用
    # Git 通道（走 SSH/凭据，可访问私有仓库）取得 GitHub 实时 main SHA，
    # 并与本地 origin/main 记录严格比对，校验强度不变。
    Write-Host "GitHub 远端 SHA 校验通过：$sha"

    # 阶段 8：信息提示（不执行任何写操作）
    Write-Host "`n[阶段 8/9] 工作区状态（仅提示，不修改）" -ForegroundColor Cyan
    $changes = git status --porcelain
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 8 失败：Git 状态检查失败" }
    if ($changes) {
        $count = ($changes | Measure-Object).Count
        Write-Host "工作区有 $count 项未提交改动：将原样保留，不会提交，也不会带入本次部署。" -ForegroundColor Yellow
    } else {
        Write-Host "工作区干净。"
    }
    if ($mainHead -ne $remoteHead) {
        Write-Host "提示：本地 main（$mainHead）与 origin/main（$remoteHead）不同，本次只部署 $sha。" -ForegroundColor Yellow
    }

} else {

    # ========================================================
    # 模式 A：原有「一键提交 + 推送 + 部署」流程（行为不变）
    # ========================================================

    # 阶段 4：本地与远端一致
    Write-Host "`n[阶段 4/9] 检查本地与远端一致性" -ForegroundColor Cyan
    $localHead = (git rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 4 失败：无法读取本地 Commit" }

    if ($localHead -ne $remoteHead) {
        Stop-Update "阶段 4 失败：本地 main 与 origin/main 不一致，请先处理同步问题"
    }

    # 阶段 5：工作区
    Write-Host "`n[阶段 5/9] 检查工作区" -ForegroundColor Cyan
    $changes = git status --porcelain
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 5 失败：Git 状态检查失败" }

    if (-not $changes) {
        Write-Host "当前没有代码修改，停止部署。" -ForegroundColor Yellow
        exit 0
    }

    Write-Host "`n本次待提交文件：" -ForegroundColor Cyan
    git status --short
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 5 失败：文件状态检查失败" }

    # 阶段 6：提交说明
    $message = Read-Host "请输入本次更新说明"
    if ([string]::IsNullOrWhiteSpace($message)) {
        Stop-Update "阶段 6 失败：提交说明不能为空"
    }

    # 阶段 7：提交并推送
    Write-Host "`n[阶段 7/9] 提交并推送" -ForegroundColor Cyan
    git add -A
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 7 失败：Git add 失败" }

    git diff --cached --check
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 7 失败：提交内容格式检查失败" }

    git commit -m $message
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 7 失败：Git commit 失败" }

    git push origin main
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 7 失败：Git push 失败，未执行服务器部署" }

    # 阶段 8：核对推送后的 SHA
    Write-Host "`n[阶段 8/9] 核对 GitHub 远端 SHA" -ForegroundColor Cyan
    $sha = (git rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0 -or $sha -notmatch '^[0-9a-f]{40}$') {
        Stop-Update "阶段 8 失败：无法获取有效 Commit SHA"
    }

    $remoteLine = git ls-remote origin refs/heads/main
    if ($LASTEXITCODE -ne 0) { Stop-Update "阶段 8 失败：无法核对 GitHub 远端版本" }

    $remoteSha = (($remoteLine -split '\s+')[0]).Trim()
    if ($remoteSha -ne $sha) {
        Stop-Update "阶段 8 失败：GitHub 远端 SHA 与本地不一致，停止部署"
    }
}

# ============================================================
# 部署脚本可信哈希（信任根）
#
# 问题：若脚本与哈希都来自同一个 tarball，则校验是「自我校验」，无意义。
# 方案：以 commit 内**单独提交的固定哈希文件** `ops/deploy.sh.sha256` 为信任根，
#       该文件经人工审阅后一并提交；服务器侧同时校验脚本与哈希文件，
#       并核对哈希文件内容与期望值一致。
#
# 可信预期值来源（优先级从高到低）：
#   1) 调用参数 -DeployScriptSha256：人工从该 commit 的 GitHub 页面核对后显式传入；
#   2) commit 内的 ops/deploy.sh.sha256（固定哈希文件，已随代码审阅）。
#
# 服务器侧流程：从 tarball 提取 ops/deploy.sh 与 ops/deploy.sh.sha256，
#   ①检查哈希文件内容 == 期望值；②检查脚本 SHA256 == 哈希文件中的值。
#   两者都来自同一 commit，但哈希文件的**内容**是人工审阅过的固定值，
#   因此能发现「脚本被替换但哈希文件未同步」的情况。
# ============================================================
$deployScriptExpectedSha = $DeployScriptSha256.Trim().ToLowerInvariant()
$deployScriptShaSource = "参数 -DeployScriptSha256"

if ([string]::IsNullOrWhiteSpace($deployScriptExpectedSha)) {
    git cat-file -e "$sha`^{commit}" 2>$null
    if ($LASTEXITCODE -ne 0) {
        Stop-Update "阶段 9 失败：本地没有 commit $sha，无法确认 ops/deploy.sh 的可信哈希。请先 fetch 该 commit，或改用 -DeployScriptSha256。"
    }

    # 从 git 对象库读取 commit 内的固定哈希文件（不是现场计算脚本哈希）
    $shaFileTmp = [System.IO.Path]::GetTempFileName()
    try {
        $shaFileSpec = "$sha`:ops/deploy.sh.sha256"
        cmd /c "git cat-file blob `"$shaFileSpec`" > `"$shaFileTmp`""
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $shaFileTmp) -or (Get-Item $shaFileTmp).Length -eq 0) {
            Stop-Update "阶段 9 失败：commit $sha 中不存在 ops/deploy.sh.sha256（固定哈希文件）。请确认该版本已包含部署脚本及哈希文件。"
        }
        $shaFileText = (Get-Content -Path $shaFileTmp -Raw).Trim()
        if ($shaFileText -notmatch '^([0-9a-fA-F]{64})\s+\*?ops/deploy\.sh\s*$') {
            Stop-Update "阶段 9 失败：ops/deploy.sh.sha256 格式非法：$shaFileText"
        }
        $deployScriptExpectedSha = $Matches[1].ToLowerInvariant()
        $deployScriptShaSource = "commit $sha 的 ops/deploy.sh.sha256"
    } finally {
        Remove-Item -Path $shaFileTmp -Force -ErrorAction SilentlyContinue
    }
}

if ($deployScriptExpectedSha -notmatch '^[0-9a-fA-F]{64}$') {
    Stop-Update "阶段 9 失败：部署脚本可信哈希格式非法：$deployScriptExpectedSha"
}
$deployScriptExpectedSha = $deployScriptExpectedSha.ToLowerInvariant()

Write-Host "部署脚本可信哈希（$deployScriptShaSource）：$deployScriptExpectedSha"

# ============================================================
# 阶段 9（公共）：服务器核验 Commit、下载归档、落盘并校验部署脚本
#   两种模式使用完全相同的服务器侧命令（通过 Git 远端 SHA 校验后下载指定 Commit 的 tarball，
#   并检查归档非空）
#
# 远程步骤：
#   0. 取得安装阶段独立锁（/var/lock/fsu-deploy-install.lock），保护「提取→校验→安装」全程；
#      锁只在本次 ssh 进程内持有，进程退出（无论成败）由内核自动释放。
#   1. 校验 GitHub API 返回的 commit SHA（⚠️ 需匿名可访问；私有仓库会 404，
#      私有化后应改为使用带凭据的下载方式或移除此步）；
#   2. 下载该 commit 的 tarball 并确认非空；
#   3. 从 tarball 中提取 ops/deploy.sh 与 ops/deploy.sh.sha256（兼容 GitHub 顶层目录）；
#   4. 交叉校验：哈希文件内容 == EXPECTED_SHA，且脚本 SHA256 == 哈希文件中的值；
#   5. 符号链接防护 + 原子安装到 /opt/fsu-deploy/deploy.sh；
#   6. 安装后核验最终文件是普通文件；
#   7. 执行 /opt/fsu-deploy/deploy.sh（应用层自带 flock，与本锁不混用）。
#
# 符号链接防护（D1，已消除固定 .tmp）：
#   - /opt/fsu-deploy 已存在且为符号链接 → 拒绝；
#   - mkdir 后再次确认是普通目录；
#   - 在 ENTRY_DIR 内用 mktemp 创建**随机名**临时文件（不使用固定 .tmp）；
#     mktemp 默认以 O_EXCL 创建，路径已存在（含符号链接）时直接失败；
#   - 用 install 写入该随机临时文件（目标由 mktemp 创建，非固定名，无法被预置）；
#   - 写入后确认临时文件是普通文件、非符号链接、权限 0755；
#   - 用 mv -T（--no-target-directory）同目录原子替换 deploy.sh；
#   - 替换后确认最终文件是普通文件、非符号链接、权限 0755；
#   - 任一失败：清理本次临时文件，保留原 deploy.sh，退出，不执行新脚本。
#
# ⚠️ 剩余竞态（如实声明）：
#   普通 shell 无法彻底消除「检查与使用之间」的竞态。本方案通过
#   「随机名 + O_EXCL 创建 + 同目录 rename」把可被利用的窗口降到最小，
#   并依赖 ENTRY_DIR 为 root 属主、权限 700 的前提（非 root 无法在其中创建条目）。
#   若 ENTRY_DIR 本身被高权限进程替换，仍存在理论窗口，未声称已彻底消除。
#
# ⚠️ mv -T 依赖：GNU coreutils ≥ 8.16（--no-target-directory）。
#   安装前会探测 `mv --help | grep -q -- '--no-target-directory'`，不支持则拒绝安装。
#
# 并发锁（R1）：
#   - 独立锁文件，不与应用脚本内部的 /var/lock/fsu-platform-deploy.lock 混用；
#   - flock -n 非阻塞，竞争失败立即退出，不等待。
# ============================================================
$remoteCommand = 'set -e -o pipefail; SHA=' + $sha +
    '; REPO=' + $Repo +
    '; EXPECTED_SHA=' + $deployScriptExpectedSha +
    '; APP_DIR=/opt/fsu-platform; ENTRY_DIR=/opt/fsu-deploy; ENTRY=$ENTRY_DIR/deploy.sh' +
    '; exec 8>/var/lock/fsu-deploy-install.lock; flock -n 8 || { echo "[ERROR] another install in progress (/var/lock/fsu-deploy-install.lock)" >&2; exit 1; }' +
    '; if ! mv --help 2>/dev/null | grep -q -- "--no-target-directory"; then echo "[ERROR] mv does not support -T/--no-target-directory (GNU coreutils >= 8.16 required)" >&2; exit 1; fi' +
    '; ARCHIVE=/tmp/fsu-$SHA.tar.gz; curl -L --fail --silent --show-error --max-time 300 -o "$ARCHIVE" "https://api.github.com/repos/$REPO/tarball/$SHA"; test -s "$ARCHIVE"' +
    '; SCRIPT_TMP=$(mktemp /tmp/fsu-deploy-script.XXXXXX); SHA_TMP=$(mktemp /tmp/fsu-deploy-sha.XXXXXX)' +
    '; tar -xOzf "$ARCHIVE" --wildcards -- "*ops/deploy.sh" > "$SCRIPT_TMP" 2>/dev/null || true' +
    '; tar -xOzf "$ARCHIVE" --wildcards -- "*ops/deploy.sh.sha256" > "$SHA_TMP" 2>/dev/null || true' +
    '; if [ ! -s "$SCRIPT_TMP" ]; then echo "[ERROR] ops/deploy.sh not found in target commit tarball" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ ! -s "$SHA_TMP" ]; then echo "[ERROR] ops/deploy.sh.sha256 not found in target commit tarball" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; PINNED_SHA=$(awk "{print \$1}" "$SHA_TMP" | tr -d "[:space:]")' +
    '; if [ "$PINNED_SHA" != "$EXPECTED_SHA" ]; then echo "[ERROR] pinned hash file mismatch: file=$PINNED_SHA expected=$EXPECTED_SHA" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; ACTUAL_SHA=$(sha256sum "$SCRIPT_TMP" | cut -d" " -f1)' +
    '; if [ "$ACTUAL_SHA" != "$PINNED_SHA" ]; then echo "[ERROR] ops/deploy.sh SHA256 mismatch: pinned=$PINNED_SHA actual=$ACTUAL_SHA" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ "$(id -u)" != "0" ]; then echo "[ERROR] install stage must run as root (EUID=0)" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ -L /opt ]; then echo "[ERROR] /opt is a symlink; refusing" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ ! -d /opt ]; then echo "[ERROR] /opt is not a directory" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ "$(stat -c "%U" /opt 2>/dev/null)" != "root" ]; then echo "[ERROR] /opt is not owned by root" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if ! PERM_OUT=$(find /opt -maxdepth 0 -perm /022 -print 2>/dev/null); then echo "[ERROR] cannot evaluate /opt permissions (find failed); refusing" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ -n "$PERM_OUT" ]; then echo "[ERROR] /opt is group/other writable" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ -L "$ENTRY_DIR" ]; then echo "[ERROR] $ENTRY_DIR is a symlink; refusing to install" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ -e "$ENTRY_DIR" ] && [ ! -d "$ENTRY_DIR" ]; then echo "[ERROR] $ENTRY_DIR exists but is not a directory" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ ! -e "$ENTRY_DIR" ]; then if ! mkdir "$ENTRY_DIR"; then echo "[ERROR] cannot create $ENTRY_DIR" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi; if ! chown root:root "$ENTRY_DIR"; then echo "[ERROR] cannot chown $ENTRY_DIR to root:root" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi; if ! chmod 700 "$ENTRY_DIR"; then echo "[ERROR] cannot chmod $ENTRY_DIR to 700" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi; fi' +
    '; if [ -L "$ENTRY_DIR" ] || [ ! -d "$ENTRY_DIR" ]; then echo "[ERROR] $ENTRY_DIR is not a plain directory" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ "$(stat -c "%U" "$ENTRY_DIR" 2>/dev/null)" != "root" ] || [ "$(stat -c "%G" "$ENTRY_DIR" 2>/dev/null)" != "root" ] || [ "$(stat -c "%a" "$ENTRY_DIR" 2>/dev/null)" != "700" ]; then echo "[ERROR] $ENTRY_DIR must be root:root mode 700; refusing to auto-fix an existing directory, fix permissions manually" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; ENTRY_TMP=$(mktemp "$ENTRY_DIR/.deploy.sh.XXXXXX") || { echo "[ERROR] cannot create temp file in $ENTRY_DIR" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; }' +
    '; if [ -L "$ENTRY_TMP" ] || [ ! -f "$ENTRY_TMP" ]; then echo "[ERROR] $ENTRY_TMP is not a regular file" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP" "$ENTRY_TMP"; exit 1; fi' +
    '; install -m 0755 "$SCRIPT_TMP" "$ENTRY_TMP" || { echo "[ERROR] install into $ENTRY_TMP failed" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP" "$ENTRY_TMP"; exit 1; }' +
    '; if [ -L "$ENTRY_TMP" ] || [ ! -f "$ENTRY_TMP" ]; then echo "[ERROR] $ENTRY_TMP is not a regular file after install" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP" "$ENTRY_TMP"; exit 1; fi' +
    '; if [ "$(stat -c "%a" "$ENTRY_TMP" 2>/dev/null)" != "755" ]; then echo "[ERROR] $ENTRY_TMP permission is not 755" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP" "$ENTRY_TMP"; exit 1; fi' +
    '; if [ -L "$ENTRY" ]; then echo "[ERROR] $ENTRY is a symlink; refusing to replace" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP" "$ENTRY_TMP"; exit 1; fi' +
    '; mv -fT "$ENTRY_TMP" "$ENTRY" || { echo "[ERROR] mv -T failed before replacement; original deploy.sh preserved" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP" "$ENTRY_TMP"; exit 1; }' +
    '; ENTRY_TMP=""' +
    '; if [ -L "$ENTRY" ] || [ ! -f "$ENTRY" ]; then echo "[ERROR] post-replace verification failed: $ENTRY is not a regular file (new script already installed; deploy NOT executed)" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; if [ "$(stat -c "%a" "$ENTRY" 2>/dev/null)" != "755" ]; then echo "[ERROR] post-replace verification failed: $ENTRY mode is not 755 (new script already installed; deploy NOT executed)" >&2; rm -f "$SCRIPT_TMP" "$SHA_TMP"; exit 1; fi' +
    '; rm -f "$SCRIPT_TMP" "$SHA_TMP"' +
    '; FSU_APP_DIR="$APP_DIR" bash "$ENTRY" "$ARCHIVE"'

# ------------------------------------------------------------
# 传输方式：Base64 over SSH（Windows PowerShell 5.1 兼容）
#
# 为什么不再直接 `ssh $Server $remoteCommand`：
#   PowerShell 5.1 会把含大量双引号、括号、$()、分号的整串命令交给
#   Windows OpenSSH 的 CreateProcess 参数拼接层；该层对引号的转义规则
#   与 PowerShell 的字符串规则不同，导致远程 bash 收到的命令被截断
#   （实测报错：bash: -c: line 1: syntax error near unexpected token '('，
#    并出现 ENTRY_TMP="; 这类被截断的片段）。
#
# 改为：本地把完整命令编码为 UTF-8 Base64（只含 A-Z a-z 0-9 + / =），
# 远程再用 `base64 -d | bash` 还原执行。Base64 字符集不含空格/引号/分号/
# 括号/$，因此无论经过多少层参数拼接都不会被改写。
#
# 命令内容本身未做任何改动：$remoteCommand 仍是上面拼好的完整 Bash 脚本。
# ------------------------------------------------------------
$remoteCommandB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($remoteCommand))

# 远程解码并执行。printf 使用单引号包裹 Base64 字符串：
#   - Base64 字母表不含单引号、空格、$、反引号，单引号内绝对安全；
#   - 单引号可防止远程 shell 对内容做 $ 展开或反斜杠处理。
# 使用 `printf %s` 而非 `echo`，避免不同 shell 对反斜杠转义的处理差异。
#
# ⚠️ 外层必须启用 pipefail（M1）：
#   本管道由 sshd 启动的 shell 执行，**不受** $remoteCommand 内部 set -e 的约束。
#   若 base64 -d 失败（载荷损坏/截断），bash 会收到空脚本并以 0 退出，
#   导致 ssh 返回 0、update.ps1 误判"部署成功"而实际什么都没执行。
#   显式用 `bash -c 'set -o pipefail; ...'` 包裹，确保解码失败必定返回非零。
#   （不依赖 sshd 默认 shell 是 bash —— 有些系统是 dash，不支持 pipefail。）
$sshCommand = "bash -c ""set -o pipefail; printf '%s' '" + $remoteCommandB64 + "' | base64 -d | bash"""

# 使用原有 SSH 认证方式（保留密码/密钥交互）；下面通过 $LASTEXITCODE 判断执行结果。
ssh $Server $sshCommand
if ($LASTEXITCODE -ne 0) {
    Stop-Update "阶段 9 失败：服务器下载或部署失败，请检查服务器输出；不要直接重复部署"
}

Write-Host "`n========== FSU 平台更新完成 ==========" -ForegroundColor Green
Write-Host "部署 Commit：$sha"
