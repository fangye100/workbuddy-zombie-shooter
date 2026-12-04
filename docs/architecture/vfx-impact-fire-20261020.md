# 七武器、NPC 受击与流动燃烧当前契约

日期：2026-10-20；实施基线 `5fe4d6fef23ab3e291ad748595047cb3c2ee33f8`，场景 v23。本文说明实现与待验收边界，实际试玩见[Act1 指南](../animation/vfx-gameplay-integration.md)。M4 compute、Ribbon、soft、投影与图编辑的既有能力/UI均保留，未另建简化播放管线。

## 事实与责任

`packages/runtime/src/weapon-combat.ts` 在原攻击流程追加只读 VFX 事实：开火、射线、实际接触、逐 tick 投射物段及终止。伤害、射速、弹药、范围、AI、命中计算不变。`WeaponDamageFacts` 携带 weaponId/vfxSequence，`packages/zombie-game/src/session.ts` 的既有 applyDamage 在同一 combatEvents 中保留该来源。命中先记录接触快照再实施原伤害，所以致死与槽位复用仍可按身份消费；持续燃烧保留武器来源但不冒用初次命中的序号。

`presentation/vfx-planner.ts` 按 run/tick/weapon/slot/generation 与序号匹配射线/接触，不合并散弹的不同事实。所有 NPC 伤害复用既有事件游标：已有武器 GPU 命中则不重复星花，其他非燃烧伤害由 combat.damage 共用效果覆盖；真实burn tick携带只读 damageKind:burn，主要由原表面shader/烟反馈，不逐tick重建冲击星花。完整 combatEvents/伤害数字不减少。失败实例不抑制 Canvas，伤害数字/击杀文字保留。

`presentation/continuous-vfx-planner.ts` 在原职责内消费电锯/火焰/榴弹事实，逐 tick 更新头部和短轨迹、消费 projectile-end，并在真实爆炸事实处产生爆发。终止与多 tick 追赶不得复活过期头部。PlayVfx 统一装配七武器与标签，只有该次实际 drawable 后才抑制旧 Canvas；坏资源/缺图/预算不足仍走原保底。共享装饰池256不变；纹理由14增加至15/16，唯一新增纹理为 comic-grenade.svg，其余共享原图。

`NpcMotionPresentation` 从既有非burn伤害/死亡时间戳派生短受击脉冲，不改变原 hit/death 选片与优先级。RuntimeBridge 将脉冲与真实 burn 状态送入既有动态蒙皮实例；同 run 内必须匹配 id/generation 且 alive，死亡/过期/槽位复用不继承燃烧。

## 持久化与作者能力

`packages/scene/src/vfx.ts` 的独立效果资源版本 **9** 新增可选 `flow:{strength,speed}`，只支持 sprite；strength ∈[0,0.6]、speed ∈[0.1,8]，非法/旧版本携带新字段显式诊断。v1–8 经原 migrateVfxAsset 升至9，不凭空添加 flow，不改磁盘直到保存。场景版本仍23，没有新增场景语义。

原 VFX 面板增加“流动卷曲强度”“流动速度”，只有明确有限数值0才关闭；负数、空/空白、NaN/Infinity及越界输入显式诊断并保留原配置/未应用草稿；启用时速度同样校验；Apply→Undo/Redo→Save/CAS→Reload 沿原 VfxDocument。typed DAG 源图仍为资产8/图2，在 sprite.params 增加可选 flow 白名单，旧图不变；原图节点属性面板、撤重/CAS和 runtime compileVfxGraph 保留并编译该字段至派生 v9 effects，派生 effects 仍禁止存回源图。原 compute/Ribbon/decal/soft 参数与交互不替换。

正式 comic-gameplay-soft.vfx.json 升9，原GUID/三帧图集与绑定保留。火焰60/s、上限48；烟8/s、上限16。火舌改为细长连续形状、薄墨线/亮芯，沿真实速度投影排布，卷动位移与帧内 UV 扭曲随模拟时间，带上升加速度与消散。装饰行程约4.75m加半图高度0.95m，不以装饰延伸真实6m伤害射程。soft 0.2m、原深度遮挡/透明排序保留。flow 发射目前显式 CPU 模拟兼容，GPU负责材质/绘制；不静默送入尚不支持flow的compute模拟。

## GPU 字节与生命周期

VfxPass 实例仍 **96B/24 floats**：20/21 保持 softDistance/bias，22/23 使用 flowStrength/flowPhase；无flow值为0，旧路径保持原样。相机 billboard 的flow效果按速度投影排列；其他效果仍用原随机旋转。UV扭曲限制在当前帧半像素边界内，避免采到相邻图集帧；保留预乘alpha、深度及aux描边mask衰减。

动态蒙皮实例仍 **80B/20 floats**：16/17继续 pose transitionWeight/snapshotMatrixBase；18为impactPulse；19为burnClock（0关闭，1+simulationSeconds开启）。原材质纹理/光照是底色，在原 dynamic.wgsl 的雾化之前叠加受击与燃烧；不覆盖原轮廓/HDR。燃烧在原模型局部坐标形成随皮肤三角面变形的炭化斑块、上移流动热丝与视角边缘发光，不是脚底sprite或整身红色tint。

时间只来自runtime tick/fixedStep和粒子age，不用墙钟。暂停重复帧保持时钟，原生单步推进一tick；真实 burning 消失/死亡/换代后19清0。Stop沿原 PlaySession ledger 销毁VFX与动态资源，重开重新装配，无持久shader状态或额外材质复制。

## 独立粒子编辑器

从「资产 → 粒子编辑器…」进入，选择或输入项目内的 VFX 资源路径后点「打开粒子资源」。选中 v10 效果表中的单个 Sprite 或组合可独立预览，无需场景节点。图源请在「VFX · 可视节点图」编辑；Ribbon、贴花、其他效果类型与场景绑定仍走原入口。

3D View 支持拖动环绕、滚轮缩放和重置机位；中性地面只作为预览参照。打开默认播放。暂停后可单步，或者设置种子后固定种子重播；循环控制的是预览时间段，与资产原有的贴图循环字段独立。有效参数立即用于预览，即使暂停也以同一 tick 和种子重算；没有连续发射参数的 Sprite 每轮只播放一次。可调颜色、尺寸、寿命、混合、模拟后端；带发射参数时也可调发射速率、容量、速度和散角。GPU 请求仍受原 VFX 兼容规则限制，回退时状态行显示实际 CPU 模拟及原因，粒子仍由 WebGPU 绘制。

「当前编辑与保存」持续显示当前资产路径及源版本，独立于待打开路径。只改待打开路径时，保存暂停，可点「改回当前资产路径」恢复；打开失败会恢复上一个已加载的路径，读取错误和编辑状态分别显示。「保存粒子资产」只写当前资产和其 sidecar，复用 VfxDocument 历史与 CAS，未选条目逐字段保留。无效表单阻止保存；磁盘冲突保留草稿，用户可用「放弃草稿并重读」明确放弃。保存后关闭/整页刷新，再打开工作区会从磁盘重读原路径与条目（本标签页记住选择）。读盘/保存需有 devfs 的编辑器服务。

工作区是模态窗口，打开时普通场景 Play 菜单、按钮和快捷键不可从该窗口操作。正式编辑器命令 `editor_play` 仍可经已启用的 [Editor MCP](../43-GameplayDevelopmentWorkflow.md) 启动原 Play；它走同一个启动函数，回收独立预览画布与资源、保留尚未保存的作者草稿。Stop 后从资产菜单重开可恢复草稿。预览不接管游戏或主视图的 VFX Pass。

实现入口为 `apps/editor/src/services/particle-workspace.ts`；只读验收状态 `window.__editor.particleWorkspace.snapshot()` 包含参数、固定 tick、实际后端、绘制和释放摘要。持久化实操可用独占的 `.smoke/editor-ui-*/probe.vfx.json` 与匹配 sidecar，通过可见路径框打开；可引用正式贴图，勿修改正式资产。GPU 像素与交互须在严格 HTTPS、DISPLAY1、真实 WebGPU 环境另验，定向测试不代替该证据。

### 生命周期曲线与发射加速度（PE-02A）

单 Sprite 的参数区可编辑「尺寸曲线」「透明度曲线」「颜色渐变」。未设置时显示默认预览（尺寸与透明度系数为 1，渐变为白色），点「启用」才写入首尾两个默认点；「恢复默认」撤掉该字段。色条以线性色域插值，展示渐变本身；3D View 使用渐变乘以基础粒子颜色并应用贴图和原混合。透明度曲线是原有淡出之上的倍率。

每条曲线支持 2–8 点。「添加关键点」插入最大时间间隔的中点并沿当前曲线取值。点图或用「关键点」下拉框选点；可编辑所有点的值，只有中间点可删除或修改时间。时间归一化到 0–1，需严格介于相邻点之间；端点固定在 0 和 1。尺寸倍率范围 0–8，透明度倍率 0–1，颜色用拾色器。带发射参数时可分别编辑 X/Y/Z 加速度（−30 至 30 m/s²）；仅显示缺省的 0、其他参数编辑或保存均不会补写缺省加速度。

有效改动沿用当前 tick、种子与机位，进入同一撤销/重做历史并按原版本 CAS 保存；无效输入保留上一份有效曲线和 3D 预览，同时阻止保存。DISPLAY1 复验可选 `comic-motion` 的 CPU Sprite 与 `comic-compute` 的 GPU Sprite（保存仅用独占副本）：暂停在已有粒子的 tick，逐项修改尺寸、透明度、渐变、加速度并对照同机位画面；再撤销/重做、触发磁盘冲突、保存并整页重开，在同 seed/tick 复核数据和画面。节点图仍由原入口编辑。

### 多发射器组合（PE-02B）

在同一 v10 资源内新建或复制组合，通过「组合预览」切换。可新增、复制、移除、排序及启停各层；独显只影响当前预览。层只引用同文件 Sprite 键，下面的基础参数和曲线修改原 Sprite，所有引用该 Sprite 的层共用这份值。时间条显示延迟、发射窗口、尾迹和播放位置；一次 Burst 或半开区间的持续发射走同一 1/30 s 默认时钟。组合键与效果键不能重名，每个组合有 1–8 层、每文件最多 8 个组合；延迟 0–8 s、持续 0.1–8 s、每次 Burst 1–32 颗。组合使用 CPU 模拟、WebGPU 绘制，持续单层限 120 个/s、128 颗，启用层保守预算总计 256 颗。单 Sprite 的 GPU 路径保持可用。

先用 `assets/vfx/comic-motion.vfx.json` 的 `layered-sprite-demo` 验证 3D View，再在已登记的 `assets/scenes/sandbox/vfx-m3-author.scene.json` 走 Play，观察新增的 `nd_pe02b_composition`。原五个单效果节点保留；场景「作者 VFX」也可选已有组合键。组合在场景进场后按 tick 0 起算、播放一次，采用节点固定锚点，拒绝组合与作者 motion 路径混用。预览和 Play 复用 Runtime 调度；原 Play 粒子池负责老化，重复渲染不重新发射，迟到贴图按原 tick 追帧且不创生过期粒子。Reset/Stop 清除上局资源。组合另有通用触发入口；P-01 的进场预载及破坏投递属于 PE-03。

主效果表只接受 v10。八份正式效果表已显式迁移，原 GUID、effectKey 和效果参数保持不变；配套 sidecar 只同步源哈希。需要迁移其他保留的旧效果表时，显式传入文件：`node tools/scene/migrate-vfx.mjs --write assets/vfx/<name>.vfx.json`，之后用 `--check` 核对版本与哈希。运行时、打开和保存不会隐式迁移。独立图资产及图 schema 保持原样，其编译结果使用当前 v10 效果表；较新的未知版本明确拒绝。场景 schema 没有因此升级。

### P-01 破坏时的四层粒子（PE-03）

正式 WU-06 场景中的 P-01 油桶通过已登记的碎裂 profile 引用 `p01-barrel-burst.vfx.json / barrel-burst`。Play/Reset 准备阶段按 profile 身份去重，限 8 个 profile、4 秒；AuthoredVfx 按资源 GUID、路径、组合键与质量档准入并缓存 program 和纹理。准备失败或超时只报该资源诊断，战斗恢复推进，不补播已错过的首拍。Stop/Reset 取消旧代读取并回收原 VfxPass。

正式武器令 RuntimeSession 产生首次破坏事实。Play 在桌面碎片与手机离线轨道分流前，用同一事实的 tick/seed 同步投递共享调度器。中心采用完整渲染网格局部 bounds 中点经真实 TRS 变换；网格不匹配时采用该节点世界 collider bounds 中心。旧单 Sprite/Impact 伴随效果保持原碎块回调和接触点，NPC 和碎裂预览的原入口保留。组合不修改伤害、碰撞和导航；桌面仍跑原碎块，Android UA 仍用离线 GLB，碎块失败也不阻止组合。

| 层 | 首次调度 | 桌面 | 手机 |
|---|---|---|---|
| 闪光、火球 | 破坏 tick | 各 1 颗 | 各 1 颗 |
| 火星 | 延迟 0.067 s，30 Hz 第 3 tick | 16 颗 | 5 颗 |
| 烟 | 延迟 0.15 s，发射窗口 0.65 s | 24 颗/s | 8.4 颗/s |

稳定层 ID 的 `mobile` 配置只减少或禁用层；未配置的闪光、火球完全相同。粒子仍走既有 WebGPU Pass，火星使用 Burst 可选圆锥半角，不影响原持续发射方向。所有时间取首个不早于配置的固定 tick；追帧时第一可绘帧可已老化，首拍以事实 tick 为出生时刻。

Audit 使用独占 Vite 和 Chrome、严格 TLS、DISPLAY1 真实 WebGPU。在正式场景用原武器分别打破甲桶和 B 桶；在 `window.__editor.vfx.snapshot().play.fractureComposition` 保存 ready、events、firstFrames（提交给 Pass 的 tick、年龄和 drawable）以及 instances，并保留 GPU 画面、碰撞/导航和 Reset/Stop 证据。负例只阻断对应碎片 GLB，不能拦 profile、VFX 源或纹理；再去掉故障重跑。第一帧实际像素与渲染提交统计须另取，`firstFrames` 不是 GPU 绘制收据。Android UA 只验证路由和档位；实体手机尚待测。C 桶原有落地边缘问题独立保留，不能用本任务结果放行。

渐变值可用原拾色器或键入完整 `#RRGGBB`。两者共用一个关键点值；输入非法时保留上一颜色和预览，校正后用同 seed/tick 的像素确认。

## 验证与边界

相关 owner 覆盖不可变投射物/终止、多 tick 追赶、精确来源去重、drawable失败回退、非武器受击、状态代次/暂停/单步/熄灭/Stop、flow边界/迁移、图编译与资源CAS。M4原图/compute/soft/Ribbon/decal相关回归仍运行；CPU替身通过不代替真实GPU。

开发有界 headed 曾确认真实 NVIDIA、15纹理、实际flame喷流与销毁；首轮WGSL保留词失败保留，修复后8/8。该8项不是完整七武器/真实燃烧验收。随后独立实操按下表分版本覆盖，不把所有武器称为在最终一轮同测。基线七轮实际均手枪不能充当七武器对照；仅 flame/launcher 有实际ID确认的基线图。没有物理CFD、任意设备或高负载帧率承诺。


## R4-F01 持续燃烧反馈分离

首次独立 Audit 在 fb0bbed 的 `audit-fb0bbed/flame-live-burn-1.png` 观察到：真实burn状态及动态19时钟有效，但每tick DOT反复刷新强白脉冲并密集创建星花，遮住表面细节；该视觉缺口保留，不把仅通道数值非零当作表面可辨。

最小修正沿原 WeaponDamageFacts→CombatEvent 追加可选 damageKind:burn，只标记原持续燃烧扣血及其既有派生伤害，不改伤害公式/扣血tick/状态持续时间。未标记来源保留直接/环境受击；直接命中燃烧中的NPC仍触发一次原强反馈。NpcMotion原hit/death动画继续消费全部事件，单独的短冲击时钟不被burn tick重置；Bridge的NPC旧颜色闪烁也由该时钟门控，玩家路径不变。GPU与Canvas均不为burn tick画装饰星花，Canvas数字/击杀文字完整保留；这项样式规则不依赖粒子资源是否可画，非burn缺资源仍保底。原burning身份/生命周期继续控制表面Shader与烟，熄灭/死亡/换代不继承状态。

精准owner覆盖真实burn来源标记、原扣血总量不变、直接命中/未标记/坏粒子fallback、原动画保留、强脉冲自然衰减与burn kill不再触发强闪。修复后已在精确 `34bbe477a3c349cf0b4455a08062e06115508063` 完成正常镜头与生命周期独立补验，见下节；完整 base→最终文档提交仍待独立终审。


## 独立实操记录与验收边界

原始根为 `.workbuddy/tmp/vfx-impact-fire-20261020/`。以下均使用正式第一层、原生输入、headed NVIDIA Lovelace 非 fallback 与有效 HTTPS；没有注入生成/伤害/搬运实体或修改玩法。原失败不覆盖，版本与覆盖范围分列：

| 证据目录 / 精确生产版本 | 已确认事实 | 原失败与使用边界 |
|---|---|---|
| `audit-fb0bbed/` / `fb0bbedebca8096dbf75ba7f91a75c8e635fad66` | shotgun、smg、sniper、chainsaw、flame、launcher 的实际ID、玩家来源伤害/命中与释放记录；包含狙击致死快照、电锯真实近战、榴弹真实投射物/爆发 | result 为 FAILURE：pistol当轮未触发；capacity/alive派生断言有错误，不能写39项全过。burn原接线存在但强闪/星花遮挡，触发F01修复 |
| `audit-34bbe47/` / `34bbe477a3c349cf0b4455a08062e06115508063` | shotgun直接命中回归、真实burn表面帧 | result 为 FAILURE：pistol焦点/触发、单步状态、自然熄灭及重开释放的脚本状态/时序错误原样保留，不将该轮写全过 |
| `audit-34bbe47-retry2/` / 同一 `34bbe477…` | 最终定向补验 **25/25，audit-command.log EXIT_CODE=0**：pistol真实击中、flame表面/单步/自然熄灭、预算、Stop/重开及0浏览器/GPU错误 | 本轮只测pistol与flame；其余五种复用上列真实原始覆盖和未改武器规则/资产/投射物的边界，不冒称最终一轮七种同测 |

最终手枪经原生Tab离开武器表单后，鼠标按住220ms、J按住300ms，弹药18→16；同一E-01（id4/gen1）收到两次12点真实玩家来源伤害，DOM选择值与runtime武器ID一致。直接受击与F01后的保底/身份行为另有精准owner回归。

火焰短喷后仍跟踪同一alive burn身份，松开J再原生暂停/单步12tick（49→61），保留超过0.2秒的真实表面通道与普通镜头连续帧。`flame-burn-flow.png` 可辨身体火丝/炭化与烟；原伤害数字仍部分遮挡身体，这是保留的旧行为，未为截图隐藏。恢复后按S撤离，在tick110确认同NPC仍alive、outcome仍running、burn状态自然消失且对应实例19归0，未靠死亡或Stop证明熄灭。

当轮15/16纹理、共享装饰池256；flame Stop实际销毁15纹理/3缓冲、ledger归零并回滚场景；重开新run无旧burn、资源ready后再次Stop销毁15纹理/2缓冲。首次需要soft深度资源与空闲重开实际分配量不同，按分配账目核销，不硬要求两次缓冲数相同。0console/GPUerror、场景hash不变。50路径服务源字节核对49匹配，唯一不同为共享工作区原有dirty的 `docs/knowledge/catalog.json`，游戏源匹配。

最终证据是指定硬件与正常镜头下的实操/目检，不认证任意设备、极端高负载帧率或所有遮挡条件；ROI不替代全景判断。酸液清波的合并后历史问题不属于本轮补验。当前文档收尾不改生产/tests/资产/工具，最终base `5fe4d6fe` → 文档target尚待独立Final Reviewer完整终审。


## FR-FLOW-01 作者输入修复

Final Reviewer 在文档目标 `8b7de304` 阻断了作者Apply的静默删除：旧实现将非正数（含负数/清空）解释为关闭，且图入口过早清除parameterDraft。该问题只影响作者编辑，不把先前25项实战补验当成作者输入验证。

两个原Panel现在共用editor局部 `vfx-flow-input.ts`，在源Document/历史与预览修改前解析非空、有限十进制数值：strength在0..0.6；仅明确0返回关闭，正数开启时speed必须0.1..8。非法输入抛出明确诊断；原flow、源dirty、未应用草稿、undo/redo及预览保持，Save仍受未应用草稿阻挡。min/max/required仅作控件提示，按钮handler内部校验仍有效。原Save守卫仅局部抽成方法，继续使用原VfxDocument/VfxGraphDocument及CAS，没有替代作者实现。

`apps/editor/test/vfx-flow-author.test.ts` 直接调用两个原Panel的Apply/run/Save方法和真实Document；仅隔离DOM值容器、GPU预览副作用及写盘端口。覆盖负数、空/空白、NaN/Infinity、越界、启用速度错误、clean/已有dirty、失败后旧配置/草稿/预览/撤重/Save守卫不变，以及合法正数/边界、明确0和旧资源无flow的Apply→Undo/Redo→CAS保存。它是作者逻辑验证，不冒充原生浏览器/GPU验收。

本次定向24项测试、typecheck、editor:build、architecture:check均exit0，构建保留原chunk大小警告。原始日志在 `.workbuddy/tmp/vfx-impact-fire-20261020/fr-flow-01/`；首轮测试夹具误把迁移后对象当CAS原盘baseline的失败保留，修正夹具后真实原盘CAS通过。未改绘制、游戏、Shader、场景、资产或工具，没有重复完整GPU；原实战证据保留对应版本，修复target仍需原Final Reviewer复审。
