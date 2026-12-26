import { VfxPool, type VfxPoint,type WeaponVfxEvent,type VfxInstance } from '@aether/runtime';
import type { VfxAsset, WeaponDefinition,VfxEffectDefinition } from '@aether/scene';
import {lookupCharacterStats} from '@aether/content';
import type { RuntimeSession, CombatEvent } from '../session';
import type { ArenaCast, ArenaMove } from '../arena-combat';

export {weaponMarkerWorld} from '../weapon-marker';
import {weaponMarkerWorld} from '../weapon-marker';

const arenaColors: Record<ArenaMove, string> = { first: '#81e9df', second: '#b4b4ff', finisher: '#f2a45d', ultimate: '#fff1d7' };
export const arenaMoveName: Record<ArenaMove, string> = { first: '潮刃', second: '回潮', finisher: '碎闸', ultimate: '雷暴过载' };

/** Store moves in world space. Light illuminates the static and dynamic scene; sprites are its visible shape. */
export function arenaFlash(cast: ArenaCast | undefined, tick: number, fixedStep: number) {
  if (!cast) return null;
  const life = cast.move === 'ultimate' ? .49 : .37, age = Math.max(0, tick - cast.tick - 1) * fixedStep;
  if (age < 0 || age >= life) return null;
  const [x, y, z] = cast.origin, reach = cast.move === 'first' || cast.move === 'second' ? cast.radius * .28 : 0;
  return { color: arenaColors[cast.move], intensity: (cast.move === 'ultimate' ? 9.8 : 6.1) * (1 - age / life) ** 2, source: 'cast' as const,
    range: 3 + cast.radius * .94, position: [x + Math.cos(cast.yaw) * reach, y + 3.1, z + Math.sin(cast.yaw) * reach] as [number, number, number] };
}

type ArenaLight = NonNullable<ReturnType<typeof arenaFlash>> | {
  source: 'afterfire'; color: string; intensity: number; range: number; position: [number, number, number];
};

export class ArenaVfxPlanner {
  readonly bindings = new Map<string, VfxEffectDefinition>();
  private seen = 0;
  private run = -1;
  private lastLight: ArenaLight | null = null;
  constructor(private readonly pool: VfxPool) {}

  light(runtime: RuntimeSession): ArenaLight | null {
    const casts = runtime.arena?.casts;
    if (!casts) return this.lastLight = null;
    const flash = arenaFlash(casts.at(-1), runtime.tick, runtime.fixedStep);
    if (flash) return this.lastLight = flash;
    const effect = this.bindings.get('arena.afterfire');
    if (effect) for (let i = casts.length - 1; i >= 0; i--) {
      const cast = casts[i]!;
      const age = Math.max(0, runtime.tick - cast.tick - 1) * runtime.fixedStep;
      if (age >= effect.duration) break;
      if (!cast.ground || (cast.move !== 'ultimate' && cast.move !== 'finisher')) continue;
      const [x,y,z] = cast.ground.point, fade = 1 - age / effect.duration;
      const intensity = (cast.move === 'ultimate' ? 4.8 : 4.2) * fade * (.94 + .06 * Math.sin(age * 33));
      return this.lastLight = { source: 'afterfire', color: effect.color, intensity,
        range: cast.move === 'ultimate' ? 9.8 : 6.5, position: [x,y+1.23,z] };
    }
    return this.lastLight = null;
  }
  update(runtime: RuntimeSession): void {
    if (!runtime.arena) return;
    if (this.run !== runtime.runId) { this.run = runtime.runId; this.seen = 0; }
    for (const c of runtime.arena.casts) {
      if (c.sequence <= this.seen || !this.bindings.has('arena.' + c.move)) continue;
      this.seen = c.sequence;
      const age = Math.max(0, runtime.tick - c.tick - 1) * runtime.fixedStep;
      const [x, y, z] = c.origin, forward: VfxPoint = [Math.cos(c.yaw), 0, Math.sin(c.yaw)];
      const saturation = arenaColors[c.move], wide = c.move === 'finisher' || c.move === 'ultimate';
      const send = (layer: string, id: string, position: VfxPoint, scale: number, t: number, velocity?: VfxPoint, direction = forward) => {
        const e = this.bindings.get('arena.' + layer);
        if (!e || age >= e.duration) return;
        const color = layer === 'mist' || layer === 'shock' ? e.color : c.move === 'ultimate' && (layer === 'ring' || layer === 'spark') ? '#f6a850' : saturation;
        this.pool.upsert({ key: [this.run, 'arena', c.sequence, id].join(':'), effect: { ...e, size: [scale * e.size[0], scale * e.size[1]], color },
          position, normal: [0, 1, 0], direction, ...(velocity ? { velocity } : {}), seed: c.sequence * 37 + t, priority: 3 }, age);
      };
      const reach = !wide ? c.radius * .28 : 0;
      const coreScale = c.move === 'ultimate' ? .66 : wide ? 1.35 : 1.5;
      send(c.move, 'core', [x + forward[0] * reach, y + .34, z + forward[2] * reach], c.radius * coreScale, 0);
      if (wide) send(c.move === 'ultimate' && this.bindings.has('arena.shock') ? 'shock' : 'ring', 'wave', [x, y + .18, z], c.radius * 1.82, 1);
      if (c.move === 'ultimate') {
        send('pillar', 'pillar', [x + forward[0]*.92, y + 4.2, z + forward[2]*.92], 2.05, 2);
        send('mist', 'mist', [x-forward[0]*c.radius*.81, y + .75, z-forward[2]*c.radius*.81], c.radius * .24, 3, [-forward[0]*3,1,-forward[2]*3]);
      }
      const count = c.move === 'ultimate' ? 14 : wide ? 11 : 6;
      for (let i = 0; i < count; i++) {
        const angle = c.yaw + (wide ? i / count * 2 * Math.PI : (i / (count - 1) - .5) * 1.7);
        const dx = Math.cos(angle), dz = Math.sin(angle), step = (c.move === 'ultimate' ? .43 : .21) + (i % 3) * .13;
        send('spark', 'spark-' + i, [x + dx * c.radius * step, y + .72 + (i % 4) * .26, z + dz * c.radius * step], wide ? 1.03 : .76,
          4 + i, [dx * c.radius * .95, 1.3 + (i % 4) * .5, dz * c.radius * .95]);
      }
      this.groundResidue(c, age);
    }
  }

  private groundResidue(cast: ArenaCast, age: number): void {
    if (!cast.ground) return;
    const [x,y,z] = cast.ground.point, wide = cast.move === 'finisher' || cast.move === 'ultimate';
    const afterfire = wide ? this.bindings.get('arena.afterfire') : undefined;
    const ember = this.bindings.get('arena.ground-embers');
    const add = (kind: string, index: number, effect: VfxEffectDefinition, position: VfxPoint, velocity?: VfxPoint) => {
      if (age >= effect.duration) return;
      this.pool.upsert({ key: `${this.run}:arena:${cast.sequence}:residue:${kind}:${index}`, effect, position,
        ...(velocity ? { velocity } : {}), seed: cast.sequence * 53 + index, priority: 3 }, age);
    };
    if (afterfire) {
      const flames = cast.move === 'ultimate' ? 4 : 2;
      for (let i = 0; i < flames; i++) {
        const angle = cast.yaw + 2*Math.PI*i/flames, spread = .85 + cast.radius*(i % 2 ? .14 : .09);
        add('flame', i, afterfire, [x+Math.cos(angle)*spread,y+.51,z+Math.sin(angle)*spread], [0,.22,0]);
      }
    }
    if (ember) for (let i = 0; i < (wide ? 4 : 2); i++) {
      const angle = cast.yaw + (wide ? Math.PI * i * .5 : i ? .51 : -.51), dx = Math.cos(angle), dz = Math.sin(angle);
      // Overload embers rise from the inner edge of the flame band, leaving the impact centre clear.
      const spread = cast.move === 'ultimate' ? .65 + cast.radius * .09 : .48;
      add('ember', i, ember, [x+dx*spread,y+.18,z+dz*spread],[dx*(wide?2.9:1.85),1.05+i*.16,dz*(wide?2.9:1.85)]);
    }
  }

  snapshot() {
    const residue = this.pool.active.filter(p=>p.key.includes(':arena:') && p.key.includes(':residue:'))
      .map(p=>({ key:p.key, position:p.position, age:p.age, duration:p.effect.duration }));
    return { ready:[...this.bindings.keys()], instances:this.pool.active.filter(p=>p.key.includes(':arena:')).length,
      residue, light:this.lastLight };
  }

  clear(): void { this.bindings.clear(); this.seen = 0; this.run = -1; this.lastLight = null; }
}
export class WeaponVfxPlanner {
  readonly pool=new VfxPool(256);
  private run=-1;
  private tick=0;
  private combatCursor=0;
  private impactAliases=new Map<number,{sequence:number;event:WeaponVfxEvent}>();
  private combatKeys=new WeakMap<CombatEvent,string>();
  private damageHandles=new Map<string,{tick:number;key:string}>();
  damageEffect:VfxEffectDefinition|null=null;
  readonly damageStats={spawned:0,coalesced:0,fallback:0};
  frameEvents:readonly WeaponVfxEvent[]=[];
  readonly recentEvents:WeaponVfxEvent[]=[];
  /** Only fully resolved weapon resources enter this map; missing keys keep Canvas fallback. */
  readonly ready=new Map<string,VfxAsset>();
  readonly fallbackWeapons=new Set<string>();private fallbackUntil=new Map<string,number>();
  update(runtime:RuntimeSession,canDraw:(p:VfxInstance)=>boolean=()=>true):void {
    if(this.run!==runtime.runId){this.pool.clear();this.recentEvents.length=0;this.fallbackWeapons.clear();this.fallbackUntil.clear();this.combatCursor=0;this.combatKeys=new WeakMap();this.damageHandles.clear();this.impactAliases.clear();this.run=runtime.runId;this.tick=runtime.tick;}
    this.pool.advance(Math.max(0,runtime.tick-this.tick)*runtime.fixedStep);this.tick=runtime.tick;
    for(const [id,until] of this.fallbackUntil)if(runtime.tick>=until){this.fallbackUntil.delete(id);this.fallbackWeapons.delete(id);}
    this.frameEvents=runtime.weaponCombat.drainVfxEvents();
    const traceContacts=new Map<string,WeaponVfxEvent>();
    const contactKey=(e:WeaponVfxEvent)=>`${e.tick}:${e.weaponId}:${e.actor?.id}:${e.actor?.generation}`;
    for(const event of this.frameEvents){
      this.recentEvents.push(event);if(this.recentEvents.length>32)this.recentEvents.shift();
      const weapon=runtime.weapons.definitions.find(w=>w.id===event.weaponId),asset=this.ready.get(event.weaponId);if(!weapon || !asset)continue;
      const play=(kind:'muzzle'|'trail'|'impact')=>{
        const effect=asset.effects[weapon.presentation.vfx[kind]];if(!effect || effect.kind!==kind)return;
        const age=Math.max(0,runtime.tick-event.tick)*runtime.fixedStep;if(age>=effect.duration)return;
        const p=kind==='muzzle'?weaponMarkerWorld(runtime,'muzzle'):event.from as unknown as VfxPoint;
        const position=kind==='impact'?event.to as unknown as VfxPoint:p;
        const key=`${runtime.runId}:${event.sequence}:${kind}`;
        const request={key,effect,position,...(kind==='trail'?{end:event.to as unknown as VfxPoint}:{}),...(kind==='impact' && event.normal?{normal:event.normal as unknown as VfxPoint}:{}),seed:event.sequence,priority:kind==='muzzle'?3:kind==='impact'?2:1};
        if(!canDraw({...request,age}) || !this.pool.spawn(request)){this.fallbackWeapons.add(weapon.id);this.fallbackUntil.set(weapon.id,runtime.tick+Math.ceil(effect.duration/runtime.fixedStep));return;}
        {
          const instance=this.pool.active.find(p=>p.key===key);if(instance)instance.age=age;
        }
      };
      if(event.kind==='fire'){if(weapon.behavior!=='melee')play('muzzle');}
      else if(event.kind==='trace'){play('trail');if(event.contact!=='miss')play('impact');if(event.actor)traceContacts.set(contactKey(event),event);}
      else if(event.kind==='impact'){
        const trace=traceContacts.get(contactKey(event));
        this.impactAliases.set(event.sequence,{sequence:trace?.sequence??event.sequence,event});if(this.impactAliases.size>4096)this.impactAliases.delete(this.impactAliases.keys().next().value!);if(!trace)play('impact');
      }
    }
    // Flash is attached to the same currently drawn marker while its TTL is alive.
    for(const p of this.pool.active)if(p.effect.kind==='muzzle')p.position=weaponMarkerWorld(runtime,'muzzle');
    // All damage sources use the existing authoritative buffer. Per-weapon contacts above
    // retain their authored impact; burn ticks use the existing surface/smoke, not bursts.
    if(runtime.combatEvents.length<this.combatCursor)this.combatCursor=0;
    for(const [id,h] of this.damageHandles)if(!this.pool.active.some(p=>p.key===h.key))this.damageHandles.delete(id);
    for(;this.combatCursor<runtime.combatEvents.length;this.combatCursor++){
      const event=runtime.combatEvents[this.combatCursor]!;
      if(event.runId!==this.run || event.slot===runtime.playerEntityId || event.arenaCast || event.damageKind==='burn' || this.impactReady(event,canDraw))continue;
      const effect=this.damageEffect,age=Math.max(0,runtime.tick-event.tick)*runtime.fixedStep;
      if(!effect || age>=effect.duration || event.x===undefined || event.z===undefined)continue;
      const identity=`${event.runId}:${event.slot}:${event.generation}`,previous=this.damageHandles.get(identity);
      if(previous && event.tick-previous.tick<3 && this.pool.active.some(p=>p.key===previous.key && canDraw(p))){this.combatKeys.set(event,previous.key);this.damageStats.coalesced++;continue;}
      const key=`${identity}:damage:${this.combatCursor}`,position:VfxPoint=[event.x,(event.y??0)+(lookupCharacterStats(event.characterId)?.capsuleHeight??1.8)*.55,event.z];
      const request={key,effect,position,seed:event.slot^event.tick,priority:4};
      if(canDraw({...request,age}) && this.pool.spawn(request)){this.pool.active.find(p=>p.key===key)!.age=age;this.combatKeys.set(event,key);this.damageHandles.set(identity,{tick:event.tick,key});this.damageStats.spawned++;}else this.damageStats.fallback++;
    }
  }
  usable(w:WeaponDefinition):boolean{return this.ready.has(w.id);}
  /** Suppress only a burst with a matching live GPU hit; damage labels remain HUD feedback. */
  impactReady(event:CombatEvent,canDraw:(p:VfxInstance)=>boolean):boolean {
    if(event.damageKind==='burn')return false;
    const key=this.combatKeys.get(event);if(event.runId===this.run && key && this.pool.active.some(p=>p.key===key && canDraw(p)))return true;
    if(event.weaponEvent!==undefined){const a=this.impactAliases.get(event.weaponEvent);return event.runId===this.run && !!a && a.event.tick===event.tick && a.event.weaponId===event.weaponId && a.event.actor?.id===event.slot && a.event.actor?.generation===event.generation && this.pool.active.some(p=>p.key===`${this.run}:${a.sequence}:impact` && canDraw(p));}
    return event.runId===this.run && this.recentEvents.some(e=>(e.kind==='trace' || e.kind==='impact') && e.contact==='entity' && e.tick===event.tick && e.actor?.id===event.slot && e.actor.generation===event.generation && this.pool.active.some(p=>p.key===`${this.run}:${e.sequence}:impact` && canDraw(p)));
  }
  clear():void{this.pool.clear();this.ready.clear();this.recentEvents.length=0;this.frameEvents=[];this.fallbackWeapons.clear();this.fallbackUntil.clear();this.combatCursor=0;this.combatKeys=new WeakMap();this.damageHandles.clear();this.impactAliases.clear();this.damageEffect=null;this.damageStats.spawned=this.damageStats.coalesced=this.damageStats.fallback=0;this.run=-1;}
}
