const instance = { type: 'string', description: 'Exact instanceId from editor_instances. Never select an arbitrary tab.' };
const revision = { type: 'string', description: 'Current scene revision from scene_get; stale writes are rejected.' };
const object = { type: 'object' };
const coordinate = { type:'integer', minimum:0, maximum:63 };
const dimension = { type:'integer', minimum:1, maximum:64 };
const seed = { type:'integer', minimum:0, maximum:4294967295 };
const region = { type:'object', properties:{x:coordinate,z:coordinate,width:dimension,height:dimension},
  required:['x','z','width','height'], additionalProperties:false };
const grid = { type:'object', description:'完整 WorldMapGrid，最多 1024 格。units 可从 world_map_units 选取。锁定落位、边界出口和生成约束参与求解。',
  properties:{width:dimension,height:dimension,seed,units:{type:'array',minItems:1,items:object},
    placements:{type:'array',items:object},ports:{type:'array',items:object},constraints:object},
  required:['width','height','seed','units','placements','ports'] };
const district = { nodeId:{type:['string','null'],description:'城区节点 ID。新建传 null 并提供 grid。'}, grid, region };
const tool = (name, description, properties = {}, required = []) => ({ name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false } });
const scoped = (name, description, properties = {}, required = []) => tool(name, description,
  { instanceId: instance, ...properties }, ['instanceId', ...required]);
const edit = (name, description, properties = {}, required = []) => scoped(name, description,
  { expectedRevision: revision, ...properties }, ['expectedRevision', ...required]);

export const EDITOR_TOOLS = [
  tool('editor_workflow', 'Read the development workflow, source contracts, author/save/verify sequence, failure recovery and capability limits. No live instance required.'),
  tool('editor_instances', 'List connected Game Editor instances and their scene/ready/dirty/play state. Explicitly target one instance in subsequent calls.'),
  scoped('scene_list', 'List registered project scenes. Uses the project scenes manifest.'),
  scoped('scene_get', 'Read the current author scene, stable NodeIds, environment and revision. Runtime state never overwrites this document.'),
  scoped('world_map_units', '读取项目模型 sidecar 中的地图单元、接口、碰撞及默认手工放置建议。'),
  edit('world_map_candidates', '查看约束传播后可放在 (x,z) 锚点的单元与旋转。候选仍需全局求解验证。',
    {...district,x:coordinate,z:coordinate}, ['nodeId','x','z']),
  edit('world_map_generate', 'WFC 生成城区，默认仅返回布局预览。apply=true 写入共享可撤销历史，保存另调 scene_save。现有城区默认沿用原配方，传 grid 可整区替换。region 仅重排框内未锁单元。新建需 name 和 grid，worldId 和 cellSize 仅供新建。',
    {...district,seed,apply:{type:'boolean',default:false},maxBacktracks:{type:'integer',minimum:0},
      name:{type:'string',minLength:1},worldId:{type:'string',minLength:1},cellSize:{type:'number',exclusiveMinimum:0},
      position:{type:'array',items:{type:'number'},minItems:3,maxItems:3,description:'首格中心相对父节点的 [x,y,z] 坐标'}}, ['nodeId']),
  edit('scene_open', 'Open a registered scene in this editor instance without page navigation. Reject unsaved changes unless discardUnsaved=true.',
    { path: {type:'string'}, discardUnsaved:{type:'boolean'} }, ['path']),
  edit('scene_create', 'Create and register a new scene through the existing transactional project service. Does not switch the current scene.',
    {path:{type:'string'},name:{type:'string'},copyCurrent:{type:'boolean'}}, ['path','name']),
  edit('scene_edit_nodes', 'Apply an atomic batch by stable NodeId through the editor command/history layer. add/replace take a complete SceneNode; remove optionally includes descendants. Component validation and reference/capacity rules apply.',
    { label:{type:'string'}, operations:{type:'array',minItems:1,maxItems:128,items:{type:'object',properties:{op:{enum:['add','replace','remove']},nodeId:{type:'string'},node:object,cascade:{type:'boolean'}},required:['op','nodeId'],additionalProperties:false}} }, ['operations']),
  edit('scene_set_environment', 'Replace the complete environment through the same validated undoable command as the UI. Read scene_get first to preserve fields.', {environment:object}, ['environment']),
  scoped('scene_validate', 'Return scene schema, reference and capacity diagnostics without changing the scene.'),
  edit('scene_history', 'Undo or redo the shared editor history and update the viewport.', {action:{enum:['undo','redo']}}, ['action']),
  edit('scene_save', 'Persist the author scene with the existing disk-conflict checks. Never bypass UI drafts, Play locks or author field authority.'),
  edit('editor_play', 'Start paused, resume, pause, single-step or stop using PlayController. stop restores the author scene and releases Play resources.',
    {action:{enum:['start','resume','pause','step','stop']},steps:{type:'integer',minimum:1,maximum:600}}, ['action']),
  scoped('editor_runtime', 'Inspect actual runtime tick, player, NPC count, Play resource ledger, weapon/audio diagnostics, and copied navigation flow-budget/avoidance/contact/stuck facts. Read-only; does not advance simulation.'),
  edit('editor_gate','Set a runtime navigation gate target by stable NodeId and current runId from editor_runtime.player. Does not alter author data or advance simulation. Motion, collision, occupancy waiting and route updates happen on fixed steps.',
    {nodeId:{type:'string'},open:{type:'boolean'},runId:{type:'integer',minimum:1}},['nodeId','open','runId']),
  scoped('editor_capture', 'Capture the next actual GPU viewport frame as PNG. This is the 3D canvas, not the DOM HUD. Requires a live rendered editor; timeout is explicit.'),
  scoped('editor_decal_gpu','异步读回被采样帧的GPU视锥保守剔除后实例计数；不推进模拟。返回sequence/inputInstances/drawnInstances/visibleInstances/countSource；A只知道submitted，visibleInstances为null，B为GPU视锥候选计数（非像素遮挡可见），资源切换期间为null。'),
  edit('editor_decal_backend','选择通用贴花绘制方案：direct=CPU对象池+直接实例化；indirect=相同对象池与CPU坐标上传+GPU稳定剔除压缩+drawIndirect。临时渲染设置，不改场景/游戏时间；支持Play中切换。下一帧观察editor_runtime.runtime.decals.gpu。',{backend:{enum:['direct','indirect']}},['backend']),
  edit('editor_decal','Emit or clear only transient procedural surface marks in the current Play run. Authored Decal components use scene_edit_nodes. decal contains receiver NodeId, complete DecalMark, ttlSec and fadeSec; local coordinates follow the static receiver. Simulation steps drive expiry; Stop releases buffers.',
    {action:{enum:['emit','clear']},runId:{type:'integer',minimum:1},decal:object},['action','runId']),
];
