import type { RuntimeSession, CombatEvent } from '@aether/zombie-game';
import { NPC_STATS } from '@aether/content';
import { arenaPointerFocus, drawArenaImpact, drawArenaReticle, drawImpactInk, visibleImpacts, damageBurstVisible } from './combat-ink';
import { gameText as g } from './game-language';
import { drawEnemyAttack, drawAttackCue,drawEnemyDanger } from './enemy-attack-ink';
import { drawHeldWeapon, drawWeaponEffect } from './weapon-ink';
import type { WeaponModelView } from './weapon-model';
import type {WeaponEffect} from '@aether/runtime';
export type CombatViewport = Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>;
export type WorldProjection = (p: readonly [number, number, number], viewport?: CombatViewport) => { x: number; y: number; behind: boolean };
export interface CombatActorPose { x: number; y: number; z: number; yaw: number }
export type CombatActorPresentation = (id: number, generation: number, out: CombatActorPose) => boolean;

/** Screen-space feedback projected from simulation facts; never creates gameplay objects. */
export class CombatOverlay {
  /** Host confirms GPU resources are ready for this exact weapon before suppressing fallback. */
  static gpuWeaponReady:(weaponId:string,effect?:Readonly<WeaponEffect>)=>boolean=()=>false;
  static gpuEnemyReady:(attackId:number)=>boolean=()=>false;
  static gpuImpactReady:(event:CombatEvent)=>boolean=()=>false;
  debugRanges = false;
  private readonly canvas = document.createElement('canvas');
  private readonly ctx: CanvasRenderingContext2D;
  private readonly effectOrigins=new Map<number,[number,number,number]>();
  private runId=-1;
  private readonly playerPose: CombatActorPose = { x: 0, y: 0, z: 0, yaw: 0 };
  private readonly npcPose: CombatActorPose = { x: 0, y: 0, z: 0, yaw: 0 };
  constructor(private readonly project: WorldProjection,private readonly model?:()=>WeaponModelView) {
    this.canvas.className = 'combat-feedback'; this.canvas.setAttribute('aria-hidden', 'true');
    this.ctx = this.canvas.getContext('2d')!;
    document.getElementById('center')!.append(this.canvas);
  }
  update(runtime: RuntimeSession | null, viewport?: CombatViewport, arenaOffset = 0, presented?: CombatActorPresentation): void {
    if (this.canvas.hidden !== !runtime) this.canvas.hidden = !runtime;
    if (!runtime) {this.effectOrigins.clear();this.runId=-1;return;}
    if(this.runId!==runtime.runId){this.effectOrigins.clear();this.runId=runtime.runId;}
    // 叠层和主画布共用视口，宿主可提供已测尺寸，避免在战斗帧强制同步整个页面布局。
    const rect = viewport ?? this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.round(rect.width * dpr), height = Math.round(rect.height * dpr);
    if (this.canvas.width !== width || this.canvas.height !== height) { this.canvas.width = width; this.canvas.height = height; }
    const c = this.ctx; c.setTransform(dpr,0,0,dpr,0,0); c.clearRect(0, 0, rect.width, rect.height);
    if (runtime.outcome !== 'running') return;
    const point = (p: readonly [number, number, number]) => { const q = this.project(p, rect); return { x: q.x - rect.left, y: q.y - rect.top, behind: q.behind }; };
    const arena = runtime.arena;
    const model=this.model?.();
    const table = runtime.table, actor = runtime.playerEntityId;
    const pose = presented?.(actor, table.generation[actor]!, this.playerPose) ? this.playerPose : undefined;
    if(!model?.visible)drawHeldWeapon(c,point,runtime,this.debugRanges,pose);
    const effects=runtime.weaponCombat.effects,live=new Set(effects.map(e=>e.id));
    for(const id of this.effectOrigins.keys())if(!live.has(id))this.effectOrigins.delete(id);
    for(const effect of effects){
      if(CombatOverlay.gpuWeaponReady(effect.weaponId,effect))continue;
      if(effect.tick===runtime.tick-1&&model?.visible&&model.weaponId===effect.weaponId&&model.muzzle&&!this.effectOrigins.has(effect.id)&&['shot','pellet','pierce','flame','projectile'].includes(effect.kind))this.effectOrigins.set(effect.id,[...model.muzzle.position]);
      const from=this.effectOrigins.get(effect.id);
      drawWeaponEffect(c,point,from?{...effect,from}:effect,(runtime.tick-effect.tick)*runtime.fixedStep);
    }
    for(const burn of runtime.weaponCombat.burning){const t=runtime.table;if(!t.isAlive(burn.id) || t.generation[burn.id]!==burn.generation)continue;const v=presented?.(burn.id,burn.generation,this.npcPose)?this.npcPose:null;const p=point([v?.x??t.posX[burn.id]!,runtime.weaponMount.position[1]+(v?v.y-t.posY[burn.id]!:0),v?.z??t.posZ[burn.id]!]);if(p.behind)continue;c.fillStyle='#ff7045';c.font='bold 14px system-ui';c.fillText('♨',p.x,p.y);}
    // Keep ranges and target facts; the windup cue follows the displayed source.
    const px=pose?.x??table.posX[actor]!, py=(pose?.y??table.posY[actor]!)+.05, pz=pose?.z??table.posZ[actor]!, yaw=pose?.yaw??table.yaw[actor]!;
    const player=arena ? point([px,py,pz]) : null, facing=player && !player.behind ? point([px+Math.cos(yaw),py,pz+Math.sin(yaw)]) : null;
    const look=player && facing ? Math.atan2(facing.y-player.y,facing.x-player.x) : 0;
    const focus = player && facing ? arenaPointerFocus(player.x,player.y,look) : undefined;
    let shown = 0;
    const cue = (slot: number) => {
      if (!table.isAlive(slot) || slot === runtime.playerEntityId || table.behavior[slot] !== 2) return;
      const attack = NPC_STATS.find(s => s.defId === table.defId[slot])?.attack;
      if (!attack) return;
      const v = presented?.(slot, table.generation[slot]!, this.npcPose) ? this.npcPose : null;
      const x = v?.x??table.posX[slot]!, z = v?.z??table.posZ[slot]!, yaw = v?.yaw??table.yaw[slot]!;
      const y=v?.y??table.posY[slot]!,center=point([x,y+.07,z]);if(center.behind)return;
      const target = runtime.enemyAttacks.target(slot,table.generation[slot]!);
      drawAttackCue(c,point,attack,x,z,yaw,table.windupRemain[slot]!,target,y,!!arena,focus);
      if (!this.debugRanges) return;
      const arc = (attack.arcDeg ?? 90) * Math.PI / 180;
      c.beginPath(); c.moveTo(center.x, center.y);
      for (let j = 0; j <= 16; j++) {
        const angle = yaw - arc / 2 + arc * j / 16;
        const p = point([x + Math.cos(angle) * attack.rangeM,y+.07,z+Math.sin(angle)*attack.rangeM]);c.lineTo(p.x,p.y);
      }
      c.closePath(); c.fillStyle = '#ef67452e'; c.strokeStyle = '#f49b56b0'; c.lineWidth = 1.5; c.fill(); c.stroke(); shown++;
    };
    const arenaSlots = arena && runtime.arenaAttackers();
    if (arenaSlots) { for (const slot of arenaSlots) cue(slot); }
    else for (let slot = 0; slot < table.capacity && shown < 24; slot++) cue(slot);
    const danger = runtime.danger;
    if (danger) {
      c.beginPath();
      for (let i = 0; i <= 40; i++) {
        const angle = i / 40 * Math.PI * 2; const p = point([danger.x + Math.cos(angle) * danger.radius, danger.y + 0.08, danger.z + Math.sin(angle) * danger.radius]);
        if (i === 0) c.moveTo(p.x, p.y); else c.lineTo(p.x, p.y);
      }
      c.fillStyle = '#e74c3d55'; c.strokeStyle = '#ffce5b'; c.lineWidth = 3; c.fill(); c.stroke();
      const p = point([danger.x, danger.y + 0.2, danger.z]); c.font = 'bold 16px sans-serif'; c.textAlign = 'center'; c.fillStyle = '#fff6e2'; c.fillText(g(`撤离！${Math.max(0, danger.remaining).toFixed(1)}s`), p.x, p.y);
    }
    for (const effect of runtime.enemyAttacks.effects) {if(!CombatOverlay.gpuEnemyReady(effect.id))drawEnemyAttack(c,point,effect,(runtime.tick-effect.startTick)*runtime.fixedStep,!!arena);drawEnemyDanger(c,point,effect,!!arena,focus);}
    for (const e of visibleImpacts(runtime.combatEvents,runtime.runId,runtime.tick,runtime.fixedStep,!!arena)) {
      const age = (runtime.tick - e.tick) * runtime.fixedStep;
      const p = point([e.x!, (e.y??0)+1.2, e.z!]); if (p.behind) continue;
      drawImpactInk(c,p.x,p.y,age,e.amount,e.type === 'kill',e.slot === runtime.playerEntityId,e.slot + e.generation + e.tick,damageBurstVisible(e,CombatOverlay.gpuImpactReady(e)));
    }
    if (arena && player) {
      const cast = arena.casts.at(-1);
      if (cast) {
        const p = point(cast.origin);
        if (!p.behind) drawArenaImpact(c, p.x, p.y, (runtime.tick - cast.tick) * runtime.fixedStep, cast, rect.width, rect.height, player.x, focus, arenaOffset);
      }
      if (facing) drawArenaReticle(c,player.x,player.y,look);
    }
  }
}
