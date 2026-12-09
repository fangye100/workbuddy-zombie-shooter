/** Read-only navigation contract. Scene_get and tools/list remain the live data/schema owners. */
export const EDITOR_INSTRUCTIONS = 'Read editor_workflow, then editor_instances and explicitly select the intended instance. Read scene_get before writing; use its state.revision as expectedRevision. Validate, save, reopen and compare authored fields. Inspect editor_runtime for weapons/audio and Play cleanup. GPU canvas capture excludes DOM UI; rendering acceptance requires headed hardware GPU evidence. Never blindly retry a timed-out write.';

export function editorWorkflow() {
  return {
    contractVersion: 4,
    knowledge: {
      entry:'docs/README.md', catalog:'docs/knowledge/catalog.json',
      architecture:'docs/architecture/layers.md', codeGraph:'docs/knowledge/codegraph.md',
      rule:'Source contracts govern behavior; design intent and historical acceptance are separately classified. Query CodeGraph before architecture/dependency changes.',
    },
    guide: 'docs/43-GameplayDevelopmentWorkflow.md',
    transport: 'tools/mcp-editor/README.md',
    instructions: EDITOR_INSTRUCTIONS,
    sources: {
      project: 'aether.project.json', sceneSchema: 'packages/scene/src/document.ts',
      weapons: 'packages/scene/src/weapons.ts', audio: 'packages/scene/src/audio.ts',
      assetMetadata: 'packages/scene/src/asset-meta.ts',
      decals: 'packages/scene/src/decals.ts',
      worldMap: 'packages/scene/src/world-map.ts',
    },
    stages: [
      { id:'discover', tools:['editor_workflow','editor_instances','scene_list','scene_get'], rule:'Workflow discovery needs no browser instance. Business calls target an exact live instance UUID.' },
      { id:'author', tools:['scene_create','scene_open','scene_edit_nodes','scene_set_environment','scene_history','world_map_units','world_map_candidates','world_map_generate'], rule:'Use stable NodeId and AssetRef path/GUID. Node/environment replacement takes the full current value. Preserve unrelated fields, human drafts and Play locks.' },
      { id:'persist', tools:['scene_validate','scene_save','scene_open','scene_get'], rule:'Validate, save, reopen the registered scene and compare the fields you changed. Creation registers a scene but does not switch to it.' },
      { id:'verify', tools:['editor_play','editor_runtime','editor_capture'], rule:'Start enters paused Play; step is deterministic simulation coverage. Audio requires a trusted Ready/Resume gesture. Stop restores author data. Canvas capture excludes DOM HUD and does not establish listening or phone acceptance.' },
    ],
    topics: [
      {id:'world-map',guide:'docs/architecture/world-map-editor.md',schema:'packages/scene/src/world-map.ts',component:'WorldMap',control:'world_map_generate',sampleScene:'assets/scenes/act1/harbour-district.scene.json',rule:'先预览落位，再用相同参数和 revision 加 apply:true。局部重排传 region。保存前检查场景与玩法可达性。'},
      {id:'procedural-decals',guide:'docs/render/procedural-decals.md',schema:'packages/scene/src/decals.ts',component:'Decal',parameters:'DecalMark.style',workbench:'渲染 → 程序贴花工作区',control:'editor_decal',backendControl:'editor_decal_backend',gpuObservation:'editor_decal_gpu',performanceGuide:'docs/render/decal-performance.md',benchmark:'decal-benchmark.html',observation:'editor_runtime.runtime.decals',sampleScene:'assets/scenes/sandbox/procedural-decal-whitebox.scene.json'},
      {id:'dynamic-navigation',guide:'docs/architecture/dynamic-navigation.md',schema:'packages/scene/src/document.ts',component:'NavigationGate',control:'editor_gate',observation:'editor_runtime.runtime.gates / navigation.surface',sampleScene:'assets/scenes/sandbox/dynamic-navigation-whitebox.scene.json'},
      { id:'visuals-and-lod', guide:'docs/36-StreetQualityAndArchitecturalLOD.md', reusable:'docs/art/visual-quality-playbook.md' },
      { id:'npc-and-input', guide:'docs/37-CombatInputAndPopulationQuality.md' },
      { id:'weapons-and-ik-ports', guide:'docs/39-Unified-weapons-and-animation-hooks.md' },
      { id:'audio', guide:'docs/42-GameplayAudioIntegration.md', resourceBrief:'docs/40-GameplayAudioAssetBrief.md' },
      { id:'crowd-navigation', guide:'docs/architecture/crowd-navigation.md', schema:'packages/scene/src/document.ts', component:'NavZone.crowd', observation:'editor_runtime.runtime.navigation' },
      { id:'surface-navigation', guide:'docs/architecture/surface-navigation.md', schema:'packages/scene/src/document.ts', component:'NavZone.surface / NavSurface', observation:'editor_runtime.runtime.navigation.surface', sampleScene:'assets/scenes/sandbox/navigation-3d-whitebox.scene.json' },
    ],
    recovery: {
      REVISION_CONFLICT:'Read scene_get again and rebase only the intended changes.',
      UI_DRAFT:'Coordinate with the human to apply or discard the active form draft.',
      PLAY_LOCKED:'Stop Play before authoring.',
      NOT_READY:'Wait for scene projection/assets to settle and inspect state.',
      CONFLICT:'Disk save conflict: preserve local changes and compare disk contents before retrying.',
      COMMAND_FAILED:'Inspect returned state/revision; projection failure can leave an applied author edit.',
      TIMEOUT:'The write may have executed. Inspect state and disk before any retry.',
      EDITOR_DISCONNECTED:'Rediscover instances; never substitute another tab automatically.',
    },
    checks: { transport:'node --test tools/mcp-editor/*.test.mjs', types:'pnpm run typecheck', build:'pnpm run editor:build', assets:'pnpm run scene:check', architecture:'pnpm run architecture:check', knowledge:'pnpm run knowledge:check' },
    limits: [
      'Opt-in broker and selected tab; client registration is a separate setup action.',
      'Generic component editing exists; semantic asset/component discovery and dedicated weapon/audio authoring commands are not implemented.',
      'No rig/IK authoring, animation resource generation, runtime equipment command or browser autoplay bypass in this server.',
      'Read-only weapons/audio/navigation diagnostics expose copied current facts, not a second simulation or durable scene state. Navigation observations do not advance flow work or avoidance.',
      'Existing live material roundtrip evidence is scoped; reconnect and all asynchronous human-edit races are not certified.',
    ],
  };
}
