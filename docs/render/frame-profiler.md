# Play 抓帧：CPU 调用栈与 WebGPU 绘制

在仓库根目录跑一条命令。默认以正常零号潮闸场景及原画质运行 6 秒，不修改相机、资产、生命、编队或玩法。

    pnpm run verify:frame-profiler
    pnpm run verify:frame-profiler -- --seconds 12 --out .workbuddy/tmp/stormgate-profile
    pnpm run verify:frame-profiler -- --scene assets/scenes/act1/harbour-district.scene.json --seconds 8
    pnpm run verify:frame-profiler -- --manual --seconds 12

无端口参数时工具复用或临时启动本地 5100 编辑器，使用项目固定测试 Chrome profile，在 DISPLAY1 开一个隔离窗口，要求前台和真实 WebGPU。项目测试 profile 正在使用时，可指定已授权的有界面项目测试 Chrome 的 loopback CDP 端口，例如 --port 9473；不要指定个人浏览器。--url 可指定已经运行且证书有效的编辑器地址；选中的服务需来自当前检出。--scene 必须是已登记的场景路径。--seconds 为 1–30 秒；--out 省略时使用 .workbuddy/tmp 下带时间戳的目录。运行结束会在本工具的窗口调用 Stop、记录 Play 资源账本、关闭隔离上下文，退出本工具创建的 Chrome / Vite。复用的进程继续运行。

手动模式下，切到提示录制的测试窗口，按 F8 开始，等待“录制中”再执行要观测的操作；再按 F8 提前结束，或者等待录制时间上限。潮闸可按 Q 切换三段连招，能量满按 F 放过载；完整控制见[场景指南](../architecture/stormgate-horde.md)。手动触发只控制采集。正常段不替换作者运行态，技能标签来自实际渲染时最近一次结算；结算前的动作或预热要向前翻帧查看。

双击输出目录中的 index.html 即可打开报告。点时间轴、慢帧、技能按钮或用滑块；固定一帧后查看相邻帧的 CPU、GPU 及各 Pass 差异。点击 CPU 函数查看包含它的真实采样栈；选 GPU Pass，再点对象／批次查看索引数、实例数与目标键。报告嵌入数据，无联网依赖。

- **CPU**：CDP Profiler 请求 1 ms 采样，原始间隔不固定。两次用 Performance.Timestamp / NavigationStart 夹校页面 performance.now 的原点；每个 JS 帧按此回调实际进入／返回时刻连接样本。Self 是栈顶，Total 含子调用并在同个递归栈上去重；占比以本回调实际样点为分母。估算毫秒取该样点前一个采样区间与本回调的交集，与回调墙钟时间分别展示。未采到的函数无明细，Worker 或合成器并不在主线程样本里。源码定位是定义位置；优先用 Vite 已随脚本下发的内联 Source Map，还原不了时标“生成位置”。长任务和长动画帧是浏览器观测，不是逐函数精确计时。
- **GPU**：使用实际设备的 timestamp-query，由帧 ID 和编码顺序关联主帧命令编码器上的 render / compute Pass。有限读回槽异步回收，缺失的 Pass 标 —，不填 0；合计只加已读到的 Pass，不表示显示器呈现或帧排队时延。命令记录保存管线切换、直接/间接 draw、bundle 与 compute dispatch；indirect 和 bundle 在此边界看不到逐 draw 或 GPU 写入的计数。静态独立对象用作者 NodeId；实例化环境显示渲染原型批、动态实例显示真实 meshId；从绑定组识别的 VFX 纹理批保持纹理 GUID。无法分清的目标显示管线或未知，不按共享实例分摊 GPU 时钟。

点绘制目标可复制命令（PowerShell），例如：

    pnpm run verify:frame-profiler -- --seconds 10 --target 'object:nd_co_ground'

选择实际报告给出的键时，工具先保留完整正常段，再在独立测量段以 ABBA 交错有目标绘制和省掉目标 GPU 绘制。匹配稳定键，不依赖上一次录制的帧号或 GPU handle。静态地形原型和实例化角色以批为单位；运行时临时网格可能无法复现，结果会报告未命中。只比较相邻、前台、真实提交且分辨率和目标命令形状相同的 Pass，显示配对数、方向、跳过数、差值中位和 P10/P90。少样本、零附近波动和没配对都有提示。此差值包含移除绘制对深度、过绘和相邻帧的影响；资源上传、模拟仍执行，GPU 级联和时序也可能变化。它是当前场景条件下目标绘制的边际影响，不能当成逐调用绝对耗时或每实例平均成本。

输出包含 capture.json（回调标识和起止、GPU 事件和 Pass 时间、原始 CDP CPU Profile、时钟校准、诊断、清理回执）；A/B 另存 gpu-target.json（可复算的逐配对差值）。保留这三个文件可离线复核。采集仅注入临时测试标签，普通游戏运行没有这些补丁。录制时也没有逐对象网络调用：每段只有一次浏览器批量结果读取与一次 Profiler.stop，脚本位置使用已有 CDP 事件，GPU 读回不走网络。重复录制重新测量实际帧，复用已运行的服务和浏览器正常缓存，工具不会逐资产重复请求、解包或签名。

数值验收需在真实 headed GPU 上分别跑正常段、已知绘制目标的 ABBA，以及手动技能捕获。模型计算检查使用 node --test tools/verify/frame-profiler.test.mjs；这不代替浏览器与实际场景验收。
