# 碎裂资产离线制作链（WU-02）

日期：2026-10-20。基线：codex/vfx-system-20261019（WU-01 批准 SHA 7c550b16 起）。
数据契约真源：packages/scene/src/fracture.ts（FRACTURE_VERSION=1）；开发总计划见
fracture-system-development-plan-20261020.md。

## 手机 P-01 油桶：同帧切换静态废片

手机 Play 不启动碎片物理，也不消费 NPC 碎裂请求，NPC 保持普通死亡动画。P-01 破坏成功时，原碰撞与导航状态照常更新；完整油桶在绘制废片的同一帧隐藏。废片直接放在原碰撞体底部，固定不动，无轨迹、贴图及碰撞。桌面继续使用原 12 块实时刚体和原 NPC 路径。

在已登记的 [WU-06 测试场景](../../assets/scenes/sandbox/fracture-wu06.scene.json) 打开 Play，可用正式武器击破三个配有 P-01 的油桶。是否启用手机路径由设备标识决定，触屏桌面不会因此切档。P-01 的 `mobileDebris` 是可选 GUID/path，引用单个 [mobile-debris.glb](../../assets/fracture/p01-barrel/mobile-debris.glb)。三块装饰废片合成一个材质批次，共 60 个三角形、5,996 字节。桌面 12 块占 29,741,912 字节，其中 28,266,408 字节是重复内嵌的同一张 JPEG；手机碎片路径不读取这批 GLB。

Play 开始预读、校验实际文件并上传；等待完成前不推进游戏，最多等 5 秒。无配置或预载失败时，只隐藏已破坏的油桶；加载、超时及实际绘制失败都有诊断。首版只支持直立等比物体，废片保持到 Reset、Stop，或达到 16 组活动上限后被后来的废片替代。Reset 恢复完整物体并清空实例，Stop 释放 Play 期 GPU 资源。该路径的验收与历史实时物理要求分开，桌面实测不能当成手机帧率证据。

重建单个手机资产：`node tools/fracture/build-barrel-mobile-debris.mjs`；改动资产后运行 `pnpm run scene:check`。

## 职责

| 模块 | 职责 | 边界 |
|---|---|---|
| tools/fracture/glb-io.mjs | GLB 容器读写、accessor 解码、蒙皮契约读取（含 IBM） | 只支持本仓资产链产出的非 sparse accessor；按位置焊接已删除（§11.5） |
| tools/fracture/split-core.mjs | 几何核心：骨骼分区组装、有向边拓扑、封口（混合绑定扇形/残边收口/切面独立副本与平面法线）、拓扑与体积统计 | 纯函数无 IO；拓扑按量化位置键统计，渲染顶点保留 UV/法线/蒙皮接缝；手写平面切割路径已被 CSG 取代并移除（§11.5 去重） |
| tools/fracture/build-fracture-assets.mjs | 正式资产构建：油桶 CSG 切块（UV/法线作为顶点属性随布尔运算插值、接缝经 merge 向量保留）、盾卫骨骼分区+蒙皮保持，逐块输出独立 GLB 与 .fracture.json 及合并保留式 sidecar | 不做物理/渲染/玩法（WU-03/05/06/07） |
| tools/fracture/verify-fracture-assets.mjs | 数值验收：闭合/非退化/有限值/法线/UV、装配守恒（体积或外表面精确分割）、代理/质量、蒙皮保持与非 bind 姿态采样 | 输出报告 JSON，失败 exit 1 |
| tools/verify/fracture-assets-probe.mjs | headed 真实 GPU 近景证据（既有编辑器渲染器，静态展示） | 不冒充刚体/击碎验收 |

依赖：manifold-3d@3.5.4（Apache-2.0，devDependency，仅离线工具使用，锁定于 pnpm-lock.yaml）。

## 正式资产与选择依据

- 物体：P-01 油桶（assets/environment/models/P-01/tex2/P-01_baked.glb，LOD1 30k 面，
  Git LFS，sidecar as_74w6e6hg）。选择依据：asset-manifest 标记 destructible: true，
  为计划点名的罐体类正式可破坏物体；LOD1 已通过 headed 视觉评审（sidecar 内证据链）。
- NPC：E-04 盾卫（assets/characters/models/E-04/rigged/E04_Bulwark_1600_rigged_animated.glb，
  HumanIK 22 骨蒙皮 + 6 动画含 death，Git LFS，sidecar as_68c5qqtl）。
- 产物：
  - assets/fracture/p01-barrel/：chunk-0001.glb … chunk-0012.glb（每块独立单网格
    GLB，外表面=源贴图材质、切面=内侧深锈色材质与独立平面法线）与
    p01-barrel.fracture.json（id as_p01frct）。
  - assets/fracture/e04-bulwark/：head.glb、torso.glb 等 10 个独立分块 GLB（保留
    JOINTS/WEIGHTS、完整骨架与 inverseBindMatrices）与 e04-bulwark.fracture.json
    （id as_e04frct，kind npc，mode skinned，boneMap 逐块主骨）。
- 稳定标识：chunkId 顺序固定（chunk-0001…/head、torso…）；chunk GLB 的 sidecar guid 由
  构建工具从内容种子确定性生成（as_+sha256 前 8 位），重跑不漂移。

## 可重建步骤

~~~powershell
pnpm install                                          # 安装 manifold-3d（已锁定）
node tools/fracture/build-fracture-assets.mjs         # 重建分块 GLB + .fracture.json + GLB sidecar
node tools/scene/gen-asset-meta.mjs                   # 生成/同步 .fracture.json sidecar（guid=资产 id）
node tools/fracture/verify-fracture-assets.mjs        # 数值验收（exit 0 = 通过）
node tools/verify/fracture-assets-probe.mjs --headed --out .workbuddy/tmp/fracture-assets
~~~

输入版本与参数（构建器内固化并在配方 JSON 输出）：油桶按数据包围盒三等分高度 + 过轴心
的 x/z 直径面切 12 块；密度按总体积 18kg 归一；盾卫按主导骨骼权重分 10 区（头/躯干/双上臂/
双前臂/双大腿/双小腿），总质量 80kg 归一；盒代理=AABB；摩擦/恢复系数与碰撞组见
.fracture.json。数值验收口径：每块有向闭合（每条无向边恰一对反向；对称 2/2 的封口副本
夹点除外且边界必须为 0）、非退化（>1e-12）、法线单位（±0.05）、UV 有限；油桶 12 块体积和 =
源实体体积（CSG 精确，0.221548 m³ 全等）且外表面逐三角形投影回源表面核对属性
（maxUvDelta≈4e-8、法线角≈0°）；盾卫外表面角点（位置+UV+法线）与源网格精确集合相等
（6515=6515）；蒙皮：输出自带骨架+inverseBindMatrices，非 bind 姿态（run@0.4s）共享顶点
与源逐点相等（maxDelta=0），封口边界副本继承外表面完整混合 JOINTS/WEIGHTS，
边界连续性（bind+run@0.4s gap）精确为 0（容差 0.1mm）。

## 失败行为

- 源网格非定向闭合流形、CSG 单元失败、关节未映射、耳切停摆：构建器显式抛错退出，
  不产出 accepted 资产。
- 数值验收任一项失败：verify-fracture-assets.mjs exit 1 并输出完整失败清单
  （.workbuddy/tmp/wu02-fix/fracture-verify-report.json）。
- sidecar 身份不匹配（guid ≠ 资产 id）：gen-asset-meta 显式报错（WU-01 语义）。

## 证据（2026-10-20，Windows/NVIDIA Lovelace 真实 GPU）

- 数值：.workbuddy/tmp/wu02-fix/fracture-verify-report.json（failures=[]，含逐块统计）。
  该报告由四修后版本（eda4b09）运行，覆盖当前正式资产；四修仅调整残边端点绑定与
  sidecar/腿块 GLB，其后五修/六修未改动资产或验收器。
- headed：.workbuddy/tmp/fracture-assets-fix/（01 原桶近景、02 油桶分块与切口、
  03 盾卫分块；results.json 记录 adapter 信息、5/5 检查通过与执行时
  commit d091bb056cda3a28f8cae69b75453a74dd76513c）。
  .workbuddy/tmp/fracture-assets/ 是初版失败图（构图不合格），仅作历史保留，
  不作为当前通过依据；其后六轮修复只改实现/注释，未改变已核实的静态展示路径，
  未重拍截图。
- 场景门禁：pnpm run scene:check 通过（332 元数据同步、43 场景 v25、
  scene-files 17/17 含 fracture 资产跨文件校验）。

## 边界与遗留

- 分块静态展示用既有 MeshRenderer/材质路径；刚体运动、动态实例扩展、真实伤害/死亡
  接线、作者面板分别属 WU-03/05/06/07/08。
- 盾卫封口为混合绑定的扇形/残边面（切面顶点独立副本+平面法线，边界副本继承
  对应外表面角点的完整 JOINTS/WEIGHTS）：有向闭合与边界连续性已验证；
  夹点区域经 per-strand 顶点副本处理，对称 2/2 定向副本为夹点伪差（边界恒为 0）。
- 油桶切块依赖 manifold-3d（Apache-2.0）；该依赖不进入运行时包。
