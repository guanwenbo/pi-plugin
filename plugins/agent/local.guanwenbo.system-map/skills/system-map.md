---
name: system-map
description: 用户要给某个 Java/JSF（或前端、Python）仓库做「系统能力地图 / 系统地图 / 让 agent 快速看懂这个系统 / 整理对外接口清单」时使用。产出 doc/system-map/ 下的 MAP.md、模块页、index.json，并自检通过。
---

# System Map · 系统能力地图

给一个历史仓库生成一份**可提交、可重生成**的能力地图，让后续 agent 先看地图再读代码，
不用每次重新理解整个系统。地图是**导航**，不是文档。

## 何时使用

- 用户说「给 X 系统做能力地图 / 系统地图」「agent 每次都要重新理解这个系统」「列一下对外有哪些 JSF/Color 接口」。
- 要在陌生仓库里定位「某个能力在哪个类」。
- 不适用：只查某个接口在哪（直接 grep 更快）；只想读代码问问题。

## 不要问用户什么（形态是固定的）

- **不要问「落成什么形态 / Markdown 还是 HTML / 放 docs 还是 doc」**——产物固定就是下面那四样（`doc/system-map/`），直接产出，别发选择题。
- **不要问「用哪个分支」**——默认 `master`，用户说了才换。
- **只有这两种情况才问**：① 用户没说清是哪个仓库（路径不明）；② 用户明确要另一种形态（那就在固定产物之外追加，不替代）。
- 用户要可视化（架构图/脑图）时，作为**附加**另出一张图，地图本身不动。

## 产物（目标仓库内）

```
doc/system-map/
├── MAP.md            系统卡：定位 / 分层职责 / 入口统计 / 模块清单 / 用法 / 更新方式
├── modules/<模块>.md  按模块聚合的能力卡片（除人工复核过的，其余标「待人工复核」）
├── modules.json      **仓库级配置**：模块归类规则 / 中文名 / 分组 / reviewed（第一次要写）
├── index.json        入口清单 + digest（链路里程碑/表/缓存 key/开关/下游/MQ/flow_ref/风险点）
├── smlib.py          公共库：自动发现源码根、读 modules.json、模块匹配
├── {scan,chain,condense,render_module,verify,refresh}.py   脚本，可重复运行
└── .gitignore        忽略 chains.json（中间产物，1MB+）
```

### `modules.json`（换仓库必须写）

```json
{"modules":[{"id":"lottery","cn":"订单抽奖","group":"玩法域","match":"lottery|抽奖"}],
 "reviewed":["lottery"]}
```
- `modules` 按顺序正则匹配（作用在 入口类名 + 路径 + 方法名 + topic 的小写串上），先匹配先赢；
- 匹配不到 → 退化成 `auto_module`（类名去 Provider/Controller/Listener/Service 等后缀，小写）；
- **不要写死某个仓库的模块规则进脚本**；脚本里没有任何仓库专有名词（`smlib.java_roots` 自动扫 `*/src/main/java`）。

## 硬规则（违反会返工）

1. **基线一律 `origin/master`**：`git fetch origin master` 后用 `git worktree add` 快照读，绝不扫用户当前分支（可能是 `pre`/功能分支）。
2. **目录用 `doc/system-map`**，不要用 `docs/`——很多仓库 `.gitignore` 忽略了 `/docs/`。先用 `git check-ignore -v doc/system-map/MAP.md` 验证。
3. **只写导航**：入口坐标 + 一句话职责 + 链路里程碑 + 表/缓存 key/开关/下游/MQ + 风险点。不写业务规则、字段含义、SQL、算法。
4. **不做会过期的派生表**：不要存「类 → 模块」映射（共享常量/工具/枚举本来就没归属，而且天天变）。
5. 机器可枚举的（入口、坐标、链路、表、开关）全部由脚本产出；人只补「一句话职责」和「踩坑边界」。

## 流程

0. **定基线分支**：默认 `master`；用户明确说了「基于 xxx 分支分析」就用那个分支。
   先拉最新：`git -C <repo> fetch origin <base_branch>`，用 `git rev-parse origin/<base_branch>` 拿到 sha。
1. **拿脚本**：调工具 `plugin_local_guanwenbo_system_map_system_map_scripts`（`{action:"path"}`，工具需先用 ToolSearch 激活）拿到内置 `scripts/` 绝对路径；
   仓库里已有 `doc/system-map/*.py` 时优先用仓库自带的那份。
2. **拉最新 → 基于基线分支建新分支快照**（一定先 fetch，不要用本地旧的 master）：
   ```bash
   git -C <repo> fetch origin <base_branch>          # 默认 master
   git -C <repo> worktree add <repo>-system-map -b docs/system-map origin/<base_branch>
   ```
   - 新分支名固定用 `docs/system-map`（已存在就 `git -C <repo> worktree add <repo>-system-map docs/system-map` 复用它继续提交，或先 `git fetch origin docs/system-map` 对齐后再更新）。
   - 不要在主工作区切分支去改用户的东西；用户当前在哪个分支都无所谓。
   - 分支被别的 worktree 占用会报错，见「陷阱」。
3. **复制脚本**到 `<tmp>/doc/system-map/`。
4. **跑管线**（四个脚本依次，第一个参数都是仓库根目录）：
   ```bash
   python3 doc/system-map/scan.py <tmp>            # 七类入口 → index.json
   python3 doc/system-map/chain.py <tmp>           # 调用链跟踪 → chains.json + signals
   python3 doc/system-map/condense.py <tmp>        # 写入规则 → index.json 的 digest
   python3 doc/system-map/render_module.py <tmp> ALL   # 28 个模块页
   python3 doc/system-map/verify.py <tmp>          # 自检，必须全 0 差异
   ```
   **日常刷新不要全量**：直接 `python3 doc/system-map/refresh.py <repo>`（见「刷新」一节）。
5. **补 MAP.md 的人工段**：系统定位一句话（读 README/pom 得出）、分层职责表（按仓库**真实**的 maven/包结构填，别套模板）。系统有领域枚举（如 `ActivityTypeEnum`）时把模块表对齐它。
6. **抽查模块页**：把核实过的模块 id 加到 `doc/system-map/modules.json` 的 `reviewed` 数组，并在该模块页手写「## 已核实的边界」一节（render_module 重渲染时会保留**所有非生成的 `##` 章节**：已核实的边界 / 主流程 / 落点…）；没核实的保持「待人工复核」。
7. **提交到新分支**（不是 master、不是用户当前分支）：
   `docs(system-map): 新增系统能力地图（入口清单 + 调用链摘要 + N 个模块页）`，提交信息里写基线分支和 sha。
8. **回复必须告诉用户新分支是什么**，至少包含：
   - 新分支名（如 `docs/system-map`）
   - 基线（`origin/<base_branch>` @ `<sha>`）
   - 提交 hash、是否已 push、创建 MR 的链接（如果 push 了）
   - 仓库里还没 push 的话，把 push 命令给用户

## 扫描口径（脚本已实现，复核/改脚本时对照）

| 项 | 口径 |
|---|---|
| 入口 | `*jsf-provider*.xml`（全仓 glob，不写死路径）的 `<jsf:provider>` 接口方法（jsf / jsf-man）；controller 的 `@*Mapping`；`JmqConsumerRegister` 的 `consumer.subscribe`；`liteflow/*.el.xml` 的 `<chain>`；`easyjob.properties` 的 `jdd.easyjob.desc.*`；下游 `jsf-consumer.xml`（只做边） |
| impl 解析 | `<bean id class>` → 没有则按 `ref` 首字母大写当类名，在 `.provider.` 包里找（大多数是 `@Service` 自动注册） |
| 链路 | **JSF / HTTP / MQ / job 都能跟**（MQ 取 listener 方法、job 优先 `execute`）；从入口方法 BFS，≤8 层 / 200 节点；字段类型 → import → 接口 → `implements` 实现类 → `extends` 父类 逐级兜底；DAO / RPC / MQ 记副作用终点不再下钻；跳过 DTO/VO/BO/Enum/Converter/Utils；包级私有方法也能识别 |
| 写入地图 | `flow` ≤10 步跨类里程碑（控制器内部 helper 折叠）、`tables`、`jimdb_keys`、`ducc`（`DuccConstants.*` **+ `@LafValue` 配置字段被 getter 读到**；`@Value("${…topic}")` 字段被引用记 `mq_topic`）、`rpc`、`mq`、`flow_ref`（`startFlow(XxxConstants.flowName.Y)` → 流程名）、`risk`（锁数 / 事务） |
| 不写入 | 字段/SQL 细节、DTO 转换、日志、monitor、getter |

## 模块归类

- 规则在仓库的 `doc/system-map/modules.json`（不在脚本里）；按**玩法 / 业务职能**聚合，不是按包名。
- 建议分组：**玩法域**（对齐领域枚举/业务对象）、**共享支撑**（多模块复用）、**平台底座**（主流程/事件/配置）、**test-dev**（测试/调试接口单列，不进业务地图）。
- 系统有领域枚举（如 `ActivityTypeEnum`）就以它为准写 `match`；没有就先跑一遍看自动模块，再人工收拢写进 `modules.json`。
- 找不到归类的宁可单列，别把共享常量/工具/枚举塞进某个业务模块。

## 陷阱（都踩过）

- **`/docs/` 被 gitignore**：先 `git check-ignore`，忽略就换 `doc/`。
- **同一分支不能被两个 worktree checkout**：`git checkout docs/system-map` 报 `already used by worktree` → 先 `git worktree remove <旧路径>`（提交已 push 才删）。
- **别扫用户当前分支**：本地可能是 `pre` 或功能分支，扫出来的地图就是错的。
- **MQ listener 字段可能没有修饰符**（`public`/package-private），正则要留可选修饰符。
- **impl 多数不在 `<bean>` 里**：不要只按 bean id 找，按类名兜底。
- **调用正则的 `.` 必须强制**：`(?:\w+(?:\.\w+)*\s*\.\s*)?(\w+)\s*\(`，可选的点会把 `jimDbUtil.lock(` 切成 `jimDbUtil.loc` + `k`。
- **目标是接口时**先 `implements` 找实现类，否则链路停在 depth 1。
- **控制体积**：`chains.json` 1MB+ 不入库（`.gitignore`），`index.json` ~400KB 入库；把 class 短名而不是全限定名写进 digest 能省一半。
- **脚本不许写死仓库**：源码根用 `smlib.java_roots(repo)` 自动扫 `*/src/main/java`；`jsf-provider` / `jsf-consumer` / `liteflow` 用全仓 glob；MQ 属性类不写死 `TransportProperties4`（扫所有 `*Propert*|*Config*|*Mq*` 的 `@Value`）；缓存工具类型包含 `JimDbUtil/JimdbUtil/RedisCacheUtils/...`，key 常量前缀含 `Jimdb*|Cache*|Redis*|Jimq*`。
- **注释会影响行号**：剥注释必须保留换行（把 `/*...*/` 换成等量 `\n`），否则 `code.line` 全漂、`verify.py` 的 A 段会报错。
- **XML-only 扫描会漏注解式仓库**：DongBoot 仓库入口是 `@BootService/@JmqListener/@DongJob/@BootReference`，只扫 XML 时会得到「0 对 0」的假通过（verify 全 0 但地图是空的）。所以 `verify.py` 的独立枚举手也必须同时算注解，两边一致才算过。
- **flowname 匹配要宽松**：`<chain\s+name\s*=\s*"…"`（原版漏了带空格写法）；provider 的 `ref` 在 `<bean>` 找不到时按 `+Impl / +Flow / +Service / +Api / +Manager` 依次兜底。

## 提交前必跑校验

```bash
python3 doc/system-map/verify.py <repo>
# [A] 坐标可点性（390 条 0 异常）
# [B1..B4] 独立枚举覆盖差集（JSF/HTTP/MQ/flow/job 差 0）
# [C2] digest 常量存在性（183 个 0 缺失）
```
**不全是 0 就别提交**：要么脚本 bug，要么地图过期。

## 刷新（地图保鲜）——已记基线，默认增量

`index.json` 顶层记着 `base_sha`（生成时的基线 commit）、`base_branch`（基线分支，默认 master）、`generated_at`、`counts`。
所以下次只跑一条命令即可：

```bash
git -C <repo> fetch origin <base_branch>
git -C <repo> merge origin/<base_branch>              # 必须先把基线合并进当前分支（refresh 会校验 HEAD 是否已包含 target）
python3 doc/system-map/refresh.py <repo>              # 按 index.json 的 base_branch（默认 master）对比
python3 doc/system-map/refresh.py <repo> --branch dev # 换一个基线分支
python3 doc/system-map/refresh.py <repo> --to <sha>   # 指定目标 commit
python3 doc/system-map/refresh.py <repo> --full       # 强制全量重跑
```
刷新要在「地图所在的那个新分支」的工作树里跑，提交也提到那个分支（不直接推 master）。

`refresh.py` 的行为：
1. 读 `index.json` 的 `base_sha`；与目标 sha 相同 → 打印 `up to date` 直接退出；
2. `git diff --name-only <base_sha>..<target> -- '*/src/main/*'` 拿变更文件；
3. 全量重跑 `scan.py`（入口枚举很便宜，保证不漏新增入口）；
4. 判定受影响入口：**共享代码变（`/common/`、`/bootstrap/resources/`、`*Constants|*Enum|*Util|*.properties|*.el.xml|jsf-provider*.xml`）→ 全量；否则按变更文件所属模块 + 入口自身文件命中**；
5. 未受影响的入口沿用旧 `digest`；受影响的调 `chain.py --ids-file` 只重跟这些入口 → `condense.py` → `render_module.py ALL`；
6. 把 `base_sha` 更新到目标 sha，写 `generated_at`。

实测（airp-fdc-marketing，7 个改动文件、2 个模块）：受影响 **13 / 411** 条入口，全流程 3.3s。
（共享文件一改就是全量，这是对的——常量/工具改的是所有模块。）

- `refresh.py` 会在扫描前校验 `git merge-base --is-ancestor <target> HEAD`：工作树没合并基线最新提交就直接非零退出，避免「扫旧代码、盖新 base_sha」造成永久漏更新。
- 每周定时：`refresh.py` + 输出「过期清单」（新增入口未登记 / 坐标漂移 / `what` 为空）。
- CI：`verify.py` 的 B 段差集非 0 = 有对外入口没登记 → 要求同 PR 更新地图。

## 怎么用地图（交给人 / agent）

```bash
jq -r '.entries[]|select(.module=="lottery")|"\(.kind)\t\(.coord)\t\(.what)"' doc/system-map/index.json
jq -r '.entries[]|select(.coord|test("Lottery"))|{coord,digest}' doc/system-map/index.json
jq -r '.entries[]|select(.digest.data.tables // [] | index("fdc_contact_record"))|.id' doc/system-map/index.json   # 影响面反查
```
读法：`MAP.md` → `modules/<模块>.md` 卡片 → 只打开卡片「坐标」指的类。**不要整读 index.json**（400KB）。
