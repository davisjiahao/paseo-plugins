#!/usr/bin/env bash
# 对当前 checkout 的候选快进执行只读检查，任何取证命令失败都阻断。
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; } # 统一输出不可继续的预检原因
repo=.; base=main; branch=; backup_dir= # 缺省使用当前 checkout 与 main
locked_specs=() # 参数按 Git 仓根的相对路径解释
while (($#)); do # 逐项解析参数并保留路径原始字节
  case "$1" in # 识别限定的预检入口参数
    --repo|--base|--branch|--backup-dir) # 这些选项必须紧跟单个参数
      (($# >= 2)) && [[ -n $2 && $2 != --* ]] || die "缺少 $1 的参数" # 避免吞掉下一个选项
      case "$1" in # 把值写入对应字段
        --repo) repo=$2 ;; # 指定需检查的 checkout
        --base) base=$2 ;; # 指定计划合入的目标 ref
        --branch) branch=$2 ;; # 指定候选 ref
        --backup-dir) backup_dir=$2 ;; # 指定建议备份路径
      esac # 完成单值分派
      shift 2 ;; # 消费当前选项和值
    --locked-specs) # 连续参数都是锁定规格路径
      shift # 进入路径列表
      [[ ${1:-} && $1 != --* ]] || die "--locked-specs 至少需要一个路径" # 缺少证据时退出
      while (($#)) && [[ $1 != --* ]]; do locked_specs+=("$1"); shift; done ;; # 保留带空格的完整相对路径
    -h|--help) printf '%s\n' 'replay-merge-preflight.sh [--repo PATH] [--base REF] --branch REF [--locked-specs FILE ...] [--backup-dir DIR]'; exit 0 ;; # 输出命令用法
    *) die "无法识别参数 $1" ;; # 拒绝拼错的参数
  esac # 完成当前选项解析
done # 完成全部参数解析
[[ -n $branch ]] || die "必须提供 --branch" # 预检必须绑定到候选提交
[[ -z $backup_dir || $backup_dir = /* ]] || backup_dir="$PWD/$backup_dir" # 相对备份路径按调用目录固定
cd -- "$repo" # 定位实际合入 checkout
repo=$(git rev-parse --show-toplevel) # 获取工作树根目录
cd -- "$repo" # 将状态和规格路径固定在该仓根
base_sha=$(git rev-parse --verify --end-of-options "$base^{commit}") # 固定目标提交防止运行期间 ref 漂移
branch_sha=$(git rev-parse --verify --end-of-options "$branch^{commit}") # 固定计划合入的提交
fork=$(git merge-base "$base_sha" "$branch_sha") || die "NO_COMMON_ANCESTOR：无法确定共同祖先" # 没有共享历史时无法 replay
printf 'BASE %s %s\nBRANCH %s %s\nANCESTOR %s\n' "$base" "$base_sha" "$branch" "$branch_sha" "$fork" # 输出精确待合入关系
blocked=0 # 汇总失败并尽量输出所有路径诊断
checkout_sha=$(git rev-parse --verify HEAD) # 核实实际 checkout 的提交
if [[ $checkout_sha != "$base_sha" ]]; then # 当前 checkout 必须检出目标提交
  printf '%s\n' 'CHECKOUT_MISMATCH：HEAD 与 base 提交不一致' # 保留目标工作树不匹配的原因
  blocked=1 # 拒绝按错误 checkout 中的文件证据放行
fi # 结束工作区核验
if [[ $fork = "$base_sha" ]]; then # 共同祖先是 base 时才支持直接快进
  printf 'FAST_FORWARD %s..%s\n' "$base_sha" "$branch_sha" # 打印可复验的快进区间
else # 双边历史需人工处理后重新运行
  printf '%s\n' 'NON_FAST_FORWARD：需要先线性 replay，再重新预检' # 继续打印涉及路径后以非零退出
  blocked=1 # 阻断当前快进
fi # 结束祖先关系裁决

scratch=$(mktemp -d "${TMPDIR:-/tmp}/replay-preflight.XXXXXX") # 临时保存 NUL 分隔的 Git 路径和目标 blob
trap 'rm -rf -- "$scratch"' EXIT # 仅回收由本脚本创建的临时证据
git diff --name-only --no-renames -z "$fork" "$branch_sha" -- > "$scratch/paths" # 删除和新增分别列出，覆盖重命名目标路径
printf '%s\n' 'PATHS 候选变更与目标 checkout 交叉检查' # 即使无变更也报告检查范围
while IFS= read -r -d '' file; do # Git 路径可包含空格和换行
  printf 'TARGET %q\n' "$file" # 使用 shell 转义使证据和路径可还原
  if ! git diff --quiet "$fork" "$base_sha" -- ":(literal)$file"; then # 核对目标分支从共同祖先起的同路径变动
    printf 'OVERLAP %q\n' "$file" # 提示双方都触及的文件
    blocked=1 # 重叠或无法完成交叉检查需人工复核
  fi # 结束双边路径对账
  tracked_status=$(git --no-optional-locks status --porcelain --untracked-files=no -- ":(literal)$file") # Git 状态命令失败时直接阻断
  if [[ $tracked_status ]]; then # 拦截目标路径的已跟踪本地改动
    printf 'TRACKED_DIRTY %q\n' "$file" # 报告与候选路径碰撞的本地改动
    blocked=1 # 保留目标 checkout 的工作
  fi # 结束已跟踪状态检查
  incoming=$(git ls-tree --full-tree "$branch_sha" -- ":(literal)$file") # 精确查询是否有即将写入的 blob
  [[ $incoming ]] || continue # 删除文件没有待写入字节
  parent=$file # 从文件路径向上检查其父目录
  while [[ $parent = */* ]]; do # 覆盖未跟踪文件或符号链接占用父路径
    parent=${parent%/*} # 取得下一层父路径
    if [[ -L $parent || ( -e $parent && ! -d $parent ) ]]; then # 父路径无法安全承接候选子文件
      if git cat-file -e "$base_sha:$parent" 2>/dev/null && [[ ! -d $parent || -L $parent ]]; then continue 2; fi # 已跟踪的祖先文件由自己的删除条目及状态检查覆盖
      printf 'PATH_COLLISION %q -> %q\n' "$file" "$parent" # 输出产生阻塞的祖先
      blocked=1 # 避免路径指向其他目录
    fi # 完成一层父目录检查
  done # 完成父目录检查
  [[ -e $file || -L $file ]] || continue # checkout 中没有同名目标
  tracked=$(git ls-files -- ":(literal)$file") # 读取索引中的目标路径
  if [[ -n $tracked ]] && git cat-file -e "$base_sha:$file" 2>/dev/null; then # 已跟踪目录转文件时仍要保护其中的未跟踪字节
    untracked=$(git ls-files --others -- ":(literal)$file") # 包含 Git 默认可能覆盖的 ignored 文件
    if [[ -z $untracked ]]; then continue; fi # 其余改动由前面的状态检查覆盖
  fi # 结束已跟踪路径与目录转换检查
  if [[ $incoming = 100* && -f $file && ! -L $file ]] && git cat-file blob "$branch_sha:$file" > "$scratch/blob" && cmp -s -- "$file" "$scratch/blob"; then # 两侧均为普通文件且逐字节一致时才允许备份后快进
    printf 'IDENTICAL %q\n' "$file" # 输出已实证的同路径一致结论
    dest="${backup_dir:-${TMPDIR:-/tmp}/replay-preflight-backup}/$file" # 默认建议备份到仓外临时目录
    printf 'mkdir -p -- %q && (set -o noclobber; cat -- %q > %q) && cmp -s -- %q %q\n' "${dest%/*}" "$repo/$file" "$dest" "$repo/$file" "$dest" # 只打印命令并防覆盖已有备份
  else # 内容分歧、非普通路径或读取异常均阻断
    printf 'UNTRACKED_DIVERGED %q\n' "$file" # 无法证明字节等价的实际碰撞
    blocked=1 # 禁止把这类本地内容交给快进处理
  fi # 完成未跟踪数据校验
done < "$scratch/paths" # 从已验证成功的 Git 输出读取路径

for spec in ${locked_specs[@]+"${locked_specs[@]}"}; do # 兼容 macOS 自带 Bash 的空数组与 nounset
  if [[ -z $spec || $spec = /* || /$spec/ = */../* || ! -f $spec || -L $spec ]]; then # 要求仓根相对路径上的本地常规文件
    printf 'SHA256_MISMATCH %q (无法读取规格)\n' "$spec" # 将缺失或类型不符归到锁定规格失败
    blocked=1 # 规格缺证据不可放行
    continue # 检查剩余规格文件
  fi # 结束规格输入验证
  incoming=$(git ls-tree --full-tree "$branch_sha" -- ":(literal)$spec") # 按原始路径查询候选树条目
  base_entry=$(git ls-tree --full-tree "$base_sha" -- ":(literal)$spec") # 同样从固定基线提交读取树模式和对象
  incoming=${incoming%%$'\t'*} # 只解析首个制表符前的树条目头，保留路径特殊字符支持
  base_entry=${base_entry%%$'\t'*} # 将基线树头与显示路径分离
  regular='^(100644|100755) blob ([a-f0-9]+)$' # 仅允许普通文件的精确 Git 模式和 blob 对象
  if [[ ! $incoming =~ $regular ]]; then # 同 blob 的软链也不得通过锁定规格检查
    printf 'LOCKED_SPEC_NOT_REGULAR_FILE %q (candidate)\n' "$spec" # 输出独立于 SHA 的候选类型诊断
    blocked=1 # 阻止规格在快进时改变类型
    continue # 类型不符时不报告内容匹配
  fi # 候选模式验证完成
  git cat-file blob "${BASH_REMATCH[2]}" > "$scratch/blob" # 根据已核验的对象 ID 读取候选字节
  before=$(shasum -a 256 < "$spec") # 对本地锁定规格的原始字节取指纹
  if [[ $base_entry ]]; then # 基线允许不存在该规格，保留未跟踪锁定稿的已有工作流
    if [[ ! $base_entry =~ $regular ]]; then # 已跟踪的基线条目同样必须为普通文件
      printf 'LOCKED_SPEC_NOT_REGULAR_FILE %q (base)\n' "$spec" # 明确区分基线类型异常
      blocked=1 # 禁止与非普通文件基线比较
      continue # 类型不合规不报告 SHA 通过
    fi # 基线模式验证完成
    git cat-file blob "${BASH_REMATCH[2]}" > "$scratch/base-blob" # 根据基线对象 ID 读取原始字节
    base_digest=$(shasum -a 256 < "$scratch/base-blob") # 核验已提交的基线内容
    if [[ $base_digest != "$before" ]]; then # 本地锁定稿与已提交的版本必须一致
      printf 'SHA256_MISMATCH %q local=%s base=%s\n' "$spec" "${before%% *}" "${base_digest%% *}" # 记录实际基线漂移
      blocked=1 # 即使候选与本地一致也禁止覆盖已锁定基线
      continue # 跳过候选匹配诊断
    fi # 已跟踪规格的本地与基线一致
  fi # 完成可选基线核验
  after=$(shasum -a 256 < "$scratch/blob") # 对候选提交的原始 blob 取指纹
  if [[ $before = "$after" ]]; then # 只有摘要完全相等才报告一致
    printf 'SHA256_MATCH %q %s\n' "$spec" "${before%% *}" # 输出用于关闭验收的 64 位十六进制摘要
  else # 规格已漂移，提供两侧指纹定位
    printf 'SHA256_MISMATCH %q local=%s branch=%s\n' "$spec" "${before%% *}" "${after%% *}" # 输出可重算的对比证据
    blocked=1 # 阻断规格分歧
  fi # 结束单份锁定规格的指纹核验
done # 完成全量锁定规格检查
exit "$blocked" # 0 表示检查通过，1 表示需要保留现场并处理阻塞
