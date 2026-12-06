# Act1 实战 VFX 与直接试玩

日期：2026-10-20。R4 武器/受击/流动火焰基线 `5fe4d6fef23ab3e291ad748595047cb3c2ee33f8`。初次接入基线 `db170c558391b0563f1c42bde815d47689bf803b`；R2 漫画强化基线 `528ae3a1de1362f22ffe71879dca0f63e2b2bc84`；R3 酸液/爆尸实战补验基线 `20ab81b5b02a307742634c8a6961e90f7d53c468`。
本次把已有正式 VFX 接到原 Act1 三层，不新增验收专用游戏场景。

2026-10-20 合入主线 `708e8bd6` 后，场景统一 v23，新增导航、真实武器装配和程序贴花。
下文 R3 的 29/29 与试玩路线属于 `0276e36f` 的历史验收，不能当作合并版复验结果。
合并时的原生酸液自动清波与爆尸接近尝试发生玩家死亡，尚未重新证明两条实战路径；
失败原图及脚本候选保留在 `.workbuddy/tmp/merge-main-20261020/`，不改写为通过。
当前兼容与迁移说明见[分层契约](../architecture/layers.md)。
启动场景仍由 `aether.project.json` 的 `startIndex=1` 指向第一层。

## 试玩入口与操作

服务为本仓库已有的固定 HTTPS 5100。点击入口，等场景及 GLB 加载结束后按左上 **Play**。
若提示“场景或资产尚未加载完成”，等右上显示“已打开”后再播放。

| 实际场景 | 入口 | 可遇到的原有内容 |
|---|---|---|
| 第一层 · 火场公路 | [直接打开](https://fangye-win11-office.tail6b29a2.ts.net:5100/?scene=assets%2Fscenes%2Fact1%2Ffloor-1.scene.json) | 首战 E-01、E-02；扑击落点、近战弧线；后续事件房与第二战斗房 |
| 第二层 · 尸潮仓储区 | [直接打开](https://fangye-win11-office.tail6b29a2.ts.net:5100/?scene=assets%2Fscenes%2Fact1%2Ffloor-2.scene.json) | 首战 E-01/E-02，第二波 E-03 酸液、落地酸池；事件房后精英房 E-04 冲锋 |
| 第三层 · 暗巷撤离站 | [直接打开](https://fangye-win11-office.tail6b29a2.ts.net:5100/?scene=assets%2Fscenes%2Fact1%2Ffloor-3.scene.json) | 首房 E-04 冲锋及 E-02；沿道路可直接进入 Boss 房，首波 B-01、E-05 自爆，清完后有 E-03。首房击败 E-04 即清房，会跳过其原数据中的第二波 E-03 |

WASD/方向键移动，鼠标瞄准，鼠标左键或 J 持续攻击；R 换弹，E 交互，空格暂停。
三层均以手枪开始，现有武器选择器和数字键 **1–7** 可直接换装：
1 手枪、2 霰弹枪、3 冲锋枪、4 狙击枪、5 电锯、6 火焰喷射器、7 榴弹发射器。
当前武器没有额外解锁/拾取要求；成长 `unlocked` 用于天赋资格。
运行时使用底部武器下拉框或数字键切换；暂停时选择器禁用。换装需等待原换装动画结束，选择强化弹出时战斗会冻结，点击一项强化后继续。
R4 接入不修改已有武器伤害、弹药、波次、奖励、天赋、地形、导航、相机、灯光或角色绑定。

### 第二层入口汽油桶与平板压力测试

第二层从出生点沿入口公路向前，手枪瞄准 P-01 汽油桶。40 点耐久耗尽后，油桶隐藏、射线碰撞移除，触发原碎片与粒子；爆心 4 米内无遮挡的 NPC 各受 100 点伤害，击杀计给引爆的玩家。伤害只在首次破坏时结算，即使碎片或粒子资源读取失败也生效。不会伤害玩家或引爆其他桶；本层原有平面导航保留静态障碍。

作者可在碎裂面板同时配置伤害半径（0.1–30 米）和伤害（1–10000）；两项留空只播放碎裂。半径按 NPC 胶囊中点的三维距离计算，掩体沿用武器的实心碰撞。移动端默认播放原离线片段，桌面保留原碎裂物理路径。

受控 A/B 复用 `tools/verify/crowd-performance-page.mjs`，保留场景正式刷怪点，并补足固定 NPC 数；两组都走原 AI、手枪、受击和 WebGPU。B 仅在测试标签中以三块 Rapier 凸体替换同一预载网格的离线姿态。以 TCP 转发到实机 Chrome 调试端口、选定专用标签并打开同源游戏页后，从仓库根运行：

~~~sh
node tools/verify/floor2-barrel-ab.mjs 52810 <tab-id> https://fangye-win11-office.tail6b29a2.ts.net:5100 500 ABBA .workbuddy/tmp/tb321fu-floor2-500
~~~

探针在真实前台 Chromium 全屏 3D View 下采集逐帧数据、角色批次、伤害和碎片姿态。rAF 是浏览器帧回调节奏；不能代表 Android 合成器实际呈现。带 `--visual` 的截图轮须与性能轮分开。

2026-12-06 实测：TB321FU / Android 16 / Chrome 158.0.8127.107 / Adreno 7xx WebGPU（非软件回退），严格 HTTPS，全屏画布 1280×800。每档四轮，500 按 ABBA、1000 按 BAAB；每次命中同一只正式油桶，闪光和火球均在破坏 tick 提交，首次绘制三块碎片，Stop 后资源账目归零。用 Play 输入驱动真实手枪；两组为避免弹道被抢挡，用相同初始站位。正式首波 48 只继续运行，其他由原调试刷怪脚本补足。爆炸后未补刷：500→439（75 只受伤、61 只击杀），1000→888（137 只受伤、112 只击杀）。

| 爆炸前实际蒙皮实例 | 碎片 | 爆炸后 1–5 秒 FPS 范围 | 同窗口 P95 / P99 | 约 50 ms 及以上（两轮合计） |
|---:|---|---:|---:|---:|
| 500 | A 离线 | 35.0–35.8 | 50.1 / 66.7 ms | 48 / 282 帧 |
| 500 | B 实时 | 36.0–36.7 | 50.0 / 66.7 ms | 43 / 290 帧 |
| 1000 | A 离线 | 20.8–22.0 | 99.9 / 100.1 ms | 89 / 171 帧 |
| 1000 | B 实时 | 20.8–21.4 | 100.0 / 100.1 ms | 84 / 171 帧 |

1000 只在爆炸前 1.2 秒的 P95 已约 133 ms；两组在爆炸后 1–5 秒都经常出现长帧。实时求解每次推进的 CPU 墙钟 P95 为 0.4–0.9 ms，两个先执行的 B 各有一次约 67–69 ms 尖峰，尚未分离首次执行或线程暂停的成本。真实三块网格的首帧 Y 范围一致（约 0.900–2.702 m），落地最低点相对支撑面偏差 A −2.56 mm、B −1.74 mm，尾段位置不变。这个开阔入口的短时单桶测试未显示稳定的 A/B 帧率差距；不认证多桶、长时间温升或移动端 1000 NPC 流畅。默认仍用 A，优化优先看 NPC 负载。

本机逐帧原始记录、几何复算、资源回收记录分别在 `.workbuddy/tmp/tb321fu-floor2-500-final/` 和 `.workbuddy/tmp/tb321fu-floor2-1000-final/`，截图另存在 `.workbuddy/tmp/tb321fu-floor2-visual/`。

### 第二层千人原画质压测

第二层保留 `playCapacity: 1024`，包含玩家，不占静态场景槽位。正常首波仍是 48 只，压力探针沿调试刷怪路径补足至 1000 只活体。E-01–E-04 使用原始绑定网格（3,000 / 3,300 / 3,600 / 4,800 面），保留原骨骼动画、描边、1280×800 画布和 30 Hz 模拟。

历史低模试验使用了约 690–700 面网格并跳过角色描边，曾测得 82.45 和 84.63 FPS。该方案和数据已退出原画质验收；原始记录保存在 `.workbuddy/tmp/TB321FU-crowd-1000-20261206.zip`。旧单桶记录也使用该试验路径，且爆炸后活体从 1000 降到 888，不能代表千人持续负载。

2026-12-06，TB321FU（Android 16 / Chrome 158 / Adreno 7xx WebGPU）在默认 60 Hz、严格 HTTPS、全屏和前台下的 22 秒原画质诊断：735 个浏览器帧，33.28 FPS，rAF 间隔 P95 50.1 ms，142 帧间隔约 50 ms 或更长。实际 `drawIndexed` 记录的角色主绘制中位数为 3,649,800 三角形，描边相同；每帧的 1000 只活体不含死亡尾段，最多 1 只走原有远距代理。GPU render pass 合计 P95 22.61 ms，其中 `scene` P95 22.09 ms；群体求解单步 P95 19.70 ms（其中接触 7.30 ms）。本轮热状态全程为 3，角色大多堵在玩家身边，属于密集站桩诊断。数据与全屏截图在 `.workbuddy/tmp/tb321fu-full-mesh-encoded/`；尚未达到稳定 60 FPS，也未验证移动战斗或 Android 系统实际呈现帧率。

已授权的测试标签与无线 ADB 端口从当前设备发现。轻量验收、GPU 分项和 Chrome trace 分开采集。用 [Chrome 远程调试](https://developer.chrome.com/docs/devtools/remote-debugging) 连接平板 Game Editor 标签，在 [Performance](https://developer.chrome.com/docs/devtools/performance/reference) 面板用 Frames 定位慢区间，再从 Main 和 Bottom-up 查 JS、GC 及长任务。分项原始数据用 `frameId` 对齐 rAF 回调、其中的模拟 tick 及异步读回的 [WebGPU pass 时间戳](https://www.w3.org/TR/webgpu/#timestamp-query)；不要按数组位置连接，也不要把 CPU 与 GPU 时间直接相加。诊断轮的 Chrome trace 可加载到 Performance 面板；在 Timings 查 `crowd:frame:<id>`，再回查同次采样的 JSON。需要查 Android 实际呈现时，用 [Perfetto FrameTimeline](https://perfetto.dev/docs/data-sources/frametimeline) 核实合成和呈现的截止点。

同设备复测：保持原两遍索引绘制，快速路径仅对未混合姿态把调色板行地址提到四权重累加之前，混合和姿态快照继续走原路径。热状态 3 的两次短轮 GPU pass P95 为 21.50–21.56 ms，rAF 约 34.7–35.3 FPS；22.61 ms 的基线存在采样选项、时长和角色死亡尾段差异，不能把全部差值归因给 shader。CPU 仅缩小最近邻和接触候选的遍历开销；Windows 上 1200 个等输入模拟 tick 的状态摘要一致，单步求解 P95 7.43→7.05 ms，Android 尚未测得可分离的 CPU 增益。

90 Hz 轻量轮（无 GPU 时间戳，热状态 3）持续约 35 秒，1,358 帧，平均 38.61 FPS，各 5 秒窗口 38.0–39.4 FPS，rAF 间隔 P95 55.6 ms，149 帧间隔约 50 ms 或以上。设备全程实际模式 4，试验后还原原刷新设置。见 `.workbuddy/tmp/tb321fu-direct-skin-90/`。此轮继续证明原画质千人离 60 FPS 有差距。

冻结画面对照（tick 433、同相机和画布）：优化／旧 shader／优化三张真机 PNG 字节一致。三次分别记录 4／3／4 次实际提交，每次记录到四批角色的主绘制和描边，约 992 个未混合角色实例符合快路径输入；截图阶段无 WebGPU 验证错误。见 `.workbuddy/tmp/tb321fu-direct-parity-receipts/`。正式帧率门禁仅用 `light`，要求至少 30 秒采样、全程 1000 个活体原网格且 0 代理、整体以及所有受检 5 秒段（含最后 5 秒）达到目标；通过与否由 `*-gate.json` 单独记录。

诊断开关 `AETHER_CROWD_DIAG_OMIT=main|ink|both` 会跳过一部分绘制，禁止与帧率门禁一起使用。单独少画描边／主绘制时，整帧 GPU pass P95 分别是 16.78／11.60 ms；深度和覆盖关系会变，差值不可相加。这两组成绩都不计入验收。两版缓存同姿态顶点的实机试验为 25.23／22.41 ms，没有足够收益，未保留该缓存实现。

原网格索引顺序试验：四轮按原／重排／重排／原运行，均为 1000 个原网格活体、0 代理，主绘制和描边各提交中位数 3,649,800 三角形，三角形身份和绕序保持。GPU pass P95 分别为 21.56／20.45／20.38／21.56 ms；但冻结画面对照中，主绘制重排有 570 个不同像素，最大 RGB 通道差 39；单独重排描边仍有 4 个像素相差 1。没有将索引重排接入正式路径。原始证据在 `.workbuddy/tmp/tb321fu-index-order-abba-r5/` 和 `.workbuddy/tmp/tb321fu-index-order-parity-*/`。

零强度受击分支：强度恰好为零时省去不改变颜色的受击计算；非零继续原有颜色算法。1000 个原网格活体的冻结 tick 426、同相机同画布，原／优化 GPU pass P95 分别是 21.17／20.97 ms，两次重复一致；优化／参考／优化 PNG 字节一致，实际使用相应管线并无 WebGPU 验证错误。对照测的是冻结场景 GPU 耗时，不能替代正式持续帧率。复跑用 `AETHER_CROWD_IMPACT_COMPARE=1` 配合 `detail`；原始证据在 `.workbuddy/tmp/tb321fu-impact-branch-abba/`。

加上该分支后的 90 Hz、35 秒正式门禁返回失败：平均 38.93 FPS，各 5 秒窗口 38.2–39.8 FPS，最后 5 秒 38.4 FPS，rAF P95 55.6 ms；还观测到最多 1 个原有远距代理。Stop 资源 99/99 释放，平板刷新率已恢复原设置。见 `.workbuddy/tmp/tb321fu-impact-90-gated/`。

紧凑矩阵试验未进入正式路径。将 GPU 调色板从每关节 64 字节改为 48 字节后，重建列向量的版本在同画面配对中从 20.97 ms 退至 21.76–21.82 ms（GPU P95）；直接点积版有 474 个像素变化，最大通道差 88。证据在 `.workbuddy/tmp/tb321fu-compact-palette-v1/` 和 `.workbuddy/tmp/tb321fu-compact-palette-dot/`。

当前画质对照由真实 WebGPU 绘制编码，在同一提交复制 1280×800 渲染目标，对连续像素字节做 SHA-256；以故意改色为反例，Chrome 截图仅作环境记录。加强后的 1000 原网格受击对照像素完全一致，反例被识别，GPU 参考／优化 P95 为 21.17–21.23／20.97 ms，见 `.workbuddy/tmp/tb321fu-impact-exact-target/`。另用 `AETHER_CROWD_FLAT_DIAG=1` 做纯色隔离，保留两遍索引、深度及原相机，GPU P95 为 15.27–15.34 ms（正常着色 20.91–20.97 ms），更换着色的像素差异也被识别。该诊断禁止与 FPS 门禁或验收截图同时运行，不代表能在原画质下取得这一帧时间；见 `.workbuddy/tmp/tb321fu-flat-fragment-floor/`。

整批角色的燃烧和受击输入都是零时，使用不包含这两段计算的片元管线；任何一个非零输入让原批按原顺序走完整着色。不提前划分实例，也不改变索引或描边。真机冻结画面中，主路径和完整着色的 GPU 回读一致；人为给四批各注入一行非零燃烧和受击的数据后，画面和效果未注入时不同，四批均走完整着色并且和参考画面逐字节一致。实际战斗后的冻结对照为 20.97→19.20 ms（P95；计时不含人为注入），四批都符合条件的另一轮为 20.91→18.61 ms。见 `.workbuddy/tmp/tb321fu-quiet-surface-active/` 和 `.workbuddy/tmp/tb321fu-quiet-surface/`。提前在 CPU 计算灯光常量时原画面一致，但两组都是 20.97 ms，没有保留该实验。

90 Hz 正式门禁在探针内明确保留所有原角色网格（模拟仍更新距离档位），35 秒内 1503 帧均为 1000 活体、0 代理，主绘制和描边各提交中位数 3,650,100 三角形。平均 42.78 FPS，最慢 5 秒为 41.8 FPS，最后 5 秒为 43.4 FPS，rAF P95 44.5 ms。60 FPS 门禁失败，平板恢复原刷新设置，Stop 资源 99/99 释放。见 `.workbuddy/tmp/tb321fu-quiet-90-all-mesh-gate/`。

完整角色无断肢遮罩时，主面省掉切口材质混合和遮罩判断，描边只省掉遮罩判断；有任一遮罩标记、刚体或延后编码的冻结绘制沿原管线。角色实例不分批、不重排，燃烧/受击仍根据已有输入选择对应着色。冻结 GPU 配对 P95 从 18.61 ms 变为 17.76–17.83 ms，同帧回读完整一致（`AETHER_CROWD_WHOLE_COMPARE=1`）；动效、带遮罩及两遍索引保留均有定向测试。紧凑顶点布局另测原始精度不变，但 P95 只减少约 0.16 ms 且需要额外顶点缓冲，未接入。原始数据见 `.workbuddy/tmp/tb321fu-whole-actor/`、`.workbuddy/tmp/tb321fu-vertex-layout-compact/`。

此后 90 Hz 门禁仍失败（`.workbuddy/tmp/tb321fu-whole-90-gate/`）：35 秒内 1554 帧均为 1000 活体原网格、0 代理，两个绘制遍各提交中位数 3,650,100 三角形，平均 44.20 FPS，最低 5 秒 42.4 FPS，最后 5 秒 44.0 FPS。平板刷新设置已还原，Stop 资源 100/100 释放。零代理探针在改写前登记回滚，准备阶段失败也随 Stop 恢复正常策略。

复验读回帧实际选中专用主面管线的批次数为 4／0／4，像素逐字节一致，故意改色反例仍被识别；同次 GPU P95 为参考 18.61–18.68 ms、候选 17.83–17.89 ms。见 `.workbuddy/tmp/tb321fu-whole-actor-receipts/`。

试验给平面固定障碍建立格网，只缩小空路径检查的候选。第二层离线回放 900 tick 的 46,152,000 字节（位置、速度、玩法与导航诊断）与原路径一致，但补齐固定几何快照后的 Windows 原／试验／试验／原求解 P95 为 7.08／10.78／11.57／7.61 ms。格网未接入正式路径；下述 44.23 FPS 与诊断轮是该试验期间采集的，不能解读为本提交性能提升。

旧 44.20 FPS 轮还存在 P-01 粒子组合预载超时，故只能证明帧率未达标。CDP 请求记录显示 Play 同时拉取多组资源时，串行读取图集触发原有 4 秒截止；组合预载现分小批并发读取独立贴图，运行时触发仍按层顺序失败即停。真机重新启动时，该组合四张图集约在 Play 后 2.85 秒开始、3.47 秒完成，未出现预载错误。帧率门禁现要求预载诊断显式为 null；这条判据不能替代实际击破。

修复预载后的 90 Hz 基础战斗轻量轮持续约 35 秒（1549 帧），未引爆油桶，1000 活体原网格、0 代理，角色主绘制和描边各提交中位数 3,650,100 三角形；平均 44.23 FPS、最慢 5 秒 43.2 FPS、rAF P95 44.5 ms，60 FPS 门禁仍失败（退出 1）。同设备另录 Chrome Performance 诊断（退出 0），可匹配样本 GPU P95 18.55 ms（scene 18.02 ms），CPU 群体求解单步 P95 12.0 ms（接触 5.5 ms）。诊断轮掉了 8 个 GPU 时间戳样本，且含录制负载，不能拿它的 FPS 代替轻量成绩。轻量轮的玩家位移不足 0.01 m；移动战斗及 Android 系统呈现帧率仍待验证。数据见 `.workbuddy/tmp/tb321fu-crowd-collision-grid-90-composition-214918/` 及同名 `-detail` 目录，Stop 回收 100/100，平板刷新设置已还原。

同一次诊断按 frameId 对齐 525 帧，GPU 全部超过 60 FPS 的 16.67 ms 预算；305 帧只有 GPU 超预算，220 帧 CPU 回调和 GPU 都超预算。普通战斗粒子仍开启，VFX pass P95 为 0.13 ms；该指标不含角色受击着色，也不能当作关闭所有特效后的实测。

移除格网试验后，按同一基线重新跑 90 Hz 门禁（`.workbuddy/tmp/tb321fu-crowd-no-barrel-90-220215/`）：35 秒内 1558 帧，仍为 1000 原网格活体、0 代理，主面／描边中位数仍各 3,650,100 三角形。平均 44.48 FPS、最慢 5 秒 43.6 FPS、rAF P95 44.5 ms。无组合预载错误，Stop 回收 100/100；帧率门禁退出 1，设备刷新设置已还原。

原画质 GPU 冻结对照另试了在 toon 明暗分阶已饱和时跳过不参与混合的颜色计算，保留原顶点、索引、描边和非饱和过渡公式。该机位回读逐字节相同，改色反例仍能识别，但测试版 GPU P95 18.68 ms，原路径 18.15–18.22 ms；未保留候选着色器。见 `.workbuddy/tmp/tb321fu-crowd-toon-abba-215904/`。

基线 0598aed5 的四种角色原始 GLB 经正式解析后，主面有效顶点输入无逐位相同的重复项，包含位置、法线、UV 与四骨骼权重。仅描边可复用相同输入，正式路径已有该优化。进一步独立测试两条等值蒙皮路径（均保持约 365 万主面加约 365 万描边三角形）：

- 四个权重都为正时，用一次联合判断代替四次独立判断；两次基线 GPU P95 为 18.15 ms，试验为 19.46–19.53 ms。
- 将同一份已上传的骨骼矩阵按位镜像到整数纹理，只替换未混合姿态的调色板读取；基线 GPU P95 为 17.83–17.89 ms，试验为 18.61 ms。

两项冻结同机位回读均逐字节相同、改色反例可检出，Stop 分别释放 104/104、105/105 项资源。性能退化，均未进入正式路径；结论只覆盖该平板、该视角和冻结姿态。证据：`.workbuddy/tmp/tb321fu-four-weight-abba-220939/` 与 `.workbuddy/tmp/tb321fu-palette-texture-abba-221110/`。

系统呈现复验：同一基线、90 Hz、全屏、1000 原网格活体、0 代理、不引爆油桶。仅采集 Perfetto 的 `android.surfaceflinger.frametimeline`；按 Chrome 游戏 Surface 和实际显示 token 去重，取配对显示帧的实际结束时间计算。34.89 秒内实际呈现 1553 帧，间隔法平均 44.48 FPS，完整 5 秒窗口最低 43.6 FPS，间隔 P95 44.45 ms，其中 54 个间隔约 50 ms 或以上。同轮 rAF 平均 44.45 FPS，千人门禁退出 1，Stop 回收 100/100，设备刷新设置已还原。此证据说明慢帧同样发生于系统呈现；它不把每一帧的合成截止失约归因给某一个线程。原始 trace、消除 ADB 换行转换后的 trace 和逐帧统计在 `.workbuddy/tmp/tb321fu-crowd-present-90-221704/`。转换后重新编码可逐字节还原原始流，Trace Processor 已成功解析帧时间线；移动战斗仍待实测。

在 TB321FU 同类 Adreno 7xx 上，常规直接绘制的蒙皮角色复用原 80 字节实例缓冲，通过实例顶点属性读取原行，GPU 蒙皮运算、姿态快照、两遍索引与材质不变。六条可选管线都通过异步创建后才启用，失败保持 storage 绘制；缓冲由原槽持有，间接冻结和刚体继续用原路径。35 秒真机轻量轮仍是 1000 活体、0 代理，主面和描边各中位数 3,650,100 三角形，平均 45.70 FPS、最慢 5 秒 44.8 FPS，60 FPS 门禁失败（退出 1）；无预载诊断，Stop 回收 100/100。此前 44.48 FPS 为独立测试轮，此差值不能代替同状态 A/B。

实例属性试验用 `AETHER_CROWD_INSTANCE_COMPARE=1` 配合 `detail` 运行，按同机位冻结颜色像素做逐字节回读。原／属性／属性／原的结果约有 0.5–0.7 ms GPU P95 差值，正常和注入非零受击、燃烧的对照颜色均一致；该注入不能替代完整武器或断肢验收。原始记录在 `.workbuddy/tmp/tb321fu-instance-vertex-production-90-222700/`、`.workbuddy/tmp/tb321fu-instance-vertex-receipts-223243/`。另试先合并四权重矩阵再做点乘：同一冻结像素并不一致，未接入。

逐实例 Compute Skinning 对照以 05bd2a45 的 Adreno 实例属性直接蒙皮为 A。B 在同一 WebGPU 命令编码器里先对每个实例当前调色板和过渡快照计算位置与法线，再让原主面和描边共享 GPU 结果。按逐位相同的蒙皮输入去重，原索引、绕序、描边、着色和阴影输入不变。四批额外缓冲冻结轮合计规格 88,901,988 B（约 84.8 MiB）；每帧输出约 43.09 MB，按 60/90 FPS 外推为 2.59/3.88 GB/s 逻辑写入量。这个数字不等于硬件外存带宽或驱动显存峰值。

同一冻结 tick 429，A/B/B/A 的已计时 GPU pass 合计 P95 为 17.17／18.48／18.55／17.17 ms。B 的 scene P95 为 15.27–15.34 ms（A 为 16.65–16.71 ms），但新增 Compute P95 为 2.75 ms，抵消收益。B 共 271 个 GPU 样本，每帧覆盖 1000 个实例、两遍 8 次绘制，无 miss。冻结正常、注入受击与燃烧的最终颜色逐字节一致，改色反例可检出；补轮的接触阴影输入 8,176 个浮点值亦逐字节一致。GPU 原始记录见 `.workbuddy/tmp/tb321fu-per-instance-cache-abba-v2-223810/`、`.workbuddy/tmp/tb321fu-per-instance-cache-shadow-224406/`。本实验未进入产品。

90 Hz 前台全屏持续对照各约 35 秒，缓存 B／直接 A 平均 42.62／45.81 FPS，最慢 5 秒 42.2／44.8 FPS，rAF P95 均为 44.5 ms。逐帧均为 1000 个活体原网格、0 代理，主面与描边各中位数 3,650,100 三角形；B 的 1497 帧均记录两遍 8 次缓存绘制、无 miss，偶尔另含死亡尾段。两组都无组合预载诊断、Stop 回收 101/101，设备刷新设置已恢复，60 FPS 门禁都退出 1。记录见 `.workbuddy/tmp/tb321fu-per-instance-cache-live-v2-224601-A/` 和同名 `-B` 目录。此前一轮 B 的 live 缓存没有命中，且两组均出现预载超时，排除于性能对照。以上实测否决的是每帧写回每实例结果的实现；未外推到不会逐帧写回的常驻姿态表。

另用同一平板 WU-07 正式手枪路径作单角色退化检查：混合姿态、断肢首次提交、飞行和落地四对 Chrome 截图逐字节相同；原武器真实扣血及击杀、切口与掉件同帧接触阴影、落地间隙、Reset 和 Stop 9/9 均通过。该轮复用了桌面探针参数，因此桌面专属后续断言失败；移动参数重跑在专用标签导航处超时。不能把这两轮合称移动死亡链验收通过，或拿单角色截图代替千人性能。见 `.workbuddy/tmp/tb321fu-skin-cache-wu07-225113/` 与 `.workbuddy/tmp/tb321fu-skin-cache-wu07-mobile-225158/`。

常驻姿态表补验：生产源码为 `05bd2a4515c5471f349c3b3e8d41bde716c2ddd4`，测试 checkout 为 `83b88a41cf52f6869c9724c8e0bd45b0d2f3bd10`（仅新增上一轮记录）。同一 TB321FU（Android 16 / Chrome 158 / Adreno 7xx WebGPU），正式第二层、严格 HTTPS、前台全屏、1280×800。A 仍为生产的实例属性直接蒙皮；B 按原 WGSL 计算各角色在冻结 tick 实际使用的不同姿态的顶点位置与法线。第一次启用时在 GPU 预烘并等其完成；预烘不计时，后续计时帧无表写入。纹理和缓冲分别做各自的同机位 A/B/B/A，不能把两轮之间全部差异归因于存储介质。

| 只读表 | 已计时 GPU pass 合计 P95，A/B/B/A | Scene P95，A/B/B/A | 表负载、一次构建墙钟 |
|---|---:|---:|---:|
| `rgba32uint` 纹理 | 17.236 / 26.411 / 26.608 / 17.236 ms | 16.777 / 25.887 / 26.083 / 16.777 ms | 18,120,704 B，223.2 ms |
| `vec4f` storage buffer | 17.105 / 18.416 / 18.416 / 17.105 ms | 16.646 / 17.957 / 17.957 / 16.581 ms | 18,415,616 B，228.3 ms |

两轮冻结 B 的每帧均为 1000 个原网格活体，主面和描边共 8 次绘制、合计 7,299,600 个原三角形；990 只命中，剩 10 只混合姿态走原蒙皮，无其他 miss。正常颜色回读和三张对应截图在各自轮内逐字节相同，故意改色反例可检出；注入非零受击及燃烧后的 B/A 最终颜色哈希相同，且不同于正常颜色。命中由计时帧实际绘制收据核实；颜色回读未单独记录常驻命中，也未比较 AUX 或深度。两轮 Stop 均回收 105/105，探针均退出 0；buffer 轮计时前有油桶组合预载超时。两组 GPU 计时均退化，候选均未进入正式路径。该实验没有测持续 FPS，计时前的实时战斗帧率属于原路径。

原始记录在 `.workbuddy/tmp/tb321fu-resident-pose-abba-225800/`、`.workbuddy/tmp/tb321fu-resident-buffer-abba-230030/`，各自包含 `01-1000-resident-abba.json`、分配、像素回读、截图和 Stop 收据。冻结探针复跑：在仓库根用 `node .workbuddy/tmp/crowd-slack-cpu-20261206-b/resident-pose-probe.mjs <CDP端口> <专用标签> <HTTPS地址> <记录目录> detail 1000 9`，再把脚本名换成 `resident-buffer-probe.mjs` 重跑；两者均使用 `AETHER_CROWD_INSTANCE_COMPARE=1`，还需按正式探针设置当前 ADB 路径和 transport。这是本机实验脚本，正式验收仍用下文的 `tablet-crowd.mjs`。

同一生产源码另测两项保留原顶点、索引顺序和两遍画质的优化，均未接入：

- 每帧在 GPU 按实例算一次朝向的 `sin/cos`，两遍共用。通过 storage 读时 Scene P95 17.039 → 17.236 ms，且该轮新增 Compute 漏打点，不能用其合计当完整 GPU 耗时；改用实例顶点输入并补计 Compute 后，A/B/B/A 的合计 P95 均为 17.170 ms，新增 Compute P95 约 0.066 ms。候选每千人每帧上传 80,064 B、写出 8,000 B；原实际绘制和冻结色彩均核对。见 `.workbuddy/tmp/tb321fu-instance-yaw-abba-230831/`、`.workbuddy/tmp/tb321fu-instance-yaw-vertex-abba-231130/`。
- 只把正式主面和描边的 32 位 GPU 索引等值换成 16 位，保持每个索引及其位置。GPU 合计 P95 的 A/B/B/A 为 17.170 / 17.039 / 17.039 / 17.105 ms；四批八个索引缓冲总计 352,800 → 176,400 B，不代表实测带宽。两遍仍提交 7,299,600 个原三角形，正常和注入受击、燃烧的冻结像素一致，改色反例可检出。实测差值只有 0.07–0.13 ms，且未做持续 FPS 复验。见 `.workbuddy/tmp/tb321fu-index16-abba-231334/`。

另试走廊两侧分批布置（保留正式 48 只，加 952 只测试怪，各类型 238 只）：90 Hz、35 秒平均 53.45 FPS，最慢 5 秒 52.6 FPS，rAF P95 44.4 ms。全程 1000 活体原网格、无代理，79 次射击、77 次命中；玩家只移动 4.70 m，最后仍被围住。60 FPS 门禁退出 1，同时出现油桶组合预载超时，也未通过持续移动条件。此轮布局、可见覆盖和接触负载不同，不能用与站桩的数据差当作代码加速。原始数据见 `.workbuddy/tmp/tb321fu-traversal-corridor-v1-90-231720/`。

千人压测启动后仅在当前测试页临时隐藏强化选择面板（含整屏暗幕）、切枪下拉框、武器属性和升级按钮。保留生命、弹药、雷达及其他 HUD；强化仍由探针按正式规则选择。Stop 会随 Play 会话还原；普通游戏和手动 UI 验收不注入此样式。

CPU 对照：平面群体的同一模拟 tick 里，接触修正复用带位移余量的候选对。跨桶时恢复原来的浮点累加顺序，超出余量就重建，候选表装不下就回退逐轮查询。碰撞半径、轮数与真实接触计算不变；三维及未声明输入稳定的调用保持原路径。第二层同输入回放 720 tick 的位置、速度、身份与诊断共 36,921,600 字节和旧实现完全一致。

TB321FU 90 Hz、前台全屏、1000 活体原网格、0 代理，主面和描边各提交 3,649,800 三角形。四段约 9 秒的 A/B/B/A 诊断结果（毫秒，B 启用候选复用）：

| 指标 | A1 | B1 | B2 | A2 |
|---|---:|---:|---:|---:|
| CPU 接触单步 P95 | 5.0 | 4.3 | 4.2 | 5.0 |
| CPU 群体求解单步 P50 / P95 | 6.1 / 10.9 | 5.7 / 11.5 | 5.8 / 10.2 | 6.3 / 10.7 |
| CPU 完整模拟单步 P95 | 13.5 | 15.3 | 13.0 | 13.4 |
| CPU 浏览器回调 P95 | 23.9 | 24.2 | 24.1 | 23.5 |
| 已计时 GPU pass 合计 P95 | 17.89 | 17.89 | 17.96 | 17.89 |
| rAF FPS | 47.15 | 46.26 | 46.21 | 46.38 |

接触子阶段的尾部耗时下降，完整模拟尾部及持续 FPS 没有稳定提升。B1 热状态从 0 升到 3，B2 和 A2 都在状态 3；四段均有油桶组合预载超时，未击破油桶，GPU 时间戳各缺 6–16 个样本。这是局部 CPU 对照，不是千人帧率或油桶验收。证据：`.workbuddy/tmp/tb321fu-contact-source-abba-90-234443-{A1,B1,B2,A2}/`；候选开关和调用数在每段 raw JSON。

开发提交 `9ae943569b71ad13160633b84c9a7fd63a64f575` 的 90 Hz 轻量复测：35.23 秒平均 46.75 FPS、最慢 5 秒 46.2 FPS，rAF P95 44.5 ms；1646 帧中有 68 个约 50 ms 或更长的间隔。全程 1000 活体原网格、0 代理，两遍各中位数 3,650,100 三角形，油桶组合预载正常，Stop 101/101，刷新率已还原。60 FPS 门禁退出 1，玩家只移动 8.8 mm，未验证持续移动或本版系统呈现。首次冷加载等待超时；此轮只改为接上已完成加载的专用标签，其余沿正式轻量门禁。见 `.workbuddy/tmp/tb321fu-contact-warm-90-235737/`。

移动战斗使用独立夹具 `floor2-traversal-v2`（`AETHER_CROWD_TRAVERSAL=1`）：保留正式首波 48 只，补足各类型 238 只，使用真正的固定步、碰撞、攻击、开火与换弹。从 tick 0 计时，保留逐帧原网格收据、逐 tick 实际位移与移动开火。布局初期大多数测试怪在玩家视距外，随正常规则参与战斗；部分测试出生胶囊有重叠，不是已验收的关卡布怪。移动轮与密集站桩轮分开看，不用二者差值估算代码收益。

TB321FU 90 Hz 全屏，完整轻量轮 35.02 秒平均 **64.38 FPS**，完整 5 秒窗口为 70.0／59.4／57.6／58.0／70.2／72.2／63.2 FPS，rAF P95 **33.3 ms**。逐帧 1000 活体原网格、0 代理，主面和描边各中位数 3,649,800 三角形。采样帧范围内移动 116.75 m、移动中实际射击 60 次，末 5 秒移动 22.35 m；第三个 5 秒窗仅移动 0.08 m。油桶组合预载正常，Stop 206/206，60 FPS 门禁退出 1。见 `.workbuddy/tmp/tb321fu-contact-warm-90-001438/`。此前 61.67 FPS 的完整原网格轮也失败（最低 55.6），最初含两帧代理的轮次已排除。未测此夹具 Android 实际呈现。

收紧同时间窗的路点、命中和换弹判据后复跑：35.08 秒平均 **63.30 FPS**、最低 5 秒 **57.2 FPS**，零代理及实际原网格收据通过；范围内移动 117.20 m、移动中射击 61 次、命中 68 次、换弹 4 次。该轮有油桶组合预载超时，门禁仍退出 1，Stop 307/307，刷新设置已还原。原始记录在 `.workbuddy/tmp/tb321fu-contact-warm-90-001756/`。

同夹具分项诊断（`.workbuddy/tmp/tb321fu-travel-detail-90-001301/`）：GPU pass P95 13.89 ms，慢窗 GPU P95 13.83–14.09 ms，主线程回调 P95 19.3–20.5 ms。慢窗里完整 CPU 模拟单步 P95 约 9.4–10.0 ms，其余还含角色装配、宿主与绘制编码，不能用不同项的分位数相减来归因。另有唯一一个 GPU 时间戳丢样，诊断轮不计入帧率门禁。
在该轮第 5–20 秒把 118 个主线程超 16.67 ms 的回调按 frameId 归并，回调、其内模拟步合计、角色实例刷新和 CPU 渲染各自的中位数分别为 19.1、8.1、3.5 和 2.4 ms；实例刷新独立于固定步计时，渲染包含编码。这些中位数不能直接相加，但说明减轻避让之外，实例刷新也是可测的优化点。

另一项 CPU 诊断将原避让投影、八次松弛搜索移入 Float64 WebAssembly，不改约束顺序；同输入 720 tick 状态逐字节一致。TB321FU 密集站桩 A/B/B/A 中，求解除接触 P95 为 9.0／8.5／8.3／10.2 ms，总帧率为 46.37／46.37／45.83／45.66 FPS；两个 B 分别执行 394,694／391,882 次 Wasm 投影，未回退。两端热状态不同，GPU P95 均 17.89 ms，帧率没有稳定改善，因此未接入。见 `.workbuddy/tmp/tb321fu-velocity-wasm-abba-90-000457-{A1,B1,B2,A2}/`。

同一生产渲染源码的冻结补测：在 GPU 上预计算每帧光照常量，保留原着色公式，计入新增 Compute 后 GPU 合计 P95 为 17.498 / 17.564 / 17.498 / 17.498 ms。另把当前姿态引用的原骨骼矩阵整理到每批连续的表，storage 候选 17.367 ms（A 为 17.170 ms，989 只命中），uniform 热点候选 23.593 ms（A 为 17.105–17.170 ms，657 只命中）。三项均提交原两遍共 7,299,600 三角形，冻结正常及注入受击、燃烧的最终像素一致；均未进入正式路径。原始记录：`.workbuddy/tmp/tb321fu-actor-light-abba-232852/`、`.workbuddy/tmp/tb321fu-compact-matrix-storage-233502/`、`.workbuddy/tmp/tb321fu-compact-matrix-uniform-233658/`。

第二层另用既有 A 档探针击破油桶（退出 0）：开始时 1000 活体、3,649,800 张角色主面三角形，手枪命中后 137 只 NPC 受影响、112 只死亡；tick 34 的闪光与爆炸图集同 tick 可绘制且年龄为 0，tick 35 绘制离线碎片。未发生预载重试或 GPU 错误，Stop 回收 104/104 并恢复完整油桶。此轮击破后剩 888 只，且开启截图，不作为千人帧率成绩。见 `.workbuddy/tmp/tb321fu-floor2-p01-composition-regression-215303/`。

~~~powershell
# 先设置 AETHER_CROWD_ADB（adb.exe 绝对路径）及 AETHER_CROWD_TRANSPORT（当前 adb transport ID）
$env:AETHER_CROWD_MIN_FPS = '60'
node tools/verify/tablet-crowd.mjs 52810 <tab-id> https://fangye-win11-office.tail6b29a2.ts.net:5100 .workbuddy/tmp/tb321fu-crowd-1k light 1000 96
# 移动战斗是独立配置，报告完整 5 秒帧率和同步的移动证据
$env:AETHER_CROWD_TRAVERSAL = '1'
node tools/verify/tablet-crowd.mjs 52810 <tab-id> https://fangye-win11-office.tail6b29a2.ts.net:5100 .workbuddy/tmp/tb321fu-crowd-traversal light 1000 35
Remove-Item Env:AETHER_CROWD_TRAVERSAL
Remove-Item Env:AETHER_CROWD_MIN_FPS
$env:AETHER_CROWD_CHROME_TRACE = '1'
node tools/verify/tablet-crowd.mjs 52810 <tab-id> https://fangye-win11-office.tail6b29a2.ts.net:5100 .workbuddy/tmp/tb321fu-crowd-1k-trace detail 1000 9
Remove-Item Env:AETHER_CROWD_CHROME_TRACE
~~~

### 开阔场 · 千人追击与场外补波

[打开千人压力测试 · 开阔战斗场](https://fangye-win11-office.tail6b29a2.ts.net:5100/?scene=assets%2Fscenes%2Fsandbox%2Fcrowd-open-1000.scene.json)，等资源加载完成后按 Play。固定 60° 斜俯相机；场地没有建筑和围墙。1000 只 NPC 从分散的 5×5 编队开始（四种原网格各 250 只），全部直接锁定玩家。它们会随玩家移动聚拢，攻击前摇和收势仍正常；开局填满视野，后续密度随战斗变化。四边配置屏幕外定时入口，每秒尝试补一小波。最多 1023 个活体，满员等击杀腾出席位；入口被占用时跳过重叠出生位。Stop / Reset 清除波次状态，原 Act1 仓储区不受影响。

场景用 `SpawnPoint.formation` 描述确定性出生网格，`RunRules.npcAggro` 选择全场追击，`RoomVolume.reinforcements` 依次循环房间内 `trigger: "timer"` 的波次组。普通进房／清场波沿原流程。新增项均为可选，旧场景保持原行为。编队占用或无可用导航会被拒绝并诊断。固定 Android 横屏验收使用如下参数，目标标签须能访问上述同源页面：

~~~powershell
$env:AETHER_CROWD_TRAVERSAL = 'open'
$env:AETHER_CROWD_MIN_FPS = '60'
# AETHER_CROWD_ADB、AETHER_CROWD_TRANSPORT 以及转发端口 / tab-id 以当次设备发现结果为准。
node tools/verify/tablet-crowd.mjs <cdp-port> <tab-id> https://fangye-win11-office.tail6b29a2.ts.net:5100 .workbuddy/tmp/tb321fu-open-horde light 1000 35
Remove-Item Env:AETHER_CROWD_TRAVERSAL,Env:AETHER_CROWD_MIN_FPS
~~~

TB321FU，90 Hz，前台全屏 1280×800、Adreno 7xx WebGPU：首帧 1000 只原模型中心分布在画面 15/15 个采样区，实测 24 只从画面外补入后进入视口。35 秒内实际绘制 1000–1023 个存活 NPC，零代理，主面／描边各中位数 3,758,400 三角形。玩家完成 13 个路点，移动 157.65 m、移动时射击 78 次，Stop 24/24。首轮平均 62.58 FPS，最慢滑动 5 秒 59.0 FPS，退出 1，尚未达到 60 FPS 底线。第 35 秒有 1020 个移动中 NPC，求解器单 tick 的最大残余穿入约 1.3 cm；这不是全时段的最大值。原始数据见 `.workbuddy/tmp/tb321fu-open-v3-B1-011233/`。GPU 分项 P95 13.37 ms（另跑的详细诊断，丢 5 个样本），接近 90 FPS 仍须缩短 CPU 慢帧及 GPU 时间。不可和旧仓储区路线跨场景算加速百分比。

系统呈现同样未达标：平板 Perfetto FrameTimeline 选 Chrome 游戏画面层，按实际显示 token 去重，34.93 秒呈现 2188 帧，平均 62.60 FPS，最慢滑动 5 秒 57.6 FPS，P95 33.33 ms；同轮浏览器 62.52 / 57.4 FPS。原始 trace、帧收据、逐帧呈现和截图在 `.workbuddy/tmp/tb321fu-open-v3-present3-012645/`。三个时间窗不同的探索轮不用于证明 CPU 候选有稳定增益。

收紧后的 `open-arena-horde-v4` 从普通 Play 的 `playNpcMeshes: "original"` 获得原网格，测试不覆盖 LOD。补波在正式 Play 中用当前视锥和角色保守包围体避开可见位置；无相机的 CLI 只检查导航和占用。TB321FU 运行 35 秒验证玩家通过 14 个路点、出框 tick 为 0、四边均有 NPC 从屏外进入。每帧活体 NPC 主面与描边各至少 3,675,000 个三角形；Stop 23/23。浏览器平均 60.53 FPS、最慢滑动 5 秒 56.4 FPS、60 帧门禁退出 1，证据见 `.workbuddy/tmp/tb321fu-open-v4-013332/`；上一版本的系统帧数据不可替代本次结果。

原模型模式跳过无消费者的距离 LOD 扫描后，另一次同路线轻量真机轮为平均 63.17 FPS、最慢滑动 5 秒 58.6 FPS；仍未通过。两轮的温度及浏览器调度可能不同，不能把差值全归给扫表。缩短描边顶点到片元接口的实验为平均 61.05、最慢 56.2，已撤回。证据分别在 `.workbuddy/tmp/tb321fu-open-v4-no-lod-scan-013916/` 和 `.workbuddy/tmp/tb321fu-open-v4-outline-013625/`。

同一 V4 布局另一次轻量复验：35.14 秒，平均 63.06 FPS、最慢滑动 5 秒 60.2 FPS，原网格、路线、油桶预载、Stop 23/23 均通过，退出 0。仍有同路线不足 60 FPS 的独立复跑，不将单次通过视为稳定达标或接近 90 FPS。证据在 `.workbuddy/tmp/tb321fu-open-v4-final-014332/`。

开发提交 `bc3b3fdd6df6546fdc9b4f9d8f871ca5178f3217` 的同版系统呈现复验：Chrome 游戏 Surface 在 34.78 秒呈现 2190 帧，平均 **62.94 FPS**，最慢滑动 5 秒 **59.4 FPS**，呈现间隔 P95 **33.33 ms**。同轮浏览器 62.54 / 59.4 FPS，门禁退出 1；原网格、移动、补入 24 只、Stop 23/23 仍通过。诊断用 90 Hz 已还原设备原来的最小/峰值设置。原始文件在 `.workbuddy/tmp/tb321fu-open-v4-final-present-014502/`。

#### V4 主面与描边成本复核

以 `00da96ae34deedd46a5bbfdd7e2b17beac507fc7` 为开发基线。编辑器移除重复的材质、变换和高亮上传，原有 `RendererCore.encodeFrame()` 仍负责在绘制前上传同一数据。压测工具只缓存同一实例修订号且实际绘制实例数相同的活体/死亡尾部统计；每帧照常拦截两遍 `drawIndexed`，验证实际索引范围、实例数与三角形数。这两处改动通过独立只读审核、类型检查、36 项渲染测试及 12 项台架测试。DISPLAY1 严格 HTTPS 的 NVIDIA Lovelace 编辑器冒烟 125/125，退出 0。球体层级悬停和选中分别绑定绿色及白色描边的原 GPU 参数，退出 0；见 `.workbuddy/tmp/open-v4-render-upload-{headed-0212,highlight-0220}/`。

上述两处改动合测：TB321FU / Android 16 / Chrome / Adreno 7xx，90 Hz、全屏 1280×800、V4 原路线，活体 1000–1023、14 个路点、移动射击 81 次、0 代理，主面与描边各至少 3,675,000 个活体三角形，Stop 23/23。Chrome 游戏 Surface 的 2182 个实际呈现帧覆盖 34.92 秒；按帧间隔平均 **62.45 FPS**，最慢滑动 5 秒 **59.2 FPS**（296 帧），P95 **33.33 ms**。同轮 rAF 62.41 / 59.0 FPS，60 FPS 门禁退出 1。仅去重上传的先前一轮为系统 62.90 / 59.8 FPS；与既有基线接近，未确认持续性能收益。证据分别在 `.workbuddy/tmp/tb321fu-open-v4-receipt-B-020903/` 与 `.workbuddy/tmp/tb321fu-open-v4-uniform-only-B3-020637/`；复算使用 `android.surfaceflinger.frametimeline` 的游戏 Surface、实际显示时刻去重及左开右闭的 5 秒窗口。

| 同设备单点冻结诊断 | 已计时 GPU pass 合计 P95 | 结论 |
|---|---:|---|
| 原绘制／只保留描边／只保留主面／省略两遍（tick 303） | 14.22 / 7.34 / 7.86 / 4.19 ms | 两遍都是主要开销，省略绘制只用于定位，不能作为帧率验收。 |
| 主面启用背面剔除（同 tick 303，两个 B） | 12.98 / 11.01 ms | 两遍仍各提交 3,758,400 个三角形，但最终颜色哈希不同，拒绝接入。 |
| 按绘制入口压紧顶点输入，保留所有 FP32 数据及顺序，关节索引无损改为 8 位（tick 302，A/B/B/A） | 14.16 / 14.02 / 14.02 / 14.22 ms | 两遍三角形和同机位颜色逐字节一致，省略对象和改色反例均可检测；收益不足，保持原路径。 |
| FP32 骨骼矩阵只存 12 个仿射元素（tick 302，A/B/B/A） | 14.16 / 14.16 / 14.16 / 14.22 ms | 普通及注入受击、燃烧状态的最终颜色一致，无可分辨收益。 |

拆项均从同一场景及正式网格取样，冻结窗口不计时钟推进和持续帧率。原始计时、控制帧及逐帧绘制记录见 `.workbuddy/tmp/tb321fu-open-v4-{geometry-confirmed-021659,compact-vertex-021931,packed-frozen-015952}/`。其他被拒候选：强制 120 Hz（系统 62.72 / 59.8 FPS，P95 41.67 ms）、预计算流场邻接（浏览器 61.03 / 57.8 FPS）、复用姿态查询身份与返回对象（系统 60.75 / 56.4 FPS）。均未接入，测试后恢复原刷新率。稳定 60 FPS 仍未通过；接近 90 FPS 的单帧预算约 11.11 ms，还需要能保留两遍画质的 GPU 降本，以及缩短模拟和实例刷新撞在同帧时的 CPU 慢帧。

在 `6134d2475054624b4db37c35b3798927f74c8027` 补跑两轮硬件诊断，仍各提交主面/描边 3,758,400 个三角形，没有改生产渲染。冻结 tick 302，仅替换片元颜色计算、保留深度和绘制的诊断，原／简化主面／简化描边／两者简化／原的 GPU 合计 P95 为 14.16／14.88／15.01／15.60／14.16 ms；改色可检出，此结果只否决该替换，不能反推原片元开销为零。另一轮在 tick 301 逐实例确认单位缩放后，省去顶点着色器的恒等缩放；A/B/B/A 为 13.43／13.30／13.30／13.43 ms，同机位最终颜色完全一致，收益约 0.13 ms，未接入。两轮均无冻结计时丢样，Stop 27/27，退出 0，见 `.workbuddy/tmp/tb321fu-open-v4-{fragment-cost-022639,unit-scale-022846}/`。

CPU 对齐用 `geometry-confirmed-021659` 的正式移动采样，按 frameId 找随后的 rAF 间隔超过 20 ms 的 199 个回调。它们的 CPU 回调 P95 为 22.0 ms，其中模拟和表现更新 P95 16.5 ms、实例刷新 P95 3.2 ms、动态绘制编码 P95 0.5 ms，分项百分位不可直接相加。短间隔（低于 12 ms）组的 CPU 回调 P95 为 16.2 ms。这些是相关性数据，不把系统掉帧归因给单一线程；但支持优先处理模拟慢帧与实例刷新堆在同一回调的情况。

#### V4 提前提交画面：TB321FU 原画质性能复验

在 Android 的 Adreno 7xx 真硬件上，普通 Play 选用原网格、且没有观察相机或预载阻塞时，编辑器先提交上一已完成固定步的 3D 画面，再画同一个 tick 的战斗叠层，随后在同一个回调消费输入、推进模拟和同步下一帧。角色、相机、描边、阴影和 VFX 继续按同一状态绘制；碰撞、开火、伤害和补波仍在原模拟内排序。代价是本次模拟结果最早到下一个绘制帧才可见；音频仍在开火所在回调处理。暂停、单步、预载和其他设备仍沿现有路径。

同一 TB321FU（Android 16／Chrome 158／Adreno 7xx WebGPU）、严格 HTTPS、前台全屏 1280×800、90 Hz、固定 V4 移动路线。每轮约 35 秒、14 路点、至少 1000 活体、零代理，两遍各至少 3,675,000 个活体三角形。帧率来自 Android 游戏 Surface 的实际显示时间，按显示时刻去重并算每个完整滑动 5 秒；门禁退出码另按浏览器逐帧和玩法收据给出。

| 顺序 | Android 平均 FPS | Android 最慢 5 秒 | 呈现间隔 P95 | 浏览器门禁 |
|---|---:|---:|---:|---:|
| 原顺序 A1 | 63.17 | 59.2 | 33.33 ms | 1 |
| 提前提交 B1 | 65.20 | 61.4 | 33.33 ms | 0 |
| 提前提交 B2 | 65.36 | 62.2 | 33.33 ms | 0 |
| 原顺序 A2 | 62.53 | 58.6 | 33.33 ms | 1 |
| 修正叠层顺序前，代码复跑 1 | 65.56 | 63.0 | 33.33 ms | 0 |
| 修正叠层顺序前，代码复跑 2 | 65.06 | 61.6 | 33.33 ms | 0 |
| 修正叠层顺序前，90 秒 | 64.15 | 59.8 | 33.33 ms | 1 |
| 叠层同 tick 与音频修正后，90 秒 | 64.14 | 60.4 | 33.33 ms | 0 |
| 同版第二次 90 秒 | 57.70 | 49.2 | 44.45 ms | 1 |

独立审核发现首版叠层读取了晚于 3D 的 tick，已修复并复审通过。最终真机功能复核：J 键真实命中，当前 3D、角色姿态和叠层一起在 tick 25 提交（当时 20 个攻击前摇），下一帧三者均读到 tick 27，叠层收到 1 个枪击效果。两幅 3D 画面的提交间隔是约 27 ms，这不是触摸到屏幕延迟。开火和受击音频各播放一次，暂停后无重播；暂停停在 tick 29、单步到 30，重跑切换 run 并恢复 tick 0、清掉上一局射击，再继续推进，Stop 21/21。正式 90 秒样本 37 路点、200 次开火和 178 次命中，Stop 23/23；原画质与几何门禁通过。99 项 Play／相机／观察回归、typecheck 和 architecture:check 均退出 0。原始证据：`.workbuddy/tmp/tb321fu-open-v4-submit-order-{A1-023810,B1-023912,B2-024018,A2-024118}/`、`.workbuddy/tmp/tb321fu-open-v4-production-submit-{B1-024302,B2-024405,long-024756}/`、`.workbuddy/tmp/tb321fu-open-v4-same-tick-submit-90s-025018/`、`.workbuddy/tmp/tb321fu-submit-order-overlay-0252/`。实验后恢复原刷新设置；目前平均约 64–65 FPS，仍未接近 90 FPS。

同一版本第二次 90 秒仍是 37 路点、200 次开火和 178 次命中，原画质和面数通过，约 40 秒后出现持续掉帧。第 15–30 秒浏览器 66.13 FPS、CPU 回调中位数 5.4 ms；第 75–90 秒为 51.93 FPS、CPU 回调中位数 14.8 ms。Android 有 66 次呈现间隔达到约 50 ms，起止热状态均报 3；没有同步频率和 GPU 分项，不能判定为 CPU 或 GPU 降频。证据见 `.workbuddy/tmp/tb321fu-open-v4-same-tick-submit-repeat-90s-025235/`。**长跑未稳定达到 60 FPS，也未接近 90 FPS。**

同轮 CPU 备选未接入：Worker 在真实战斗录制的 302 步上逐字节重现位置、速度、僵持标记及接触统计，冻结画面同时运行每 33.33 ms 一次重放的 A/B/B/A 两段 Worker 往返 P95 17.5／18.8 ms，GPU P95 均 14.16 ms；冻结 rAF 约 58–60 FPS。该回放没有把异步位置交回游戏，不能当持续战斗验收。最近邻内联过滤守住相同桶、距离、次序及输出；301 步逐字节一致，求解 P95 10.6／9.6／9.3／8.9 ms，未超出两次基线漂移。见 `.workbuddy/tmp/tb321fu-open-v4-{worker-solver-replay-023446,nearest-planar-replay-023701}/`。

GPU 后续候选：在实际上传的 E-03/E-04 网格确认四权重全为正，仅给烘焙姿态快路径编译去分支版本；检测到零权重的 E-01/E-02 和其余路径回退。TB321FU 两个冻结点的 A/B/B/A 全帧 GPU P95 为 14.16／13.57／13.57／14.16 ms（tick 303），12.39／11.99／11.99／12.39 ms（tick 600）。两遍各 3,758,400 个三角形，最终颜色含注入受击、燃烧的对照及改色反例通过，未验证原始 HDR、深度、真实断肢。约 0.4–0.6 ms 收益，低于本实验 1 ms 的持续测试门槛，不进入正式路径。见 `.workbuddy/tmp/tb321fu-v4-positive-weights-024606/`。

在 `4bffe37d06ebb37e9adea58076f57a730a99f7a5` 补录 90 秒同路线，用 frameId 对齐 CPU 和 GPU，再每 3 秒只读采样 Android CPU 频率。第 15–30 秒 GPU P95 13.30 ms；最后 15 秒升到 15.66 ms，其中场景 14.88 ms，避让求解 P95 仍约 6.4 ms。30 次采样中的四个 CPU 频率上限读数不变；GPU 频率接口对 Android shell 不开放。该诊断 Android 平均 63.56 FPS、最慢 5 秒 57.4 FPS，有 11 个 GPU 计时丢样，不作轻量门禁成绩，也不能归因前一次更严重的掉帧。证据在 `.workbuddy/tmp/tb321fu-open-v4-long-synchronized-counters-025606/`。

另按正式描边索引首次出现顺序紧密摆放 GPU 顶点，逐索引核对原三角形、绕序、位置、法线和蒙皮值完全一致；主面和描边各仍为 3,758,400 个三角形。冻结 A/B/B/A P95 为 13.43／13.37／13.37／13.43 ms，最终颜色及两种反例通过，场景 P95 始终 12.78 ms。约 0.07 ms 差值不足以接入额外缓冲。见 `.workbuddy/tmp/tb321fu-open-v4-outline-vertex-locality-025802/`。

### 直接测试酸液：第二层首房第二波

1. 打开上表第二层，Play 后按 **7** 换榴弹发射器，鼠标朝向追来的密集敌人，按住 J 或左键开火。用 WASD 在最初的大块道路内绕行；不要站桩等扑跃者贴身。可沿路面上侧向右、右侧向下、下侧向左循环，避免卡在路边掩体。
2. 出现“选择强化 · 战斗已暂停”时点选再继续。开发实际路线优先选 **尸髓回流**，没有时选 **重型弹头**，其余照常选择；每次选完重新按住 J。R 可正常换弹。没有修改弹药、奖励或强化资格。
3. 首波共 **48** 只 E-01/E-02。清完后停火，约 **2 秒** 后本房出现 **24** 只 E-03；不必走到下一个房间。开发样本正常完成了 48 次击杀与 7 次强化选择。
4. 呕吐者发出绿色酸团，约 **0.8 秒** 后在原瞄准落点形成粗黑边亮绿色池。离开亮边危险圆圈并继续沿道路绕行，把后续落点引到别处再观察旧池：池半径 **2m**，持续 **4 秒**，到时消失并留短暂沙灰边焦痕。后续新投射会生成别的池，不能把新池误认成旧池未消失。

### 直接测试爆尸：第三层沿公路进入 Boss 房

1. 打开上表第三层，Play 后沿公路向画面右侧前进，保持在道路中间，经过斑马线继续走。可用 D 为主，W/S 小幅修正，避开盾卫的黄色冲锋线和扑跃落点；本次已实测 **不开枪、不清首房** 也能沿现有道路进入 Boss 房，未添加跳房入口。
2. 右前方会出现巨大 Boss 和一群 **绿色胖爆尸**。接近群体边缘的一只，看到它周围的 **橙红色大圈/前摇刻度** 后立即向左后方跑开。触发距离约 **2.5m**；前摇基准 **1.5 秒**，有原规则抖动，爆炸伤害半径 **3.5m**。
3. 让它自己爆炸，观察黄白星芒、橙色碎片、黑色粗轮廓与随后沙灰边地面短痕；不要先开枪打死它。爆发约 **0.35 秒** 后回收，装饰痕迹约 **1.2 秒** 后消失。周围敌人和 Boss 仍会攻击，可用空格暂停，左上“单步”逐 tick 看清过程。

这两条都是正式现有关卡的原生玩法路径。原关卡没有专用选房菜单；第二层需正常清首波，第三层房间由进入范围触发，不要求前房先清。首房 `elite-dead` 会因 E-04 死亡直接结束，故第三层首房不是稳定的第二波酸液入口。

## 已接入的表现及边界

- 七武器共用既有 GPU VFX 管线：四把射线枪有更宽的分枪弹迹、枪口/命中；电锯使用真实挥击弧线，火焰使用真实连续喷射，榴弹使用逐 tick 真实投射物头部/轨迹与爆发。只有该次实际可画实例就绪才抑制相应旧 Canvas 枪效。
- R4 火焰改为细长火舌、薄墨线、黄白亮芯，沿真实射流方向排布；模拟时间驱动位置卷动、上升与图集帧内扭曲，soft 交界仍为 0.2m。真实燃烧 NPC 按 run/slot/generation 附着烟，并在蒙皮表面显示流动炭化斑块与灼热发光丝；不是全身红色 tint。暂停冻结、单步推进，状态结束/死亡/重开清除，不改变真实枪口、射程、伤害锥或命中。
- E-02 扑击、E-03 飞行/落地/酸池/被挡、E-05 自爆和结束痕迹复用正式敌人资源。危险轮廓和前摇提示保留，缺资源/预算不足继续走原保底。
- E-04 的真实冲锋同时有尘尾与 M4 连续 Ribbon，读取逐 tick 移动事实，不增加高度偏移。电锯和敌人近战复用真实挥击弧线。
- NPC 所有真实伤害来源复用既有 combatEvents；按 run/tick/slot/generation、武器及来源事件序号匹配命中。非燃烧伤害使用共用冲击星花，持续burn保留数字并由表面/烟反馈，短暂蒙皮受击脉冲不打断原 hit/death 动画。已有实际可画 GPU 实例才去掉重复 Canvas 星花；伤害/击杀文字及失败保底保留。
- 榴弹发射器的 GPU 头部、短轨迹、爆发已接线；资源失败继续 Canvas。默认 sandbox 保持原编辑用途。七武器及真实 NPC 受击/燃烧按下文分版本独立实操记录覆盖，接线检查与视觉证据分列；最终完整变更仍待独立终审。
- 当前关卡没有合适的既有 graph/compute 作者节点或静态跨面涂印语义，本次不添加这类摆件。三项能力的作者入口与支持边界仍见 [M4 指南](../architecture/vfx-m4-20261019.md)，不把系统能力等同于已在实战触发。

绑定真源为三份 `assets/scenes/act1/floor-*.scene.json`：七把武器的 `presentation.vfx` 和 RunRules 所在节点的 `VfxBindings`。
`tools/level/gameplay-vfx.mjs` 由 `gen-level.mjs` 调用，显式重建正式关卡也会保留这些绑定；本次没有运行整关重生成。
资产使用稳定 GUID，并进入场景 dependencies；各枪/标签共享 **15/16** 张纹理（新增一张榴弹头部，其他复用），没有为每把枪复制纹理。
共享装饰池仍为 256，Ribbon 共享点预算沿原系统；满池时可能减少装饰，不改变模拟或危险范围。

## R1 初次接入的历史验证与限制

开发原始记录在 `.workbuddy/tmp/vfx-gameplay-integration/`。
`development-09/result.json` 的 **31 项通过**：真实 headed、HTTPS、NVIDIA Lovelace 非 fallback；
三层直接从磁盘加载、四枪/13 标签和 14 纹理就绪；原生数字键/J/鼠标产生六武器实际事实；
原生击杀→强化选择→继续战斗；真实火焰/燃烧烟和三层自然盾卫冲锋。
手枪、成熟火焰、冲锋 Ribbon 分别做暂停同机位 GPU on/off 局部像素比较，原始 PNG 与阈值同目录保存。
所有 Stop 检查账目归零及真实纹理/缓冲销毁；场景 hash 验收前后相同。
这些像素比较关闭的是已有 Pass，属于受控测量；攻击/冲锋来源是原游戏输入/状态机。

R1 当时没有自然打到第二波酸液及 Boss 房爆尸，不把该历史绑定检查写成已实战触发；R3 后续实际补验见下文。
遮挡/透明混合/失败路径的通用能力继续复用 [M1](../architecture/vfx-m1-20261019.md)、[M2](../architecture/vfx-m2-20261019.md)、[M3](../architecture/vfx-m3-20261019.md)、[M4](../architecture/vfx-m4-20261019.md) 对应精确版本的既有独立验收；本次没有新增关卡遮挡几何或重新认证所有设备/繁忙波次帧率。
生产最小检查为 scene:check、typecheck、editor:build、architecture:check 与相关 owner 测试。
CPU 控制器/角色测试使用无 GPU 替身隔离 VFX 装配，其通过不作为 GPU 证明。
player-presentation 的旧 v7 迁移精确列表缺 v15→19 四项，是基线 `db170c5` 已存在的失败，未在本次修复。
knowledge 全工作区仍包含两份未跟踪架构草稿的三条既有诊断；本任务目录按单独 staged 版本检查。
开发通过仍需队列独立 Audit/Final Reviewer，本文不预授最终批准。

复跑：

```powershell
node tools/verify/vfx-gameplay-probe.mjs --headed --out .workbuddy/tmp/vfx-gameplay-integration/recheck
node --test tools/level/gameplay-vfx.test.mjs
```

探针使用本任务专属 Chrome profile/CDP，保留用户原窗口与 5100 服务，不写回正式场景。
旧 development-01–07 的过早 Play/输入、成长模态与未成熟粒子采样失败保留；不覆盖成通过记录。

## R2 漫画与激烈感强化

本轮直接重绘 14 张现有 SVG 矢量图集：深墨线、饱和橙黄、白芯、尖锐星芒、断裂碎片、分明的火舌/烟团与速度楔形，包含三帧形变及消散。保持纹理 GUID、图集尺寸和帧数。
`comic-pistol.vfx.json` 新增四组效果，保留原 `comic-muzzle/trail/impact` key 供原示例兼容；实际三层与关卡生成器改用分枪 key，仍只加载同三张枪械纹理。

| 内容 | R1 → R2 的纯表现变化 |
|---|---|
| 手枪 / 霰弹 / SMG / 狙击 | 原共用 0.045m 弹迹，改为 0.13 / 0.09 / 0.095 / 0.21m；闪光、命中尺寸及 0.08–0.34s 短促节奏各自区分 |
| 火焰 | 0.5×0.65m → 0.85×1.4m 火舌，初生不再缩成小球；仍 60/s，单发射器上限 64→48，寿命 0.5→0.46s，不延长末端射程 |
| 燃烧烟 / 火花 | 烟加大黑描边体积、12→8/s、64→16 上限；火花加尖锐亮芯，120→90/s、64→32 上限，依靠形状而非堆数量 |
| 冲锋 | 尾带 0.35→0.85m，橙白锯齿+深边；尘从 60→30/s、0.4→0.28s、上限64→24，并降低透明度和 sprite 图案高度；世界锚点不变，留在脚下而不盖住长尾 |
| 近战 / 酸液 / 扑击 / 自爆 | 图集统一粗墨线和分层爆发，装饰形变/短尾更明确；既有真实半径、攻击阶段、危险轮廓及结束事实仍由模拟持有 |

资源与池预算仍为 **14/16 纹理、256 装饰实例**，没有修改 Framework、模拟、相机、地形或光照，也没有加入全屏闪烁/强制相机抖动。
`scene-preservation.json` 对比 R2 基线三层：剔除仅武器 `presentation.vfx` 后，其余完整 JSON 结构 hash 相同。

R2 证据根目录为 `.workbuddy/tmp/vfx-cartoon-intensity/`。`before-02` 31/31、`current-02` 32/32，均真实 headed / HTTPS / NVIDIA Lovelace 非 fallback，无 console/GPU 错误；原生六武器、强化后恢复、三层 Play/Stop、真实燃烧和自然盾卫冲锋通过。
`current-02` 的额外一项为自然冲锋暂停后，原生 Step 按钮逐 tick 推进 20 tick 的三个全景帧，不是注入轨迹。
原始结果记录实际 checkout commit 与源码/资产 SHA-256；开发轮可能含未提交的候选字节，不能仅把当时 HEAD 当成全部资产快照。

前后样张为 `before-02/floor1-{pistol,shotgun,smg,sniper,flame,chainsaw}.png` 与 `current-02/` 同名全景；冲锋看 `floor3-charge.png`、新版本另有 `floor3-charge-1.png`/`-2.png`。
旧版来自测试 tab 对精确基线 `528ae3a` 的三层/VFX/sidecar 原字节投影，`projectedSources` 列出各文件 SHA-256，不回退工作区，也不拦截用户 tab。
`first-comparison.json` 记录八组正常游戏相机的 viewProj/eye/viewport 完全相同；自然战斗 tick/目标可不同，不能当作同输入性能基准。
已目检全景与局部，判断依据为粗线条、色块/连续性和分枪轮廓；GPU on/off ROI 只证明效果可见，不证明审美更好。

R2 的 56 项相关 owner 测试、2 项绑定工具测试及完整 scene:check 通过；冲锋 owner 测试现核每个真实 move 历史位置均被消费，不再依赖旧尘率制造的粒子数量。typecheck、editor:build、architecture:check 通过，构建保留原 chunk 警告。
旧迁移断言及知识目录三诊断继续按前文单列，未修无关基线。R2 当时酸液/自爆重绘和绑定已有资源检查，但仍未自然打到对应后续波次，不把它们称为 R2 已自然实战触发；R3 后续补验见下文。
`before/` 首轮基线投影失败，是验证工具在纹理请求内同步调用 git 造成装配迟延/玩家死亡；改为 Play 前预载后 `before-02` 完整通过，旧失败记录保留。

复跑当前版本及独立基线投影：

```powershell
node tools/verify/vfx-gameplay-probe.mjs --headed --style-sequence --profile .workbuddy/tmp/vfx-cartoon-intensity/chrome-profile --out .workbuddy/tmp/vfx-cartoon-intensity/recheck
node tools/verify/vfx-gameplay-probe.mjs --headed --profile .workbuddy/tmp/vfx-cartoon-intensity/chrome-profile --compare-base 528ae3a1de1362f22ffe71879dca0f63e2b2bc84 --out .workbuddy/tmp/vfx-cartoon-intensity/baseline-recheck
```

最终候选由提交/push 后的精确 HEAD 再跑上述当前版本路径，命令/exit 与结果放同根 `final-command.log`、`development-final/`；队列独立验收/终审另行判定。

开发收尾：精确 `c10f536506c14daaa88c3dea24c3599af081ccf6` 的 `development-final` 与 `baseline-final` 均 **32/32、EXIT0**；后者另有 `baseline-command.log`，投影文件的基线与当前 hash 分列 `projectedSources` / `comparisonCurrentSources`。
`comparison.json` 核八组武器全景及三段冲锋帧的 viewProj/eye/viewport 相同；自然 tick 的差异原样保留。
此后仅修正本指南的节奏下界、sprite 高度表述并补录证据，不改资产、场景、生产/测试/工具源码；对应最终文档提交仍需独立 Audit 对最终 SHA 复跑及 Reviewer 批准，不预用旧目标的通过结论。

## R3 酸液与爆尸的现有关卡实战补验

R3 初版 `4bf299f` 只有 focused 验证工具及指南/目录变更，生产源码、VFX 资产和三层场景当时与 `20ab81b` 相同。初版独立审核发现末端痕迹不可明确辨认，后续按下文 R3-V01 修正了现有 ground-mark SVG/表现参数及其两个 meta；当前生产 TS 和三层场景仍不变。不新增场景、传送、刷怪或伤害入口。工具只读 runtime 快照指导原生键鼠，清波、换装、强化选择、前进和后撤均走原控件。暂停/单步使用原工具栏；GPU on/off 只作暂停后局部受控测量，不制造模拟事件。

初版证据在 `.workbuddy/tmp/vfx-acid-explosion/`。工具提交 `db1d2a6c78bf3c60cffe5ba033638a8060e82677` 的 `development-final/result.json` 为 **29/29、EXIT0**，原始命令与输出在 `final-command.log`；真实 headed / 有效 MagicDNS HTTPS / NVIDIA Lovelace 非 fallback，无浏览器/GPU 错误。该29项证明事件/生命周期/资源释放及局部GPU差异，不单独证明末端在普通镜头可辨。原资源预算仍为 14/16 纹理、256 装饰池，未扩容。

| 实际事件 | 同一身份的实测阶段（30 tick/s） | 证据 |
|---|---|---|
| 第二层首房 wave2，`nd_f2r0_sp2` E-03 | run1 / attack15 / actor11 / generation2；tick419 发射，443 成池，563 到时结束。真实半径2m、直径4m、池4秒 | `acid-start.png`、`acid-pool.png`、`acid-mark.png`；飞行/池/痕迹 on/off ROI 改变333/9470/376像素 |
| 第三层 Boss 房 wave1，`nd_f3r1_sp1` E-05 | run1 / attack12 / actor27 / generation1；死前 HP90、原生接近前摇；tick315 自爆，326 到时结束。真实半径3.5m、持续0.35秒 | `explosion-windup.png`、`explosion-burst.png`、`explosion-mark.png`；爆发/痕迹 ROI 改变17510/145像素 |

初版正常镜头中酸池落在实际道路、危险边界可读；爆花在绿色爆尸群中可见，原橙红前摇圈、其他敌人的黄色冲锋线保持。但独立 `audit-final` 指出酸液/爆尸结束后的深色小痕迹难以指认，ROI仅34/160像素变化不能作为普通镜头可读性通过，原失败证据保留。每次跟踪同一个 run/attack/source/generation，保留死前 actor、源节点、房间、原 SpawnPoint/wave、完整事件、位置、surface、阶段与预计结束 tick；不是拿后续新池证明旧池结束。`surface.nodeId=null` 是当前道路地面查询的实际返回，保留向上法线，不伪称绑定到某个道路 mesh。

原生暂停冻结 tick，单步到目标 end 时确认事件队列完整消费、无事件丢弃、池/爆发实例消失且同帧产生痕迹；再单步60 tick确认该痕迹回收。两层均 Stop 后实际销毁14纹理和缓冲，Play账目归零；重新 Play 加载就绪再 Stop 通过。正式场景/生产源码资产的逐文件 SHA-256 验收前后相同。

坏资源回归单列：同一工具提交的 `fallback-final/result.json` 为 **16/16、EXIT0**，命令输出在 `fallback-command.log`。`--bad-pool` 仅拦截本测试 tab 的 `comic-acid-pool.svg`，返回无效SVG，场景与真实攻击路线不变。原生清波后仍有真实酸池/伤害阶段，资源诊断明确，GPU未把不可画实例标记成功，原绿色危险池保底继续可见；13张已加载纹理释放、重开及同攻击结束/痕迹回收均核对。它是故障注入，不能与正常14纹理美术样张混称。

R3 初版相关现有 enemy planner **3项**回归通过，覆盖阶段/真实直径/结束、预算及不可画纹理保底、blocked不成池和不可变自爆位置；不是用这些模拟单测代替上述实战。`node --check` 通过。初版仅工具/文档变化，当时未重复 R2 的全build/scene门禁；architecture 与知识目录按当时影响检查，工作区三条既有知识诊断仍单列。后续 R3-V01 资产修复已补完整 `scene:check` 与这3项 owner 回归。

本次没有自然命中障碍物的 blocked 酸液样本；保留现有相关单测能力证据，不声称已补齐该自然路径。也未重新认证全部设备或24只E03持续轰炸的帧率。旧 `explosion-01/02`、`acid-01/02`、`fallback-01` 的工具时序/错误等待或站桩死亡记录保留；不覆盖为通过。初版 `db1d2a6` 到 `4bf299f` 只有文档变更，hash复用仅适用于该历史范围，不能用它证明 R3-V01 新资产已验收。队列独立 Audit/Reviewer 仍以修复后的最终 SHA 判定。

### R3-V01 末端痕迹可读性修复

首次独立 `audit-final` 的生命周期/GPU/释放29项通过，但正常镜头看不清末端痕迹，结论为视觉失败，未覆盖成通过。原因是原1.3m/0.85s图案仅稀疏深线，和暗道路低对比，且新酸池/身体会遮住痕迹。

修复只修改 `comic-ground-mark.svg`、`comic-enemies.vfx.json` 的 ground-mark 和对应两个 sidecar：单帧128图集改成非闭合粗暗焦痕、沙灰折裂边与少量碎屑；装饰尺寸2.2m、持续1.2秒，前70%保持、末段淡出。没有亮绿池、闭合预警圆或发光危险区的语义。真实酸池/爆炸半径和end tick、地面锚点、深度/身体遮挡都不变；GUID、帧数、纹理数量与256池预算不变。此glyph也用于pounce结束，走相同surface shader和end消费；相关owner回归覆盖原pounce不可变落点，第三层普通收尾全景同时可见其沙灰裂痕。

探针仅追加同一目标end后的8/16原生Step全景，保留原首帧；酸池4秒期间持续原生避险，临近目标end才暂停，后续酸液自然落到别处。没有过滤普通镜头的其他特效或隐藏敌人。`mark-fix-03` 两路线 **29/29、EXIT0**，`mark-fix-03-command.log` 保留输出：酸液attack16/source17/generation2的end后，首帧仍有别的真实池；+8tick后其他池自然结束，叉车下方道路的同key焦痕可清楚指认。`acid-mark{-1,-2}.png` 与 `explosion-mark{-1,-2}.png` 为普通镜头连续帧，均保持真实敌群和危险提示；不是仅凭ROI阈值结案。该酸液序列HP83.4且running，爆尸回收时HP46且running，后续60tick自然回收发生在Stop前。

完整 `scene:check`（含15项场景测试）与3项 enemy planner 回归通过，原始输出在 `mark-scene-check.log` / `mark-owner-tests.log`；只改资源和验证工具，不增加生产TS依赖，未重复全build。提交后的源码/资产/工具逐文件hash与 `mark-fix-03` 比较，证明最终交付包含同一套已测新字节；独立Audit再对最终SHA评审正常镜头。旧坏纹理16项只保留其对应版本的故障/装配/清理证据；失败注入、资源加载、planner和危险保底生产代码未改，当前ground-mark新字节由本轮健康实战重新验证，旧hash清单不能证明新资产已验收。

身体或仍有效的其他酸池依然可以正确遮住残留；需在后续真实露出的短暂时刻观察，不保证每一帧可见。装饰尺寸不表示伤害范围，灰色残留不继续伤害；新的绿色池仍按自身真实阶段生效。`mark-fix-01/02` 的重叠样本和原 `audit-final` 视觉失败均保留。

复跑正常两路线与独立坏纹理回归（必须先有本checkout的5100服务；探针不会自动启动服务）：

```powershell
node tools/verify/vfx-acid-explosion-probe.mjs --headed --out .workbuddy/tmp/vfx-acid-explosion/recheck
node tools/verify/vfx-acid-explosion-probe.mjs --headed --only acid --bad-pool --out .workbuddy/tmp/vfx-acid-explosion/fallback-recheck
pnpm exec vitest run packages/zombie-game/test/enemy-vfx-planner.test.ts
```

工具默认使用独立 `.workbuddy/tmp/vfx-acid-explosion/chrome-profile` 和 CDP9343；端口占用即退出。仅关闭本次创建的Chrome，不碰用户标签或固定profile，不重启/停止既有5100，不写回场景。


## R4 七武器、NPC 受击与流动燃烧（独立实操记录，待终审）

当前数据流、v9 可选 flow、图编译/保存、GPU 实例字节与失败行为见[当前契约](../architecture/vfx-impact-fire-20261020.md)。场景仍 v23，仅三层的表现绑定变化；伤害、射速、命中、AI、弹药、波次与地形不变。

直接试玩建议：第一层从手枪开始，运行中用底部下拉框依次切换七种武器；电锯须近身，火焰须进入其真实 6m 射程并持续命中 NPC。观察枪口/弹迹、命中爆花与角色表面短脉冲；火焰命中后松开攻击，观察燃烧烟与身体流动发光/炭化在真实状态结束后消失。原生强化选择会冻结战斗，选择后重新按住 J。不要把只看见喷流当作已看到燃烧表面。

开发检查：55 项首批 owner、typecheck、scene:check、architecture:check、editor:build 已执行通过（构建保留原 chunk 警告）。随后26文件 **123/123** VFX/M4回归与最终typecheck、LF规范化后scene:check均exit0；原始日志在 `.workbuddy/tmp/vfx-impact-fire-20261020/`。实现提交 `254ffc0` 已推送。第一次 headed `wu3-headed-01` 因 WGSL 保留词失败，保留原图；更名后 `wu3-headed-02` 为 **8/8、EXIT0**：实际 flame、真实 NVIDIA 非 fallback、喷流 GPU 可见、15纹理加载与 Stop 销毁、0浏览器/GPU错误、场景 hash 未变。这是有界编译/喷流检查，使用 `--compile-only`，未把真实燃烧表面或完整七武器记为通过。后续 LF 规范化与 sidecar 同步单独记录字节；独立实操的具体版本与后续F01补验见下文，不把这8项作为最终完整结论。

基线 `baseline/` 最初七轮实际均为 pistol，不能作七武器覆盖；`baseline/selector-retry` 只确认 flame/launcher ID，没有稳定 hit/burn 记录。历史 R1–R3 的对应版本结果保留，不替代本轮。合并后旧酸液清波问题继续按前文单列，本轮没有接管或修改其玩法。

```powershell
# 有界编译/喷流检查；不等同于完整真实burn验收
node tools/verify/vfx-gameplay-probe.mjs --headed --only flame --compile-only --profile .workbuddy/tmp/vfx-impact-fire-20261020/chrome-profile --out .workbuddy/tmp/vfx-impact-fire-20261020/compile-recheck
# 原三层/七武器路径，武器选择须同帧核DOM value与runtime ID
node tools/verify/vfx-gameplay-probe.mjs --headed --profile .workbuddy/tmp/vfx-impact-fire-20261020/chrome-profile --out .workbuddy/tmp/vfx-impact-fire-20261020/recheck
```

独立实操已分版本记录七武器、真实NPC受击/燃烧表面和受影响生命周期，见下节；最终完整base→文档提交仍待独立终审，不将分轮覆盖称为一次全武器同测。flow 是有界程序卷动与材质流动，未实现物理 CFD。共享纹理仍15/16、装饰池256，未提高粒子容量；高负载满池会按既有优先级裁减装饰，危险提示与模拟继续。


R4-F01：首次独立 Audit 的 `audit-fb0bbed/result.json` 已记录真实alive E-01燃烧身份、扣血与GPU19时钟，但普通镜头被持续DOT强闪/星花遮住，尚不满足表面可辨。修正将原burn扣血追加只读来源标记，保留数字/旧hit/death动画，持续burn不重复强白脉冲或装饰星花；直接命中燃烧中NPC仍明显，非burn坏粒子保底保留。原失败图片不覆盖；精确 `34bbe477a3c349cf0b4455a08062e06115508063` 已完成下列pistol/真实burn表面、暂停单步与释放独立补验。


### R4 独立实操覆盖与直接观察

原始证据均在 `.workbuddy/tmp/vfx-impact-fire-20261020/`：

- `audit-fb0bbed/`（生产 `fb0bbedebca8096dbf75ba7f91a75c8e635fad66`）：六种武器 shotgun/smg/sniper/chainsaw/flame/launcher 的实际ID、真实伤害/接收者及释放有记录；该轮pistol未触发，capacity/alive派生断言错误及burn遮挡缺口保留，result为FAILURE，不能写全过。
- `audit-34bbe47/`（生产 `34bbe477…`）：shotgun直接命中回归与burn表面帧；该轮pistol焦点、单步/熄灭/重开时序错误仍为FAILURE，后续修正的是验收路径，未改游戏来制造通过。
- `audit-34bbe47-retry2/`（精确 `34bbe477a3c349cf0b4455a08062e06115508063`）：**25/25，audit-command.log EXIT_CODE=0**。仅pistol/flame定向补验；七武器覆盖由上述不同版本及未改武器规则/资产/投射物的范围组合，未声称全部在最后一轮同测。

第一层直接测试手枪时，选择后可按Tab离开武器表单再攻击；最终实操鼠标按住220ms与J按住300ms，弹药18→16，同一E-01 id4/gen1收到两次12点玩家来源伤害。火焰短喷命中后松开J，空格/左上暂停，再用单步观察：同一活体burn在tick49→61的12个原生单步中保留超过0.2秒的表面流动证据。`audit-34bbe47-retry2/flame-burn-flow.png` 的身体火丝/炭化可辨，保留的伤害数字会遮住部分身体，不保证每帧完整露出。

继续游戏后按S后撤、离开贴身敌人，观察该身份自然熄灭；最终样本tick110同NPC仍alive、outcome仍running，burn消失、对应动态实例19归0。它是状态到时清除，不是死亡/Stop造成消失。纹理15/16、装饰池256；flame Stop实际释放15纹理/3缓冲，重开新run无旧burn且ready后再Stop释放15/2，账目归零、场景回滚、0console/GPUerror。50路径服务核对仅共享dirty目录文档不同，游戏源匹配。

这些证据限定本机headed NVIDIA Lovelace和已观察的正常镜头；未认证任意设备、高负载帧率或所有遮挡条件。详见[当前契约的分版本表](../architecture/vfx-impact-fire-20261020.md#独立实操记录与验收边界)。生产代码停在34bbe477，本次仅补文档，最终完整变更待Final Reviewer。


FR-FLOW-01 作者操作：资源面板与图sprite节点的“流动强度”只有明确有限数值0才关闭；负数、清空/空白、NaN/Infinity或越界会报错并保留原配置与未应用草稿，Save仍被拦住。正数启用时速度必须0.1..8。原两个Panel的Apply/Save及Document撤重/CAS定向24项测试通过；未改实战绘制或玩法、未重跑完整GPU。细节见[当前契约](../architecture/vfx-impact-fire-20261020.md#fr-flow-01-作者输入修复)，待Final Reviewer对新target复审。
