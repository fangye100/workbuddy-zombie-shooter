# Play 抓帧与主画布提交间隔分析

在仓库根目录跑一条命令。默认以正常零号潮闸场景及原画质运行 6 秒，不修改相机、资产、生命、编队或玩法。

    pnpm run verify:frame-profiler
    pnpm run verify:frame-profiler -- --seconds 12 --out .workbuddy/tmp/stormgate-profile
    pnpm run verify:frame-profiler -- --scene assets/scenes/act1/harbour-district.scene.json --seconds 8
    pnpm run verify:frame-profiler -- --manual --seconds 12
    pnpm run verify:frame-profiler -- --deep --seconds 6
    pnpm run verify:frame-profiler -- --deep --trace --manual --seconds 8
    pnpm run verify:frame-profiler -- --allocations --manual --seconds 8
    pnpm run verify:frame-profiler -- --input .workbuddy/tmp/stormgate-profile/capture.json --out .workbuddy/tmp/stormgate-analysis

无端口参数时工具复用或临时启动本地 5100 编辑器，使用项目固定测试 Chrome profile，在 DISPLAY1 开一个隔离窗口，要求前台和真实 WebGPU。项目测试 profile 正在使用时，可指定已授权的有界面项目测试 Chrome 的 loopback CDP 端口，例如 --port 9473；不要指定个人浏览器。--url 可指定已经运行且证书有效的编辑器地址；选中的服务需来自当前检出。--scene 必须是已登记的场景路径。--seconds 为 1–30 秒；--out 省略时使用 .workbuddy/tmp 下带时间戳的目录。运行结束会在本工具的窗口调用 Stop、记录 Play 资源账本、关闭隔离上下文，退出本工具创建的 Chrome / Vite。复用的进程继续运行。

手动模式下，切到提示录制的测试窗口，按 F8 开始，等待“录制中”再执行要观测的操作。再按 F8 可提前结束，也可等待录制时间上限。潮闸可按 Q 切换三段连招，能量满按 F 放过载。手动触发只控制采集。[场景指南](../architecture/stormgate-horde.md)

双击输出目录中的 index.html 即可打开报告。初始帧取最慢可分解的主画布提交间隔，主视图显示该帧的 CPU 函数和 GPU Pass。点击时间线、拖动滑块、输入帧号或展开选帧器都可换帧。

`--input` 可从历史版或当前版 `capture.json` 重建独立的离线 HTML 和已记录的 ABBA 配对。它只用本地原始数据，无需 Vite、浏览器或项目资产。省略 `--out` 时更新原始记录同目录下的报告，原始 JSON 始终保留。已有记录只能重分析其中采到的证据。

## 单帧耗时与选帧

CPU 函数表默认按自身耗时降序，可切换线程、同步探针或 CDP 采样。调用次数、总耗时和自身耗时各有排序表头。所有 CPU 占比以所选主线程回调的墙钟窗口为分母，Worker 同样按这个对齐窗口查看。同步探针记录窗口内的实际进入次数，计时裁剪到窗口。总耗时含子调用，自身耗时扣除已观测的直接子调用。同一函数递归时，内层仍计调用次数和自身耗时，总耗时按最外层时间计一次。各函数总耗时可能互相包含。

普通抓帧或无同步记录的帧在自动模式下显示 CDP 采样估算。`≈` 表示估算时长和相应比例，调用次数显示 `—`。报告把窗口中未分给排行函数自身时间的部分列为未归因。估算时可用采样覆盖量判断证据完整度。根、idle、浏览器程序与 GC 的样点仍可在调用树查看。

GPU 表默认按 Pass 实测耗时降序。占比的分母是本帧已读回的 Pass 时间合计，缺时长的 Pass 仍保留。绘制和派发统计实际编码的可见命令，bundle 单列，内部绘制和单次 draw 的 GPU 时长无法从此报告归因。点 Pass 名称可进入 GPU Frame Debugger。

展开“选帧器 · 多帧排行”可按提交间隔、CPU、GPU 等指标找帧。每页显示八帧，缺项排在末尾。勾选“仅实际结算”定位记录到实际结算的回调。技能列还保留编码时的施放进度，以及从上一帧提交后归入当前提交区间的结算。空档和线程 CPU 分别读取 Trace 回调间墙钟和本回调线程时间。

## 对比同招快慢帧

- **提交间隔**从上一帧原生 `GPUQueue.submit` 返回量到本帧原生 `GPUQueue.submit` 返回。只接受主设备上实际为主画布编码了场景和合成绘制的提交。六段以墙钟时间相接，依次为上一帧提交后的回调尾段、回调间空档、本帧进入 `render` 前、`render` 内创建主命令编码器前、创建主编码器至调用 `submit` 前，以及原生 `submit` 调用自身。未舍入的六段差值相加等于总差。段首、缺失回调或时间戳、重复提交、顺序异常、隐藏或失焦均显示具体缺项。提交返回早于 GPU 执行完成与显示器呈现，浏览器的 rAF 时间戳差单列。
- **技能证据**分为编码时正在施放、编码时最近一次结算和区间内新观察到的结算。前摇显示离计划结算的 tick。已到计划 tick 且尚无同序号的实际结算时显示待结算，实际结算后显示离结算的 tick。结算记招式、序号、实际 tick 及命中/击杀。上一帧提交后推进模拟时产生的结算归入本区间尾段。本帧提交后观察到的新结算进入下一个有效区间。时间轴圆点和结算按钮定位采集到该事件的回调。技能高亮依据本帧当前施放或提交区间内的新结算。
- **手动对照**先把一帧设为 A，再把同段另一帧设为 B，报告才显示带符号的 B−A。点 A、B 帧号可回到各自的单帧视图，点“退出对照”可清除两帧。CPU 自身耗时按线程、证据来源和函数身份对齐，GPU Pass 按类型和名称对齐，重复或缺名时需要可唯一对应的管线记录。缺测和未配对项留空。报告标出运行代次、分辨率、技能阶段、相对结算 tick 和负载等条件差异。动态实例总数和 GPU 绘制或调度条数的差异门槛为 5%，最少允许 1 条。相机可见性、Pass 内部工作量和模拟分支仍可能有差异。
- **触发线索**在选中 B 时，区段明细显示与 A 的差值，优先列出增加最多的区段。区段内列出主线程估计增加的采样栈、覆盖估计、最长采样间距和采样空洞。回调间空档可能包含浏览器调度、其他任务和未知等待。浏览器长任务和长动画帧给出时间交叠证据。样本、结算、GPU Pass 变化与卡顿时间相邻时，可以用来定位后续验证范围，单次对照不能判定根因。

## CPU 调用栈与 GPU 绘制

在 CPU 面板选择线程、回调或提交区间，并展开自根向下或自叶反查。搜索支持函数、源码和顺序链，例如 `encodeFrame > writeBuffer`。同名节点由原始 ID 和上游链区分，递归在各级保留。点任一行可把这条链加入连续帧统计。GPU 面板的上一步／下一步按帧内记录经过各 Pass 和事件，点击某行查看参数和稳定目标键。在 Deep 报告中，还可以跳到该事件所属的 CPU 编码范围，或跳到同一帧实际主画布的提交链。

- **CPU 采样**：正常请求 1,000 µs，`--deep` 请求 250 µs。报告同时给出本线程实测样点间距中位和最大值。两次用 `Performance.Timestamp` / `NavigationStart` 夹校页面 `performance.now()` 的单调时钟。样点计入其时间落到的区间，估计时长向前取样点间距、请求间隔和区间内时间三者的最小值，剩余时间列为未覆盖。Total 统计该调用链前缀覆盖的样点，Self 统计该节点为实际栈顶的样点，比例以所选线程和区间的有效样点为分母，包含 idle 与 GC，分开显示其数量。反查从实际样点的叶节点开始；调用者行继续缩小同一组叶样点。样点数与调用数分别解释。源码优先使用 CDP 提供的 Vite 内联 Source Map，无法还原时显示生成位置。
- **Worker**：Deep 从测试页 CDP 子会话仅附着该页的 DedicatedWorker，避免捕获其他页和共享／服务 Worker。每个 Worker 独立记录 V8 树和脚本位置，并用 `Profiler.start` / `stop` 两端的同 Realm `performance.now()` 与其 `timeOrigin` 对齐主页面已校准的单调时钟。只在这两次括测都通过时逐帧归属。报告区分录中接入、断连、未校准、无覆盖、无样点及观测到的 idle。短命 Worker 在结束前断开时可能无法拿到 Profiler 的原始数据，保留诊断。线程并行，所有时间和分母分别显示。
- CDP 原始样点若出现负间距，离线先累加带符号的间距得到原始绝对时间，再按绝对时间稳定排序并重算样点间距。报告显示发生时间回退的次数，相同时间的样点保留原顺序，原始 JSON 保持不变。
- **GPU**：使用实际设备的 timestamp-query，由帧 ID 和编码顺序关联主帧命令编码器上的 render / compute Pass。有限读回槽异步回收，缺失的 Pass 标 —，不填 0；合计只加已读到的 Pass，不表示显示器呈现或帧排队时延。命令记录保存管线切换、直接/间接 draw、bundle 与 compute dispatch；indirect 和 bundle 在此边界看不到逐 draw 或 GPU 写入的计数。静态独立对象用作者 NodeId；实例化环境显示渲染原型批、动态实例显示真实 meshId；从绑定组识别的 VFX 纹理批保持纹理 GUID。无法分清的目标显示管线或未知，不按共享实例分摊 GPU 时钟。

## Deep 同步计时、自定义标记与连续帧

在要测量的项目代码中通过 `@aether/core` 使用同一套记录器。标记可嵌套或重名，建议只包住同步业务范围。

```ts
import { profile } from '@aether/core';

profile.start('准备动画批次');
try {
  prepareBatches();
} finally {
  profile.end();
}
```

`start()` 也可不传名称。未连接采集器时只检查 Realm 上的可选观察钩子，不分配记录或读时钟。在 `--deep` 下，既有 `RuntimeSession.step` 的“NPC 移动”标记会在真实模拟运行时记录，展开可见导航和批量 `PredictiveCrowdSolver.solve`。工具同时记录 Play 更新、渲染和关键批次函数以及 WebGPU 的 `writeBuffer`、编码器创建、Pass 开始、`finish`、`submit`。这些钩子覆盖已核实的同步边界，其他函数可通过 CDP 样点或显式标记定位。Worker 中的同一接口在其调试会话启动后可记录自定义同步标记。标记配对必须在同一同步执行边界，跨 `await` 或事件回调不支持。无法闭合或错配的范围量单独报告，越界范围丢弃。

同步 Calls 统计所选窗口内实际进入次数。Total 核算同步入口到退出与窗口的交集，Self 从相应 Total 中扣除已观测的直接子调用，包含未挂钩计算和探针开销。两者的百分比以该线程所选窗口的墙钟为分母。各层包含关系可能重叠，不能直接加总。同步数据与采样数据分别展示。每线程每段最多记录 180,000 个同步范围和 64 层，达到限制会显示舍弃计数。探针退出时恢复测试页上的钩子，Play 清理仍由原 Stop 账本验证。

在“连续帧统计”指定两个实际帧号，再点“计算统计”。报告包含主线程回调、提交间隔、各线程估计覆盖和非 idle 样点、GPU 合计及每个可辨识 Pass，以及已选调用链的样点或 Calls、Self、Total 和比例。小图与 Min / Mean / Max 按录制顺序显示，可点击最小、最大和最接近均值的帧。每帧等权，未命中、缺边界或未读回计入缺项。选择 CPU 线程、证据与搜索条件后，区间排行按完整链给出 Self 合计，并可用排行直接选择某条链。观察到的非 idle 样点比例不等于系统 CPU 占用率。

“Deep · 避让与提交时序”在所选及固定帧中并列显示 update、画布 submit、tick 和实际 `PredictiveCrowdSolver.solve` 调用。`capture.json` 的 `page.frames[].crowdSolves` 每次成功求解后读取一次现有 `snapshot()`，包含实体数、可移动实体数、候选检查、速度约束、不可行速度、接触、受阻和残余穿透。`page.frames[].playUpdates` 保存更新前后 tick、update 返回步数、时间倍率、游戏视图、原网格与暂停／准备条件。两者的 `spanId` 指向 `page.timing.spans`，时间和 `canvasSubmitWindows` 同属页面单调时钟。update 返回步数与实际 tick 增量分别保留。同步剖析触及记录上限时，计数仍可用，缺失的 `spanId` 留空。

`page.crowdDiagnostics.transitions` 记录实际发生的 `arena.auto` 切换、runId、tick 和时间。如切换发生在浏览器输入处理器内，保存关联事件的类型、按键或指针和 `isTrusted`。帧内消费移动键时额外保留已观察的按键候选。`isTrusted` 也适用于浏览器通过调试命令投递的输入。回调外的更新和求解单列在 `outsideCallbacks`。这些观测每个已装载页面只启用一套，逐帧无新增 CDP 请求，也没有逐 NPC 探针。旧录制缺少这些字段，仍可比较已有调用时序；实例数相等不足以证明避让输入和算法工作量相同。

## Chrome Trace 与回调间空档

`--deep --trace` 为正常基线段额外启动 Chrome Trace。手动录制从 F8 武装后开始跟踪，目标 GPU ABBA 段沿原路径采集。每次主线程回调和已挂钩的 `solve` 打成对 User Timing 标记并立即清理页面条目。录制时没有逐帧 CDP 请求，结束后按块读取 trace 流。Chrome 已有跟踪会话时，工具保留正常录制并记录启动失败。成功获得会话后才发结束请求。

报告把所选和固定对照并列，列出本帧回调、上一帧尾段候选及本帧每次 `solve`，并标出提交先后和无法归属的跨界情况。同线程的回调外求解只有完整落在空档内才归入该空档。数量变化为同代上一次已观测帧内求解的比较。最长空档、高回调线程耗时和高 `solve` 线程耗时的按钮可定位对应帧。`ts` 的差值是墙钟，`tts` 的差值是同一 Chrome 线程的 CPU 时间。两者相减只表示观测到的时间差，捕获证据不足以把差额归因到具体调度。标记与六段的 `performance.now()` 边界可能略有差异。缺边界、时钟不一致、跨线程或多步重叠时保留缺项。

空档取上一回调末标记至当前回调首标记。对于同线程的 `RunTask` 和 `ThreadControllerImpl::RunTask`，先裁到空档，再统计墙钟并集。最长相交任务显示 Chrome 的函数、文件及可观察子事件，另外列出相交 GC、编译和去优化。任务覆盖是墙钟，未覆盖表示 trace 中没有已记录的任务证据。两者均不等于 CPU 占用率，事件相邻也不能单独证实因果。丢失事件时仍显示实际读到的范围和任务，无法确认的未覆盖时长留空。

`capture.json` 的 `sections[].trace` 保存跟踪状态和筛选后的标记、任务及事件；`--input` 可重新归档时钟与区段。浏览器全局流只为筛选暂存在有上限的内存，保存的数据限定在由标记确定的 renderer 线程和录制窗口。Trace 失败、事件丢失或没有回调线程时钟时，CPU/GPU 原始录制照常输出，录制命令以状态码 `2` 提示缺项。Tracing 与标记会增加开销，适合短段定位。[Chrome DevTools Tracing 协议](https://chromedevtools.github.io/devtools-protocol/tot/Tracing/)

### GC 与对象分配

`--allocations` 在同一正常场景、同一主页面录制 CPU、GPU、Trace 与堆分配，自动开启 `--deep --trace`。目标绘制 ABBA 请另用 `--target` 录制。普通和仅 Deep 的录制无需启用堆采样。时间线下的“跳到 GC 帧”按墙钟定位较长的 Major 和 Minor GC。回调间发生的 GC 归到后继帧，跨线程或缺回调边界的证据留空。所选帧可查看 Chrome 记录的原因、堆前后大小、墙钟、线程 CPU、宿主任务，以及同线程邻近的增量标记。最近一次标记开始单列原始原因、全局堆与老生代的占用和阈值。Chrome 没有提供的字段显示 `—`。

V8 分配采样平均间隔为 16 KiB，保留已被 Major 和 Minor GC 回收的样本。`capture.json` 的 `sections[].allocations` 保存原始采样树、每个样点的 `ordinal`、`nodeId`、估算 `size`、源码位置，以及采样状态和页面单调时钟标记。CDP 的序号只给分配次序，不能转换成逐对象时间戳。页内每约 750 ms 分配一次带唯一栈名称的 32,768 元素普通数组，另有开始和结束标记，每段最多 42 次，只保留最近一份数组。只要两侧标记被采到，就用它们的序号夹住窗口，并采用较宽的时钟前后界限。漏采会扩大窗口，错序与无界样点保留缺项。哨兵自身的样点不计排名。每段只在停录并取完 CPU/Trace 后读取一次堆采样。V8 的读取会请求 GC，因此工具不会在录制内轮询。标记和堆采样本身也有分配和耗时，适合短诊断段。 [HeapProfiler 协议](https://chromedevtools.github.io/devtools-protocol/tot/HeapProfiler/) [V8 Inspector 采样入口](https://github.com/v8/v8/blob/main/src/inspector/v8-heap-profiler-agent-impl.cc) [V8 采样和估算实现](https://github.com/v8/v8/blob/main/src/profiler/sampling-heap-profiler.cc)

“GC 与对象分配”面板把确定早于 GC 的最近完整窗口与跨 GC 的窗口分开显示。无 GC 的普通帧显示与该帧和前置空档交叠的窗口。展开排行行可查看该分配函数的完整根调用链、源码位置、估算字节和窗口占比。估算只描述窗口内主页面采到的分配。取样、标记或线程边界缺失时保留可用的 CPU/GPU/Trace，状态码 `2` 表示缺项。旧 `capture.json` 仍可离线重建，有 Trace 时可定位旧 GC，未采集的分配证据无法补回。Worker 的 CPU 调用链可在原面板查看，分配采样只覆盖主页面。GC 释放的对象、各对象精确分配时点及一次停顿的唯一触发函数无法由这些样点证明。

点绘制目标可复制命令（PowerShell），例如：

    pnpm run verify:frame-profiler -- --seconds 10 --target 'object:nd_co_ground'

选择实际报告给出的键时，工具先保留完整正常段，再在独立测量段以 ABBA 交错有目标绘制和省掉目标 GPU 绘制。匹配稳定键，不依赖上一次录制的帧号或 GPU handle。静态地形原型和实例化角色以批为单位；运行时临时网格可能无法复现，结果会报告未命中。只比较相邻、前台、真实提交且分辨率和目标命令形状相同的 Pass，显示配对数、方向、跳过数、差值中位和 P10/P90。少样本、零附近波动和没配对都有提示。此差值包含移除绘制对深度、过绘和相邻帧的影响；资源上传、模拟仍执行，GPU 级联和时序也可能变化。它是当前场景条件下目标绘制的边际影响，不能当成逐调用绝对耗时或每实例平均成本。

输出包含 index.html 和 capture.json，后者保存回调、render、主编码器与 submit 的原始时间戳、焦点连续性、技能观测、GPU 事件和 Pass 时间、CDP CPU Profile、校准及清理回执。Deep 同时保存每线程的原始同步范围、Worker CDP 记录及其对齐证据。A/B 另存 gpu-target.json，可复算逐配对差值。录制增加的逐帧 CDP 请求为零，Worker 只在接入和录制段边界交互并可并行。每次录制都重新测实际帧，复用已运行的服务和浏览器正常缓存。离线按线程建立排序时间索引，选帧只查询相交数据；区间统计按需扫描选定的帧范围。Deep 会增加采样频率、同步打点、CPU 序列化及输出大小。对开销敏感时以普通抓帧作节奏参考，用短 Deep 片段定位调用链。

数值验收需在真实 headed GPU 上分别跑正常段、Deep、已知绘制目标的 ABBA，以及手动技能捕获。模型计算检查使用 `node --test tools/verify/frame-profiler*.test.mjs`，公开标记接口由 `pnpm exec vitest run packages/core/test/profile.test.ts` 检查。浏览器操作和实际场景另做验证。
