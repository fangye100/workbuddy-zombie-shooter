import { VfxPool, type VfxPoint,type WeaponVfxEvent,type VfxInstance } from '@aether/runtime';
import type { VfxAsset, WeaponDefinition,VfxEffectDefinition } from '@aether/scene';
import {lookupCharacterStats} from '@aether/content';
import type { RuntimeSession, CombatEvent } from '../session';
import type { ArenaCast, ArenaMove } from '../arena-combat';
import { arenaScore, arenaStageTick } from '../arena-score';

export {weaponMarkerWorld} from '../weapon-marker';
import {weaponMarkerWorld,type WeaponMarkerRoot} from '../weapon-marker';

const arenaColors: Record<ArenaMove, string> = { first: '#81e9df', second: '#b4b4ff', finisher: '#f2a45d', ultimate: '#fff1d7' };
export const arenaMoveName: Record<ArenaMove, string> = { first: '潮刃', second: '回潮', finisher: '碎闸', ultimate: '雷暴过载' };
const arenaMoves = Object.keys(arenaScore) as ArenaMove[];

/** Store moves in world space. Light illuminates the static and dynamic scene; sprites are its visible shape. */
export function arenaFlash(cast: ArenaCast | undefined, tick: number, fixedStep: number, offset = 0) {
  if (!cast) return null;
  const score = arenaScore[cast.move], life = score.flashLife, age = (tick - arenaStageTick(cast, 0, fixedStep)) * fixedStep + offset;
  const [x, y, z] = cast.origin, reach = cast.move === 'first' || cast.move === 'second' ? cast.radius * .28 : 0;
  if (age < 0) return null;
  if (age >= life) {
    const waveAge = (tick - arenaStageTick(cast, score.pressure, fixedStep)) * fixedStep + offset;
    if (cast.move !== 'ultimate' || waveAge < 0 || waveAge >= .30) return null;
    return {
      color: '#8dceff', intensity: 2.5*(1-waveAge/.30)**2, source: 'cast' as const, sequence: cast.sequence,
      range: cast.radius*1.31, position: [x,y+2.65,z] as [number,number,number],
    };
  }
  return { color: arenaColors[cast.move], intensity: score.flashGain * (1 - age / life) ** 2, source: 'cast' as const, sequence: cast.sequence,
    range: 3 + cast.radius * .94, position: [x + Math.cos(cast.yaw) * reach, y + 3.1, z + Math.sin(cast.yaw) * reach] as [number, number, number] };
}

type ArenaLight = NonNullable<ReturnType<typeof arenaFlash>> | {
  source: 'afterfire'; sequence: number; color: string; intensity: number; range: number; position: [number, number, number];
};

/** At the delayed burst, use the actual hit side to orient the debris fans. */
function impactHeading(runtime: RuntimeSession, cast: ArenaCast): number {
  let x=0,z=0;
  const events=runtime.combatEvents;
  for(let i=events.length-1;i>=Math.max(0,events.length-96);i--){
    const hit=events[i]!;
    if(hit.tick<cast.tick)break;
    if(hit.tick!==cast.tick || hit.arenaCast!==cast.move || hit.x===undefined || hit.z===undefined)continue;
    const dx=hit.x-cast.origin[0],dz=hit.z-cast.origin[2];
    const weight=Math.min(1,hit.amount/52)/Math.max(1,Math.hypot(dx,dz));
    x+=dx*weight;z+=dz*weight;
  }
  return x*x+z*z>.25 ? Math.atan2(z,x) : cast.yaw;
}

export class ArenaVfxPlanner {
  readonly bindings = new Map<string, VfxEffectDefinition>();
  private lastTick = -1;
  private bindingCount = 0;
  private readonly readyTick = new Map<ArenaMove, number>();
  private run = -1;
  private keyPrefix = '';
  private lastLight: ArenaLight | null = null;
  constructor(private readonly pool: VfxPool) {}

  get instancePrefix(): string { return this.keyPrefix; }

  light(runtime: RuntimeSession, offset = 0): ArenaLight | null {
    const casts = runtime.arena?.casts;
    if (!casts) return this.lastLight = null;
    const tick = runtime.tick, step = runtime.fixedStep;
    let winner: ArenaLight | null = arenaFlash(casts.at(-1), tick, step, offset);
    if (winner && winner.intensity >= 3) return this.lastLight = winner;
    const effect = this.bindings.get('arena.afterfire');
    if (effect) for (let i = casts.length - 1; i >= 0; i--) {
      const cast = casts[i]!;
      if ((tick - cast.tick - 1) * step > effect.duration + arenaScore.ultimate.residue + step) break;
      if (!cast.ground || (cast.move !== 'ultimate' && cast.move !== 'finisher')) continue;
      const age = (tick - arenaStageTick(cast, arenaScore[cast.move].residue, step)) * step + offset;
      if (age < 0) continue;
      if (age >= effect.duration) continue;
      const [x,y,z] = cast.ground.point;
      const ultimate = cast.move === 'ultimate', peak = ultimate ? .17 : .11;
      const attack = Math.min(1, age / peak);
      const fall = 1 - Math.max(0, age - peak) / (effect.duration - peak);
      const intensity = (ultimate ? 4.35 : 2.35) * attack * attack * fall * fall * (.95 + .05 * Math.sin(age * 33));
      if (intensity > (winner?.intensity ?? 0)) winner = { source: 'afterfire', sequence: cast.sequence, color: effect.color, intensity,
        range: ultimate ? 12 : 7.2, position: [x,y+1.23,z] };
    }
    return this.lastLight = winner;
  }
  update(runtime: RuntimeSession): void {
    if (!runtime.arena) return;
    if (this.run !== runtime.runId) {
      this.run = runtime.runId; this.keyPrefix = `${this.run}:arena:`; this.lastTick = -1; this.readyTick.clear();
    }
    const tick = runtime.tick, step = runtime.fixedStep;
    if (tick === this.lastTick && this.bindingCount === this.bindings.size) return;
    for (const c of runtime.arena.casts) {
      if (!this.bindings.has('arena.' + c.move)) continue;
      const score = arenaScore[c.move];
      const previous = this.readyTick.get(c.move) ?? -1;
      const ageSince = (delay: number) => {
        const due = arenaStageTick(c, delay, step);
        return due > previous && due <= tick ? (tick - due) * step : -1;
      };
      const ultimate = c.move === 'ultimate', wide = c.move === 'finisher' || ultimate;
      const strike = ageSince(0), pressure = ageSince(score.pressure), residue = ageSince(score.residue);
      const fallout = wide ? ageSince(score.pressure + .11) : -1;
      if (strike < 0 && pressure < 0 && fallout < 0 && residue < 0) continue;
      const [x, y, z] = c.origin, forward: VfxPoint = [Math.cos(c.yaw), 0, Math.sin(c.yaw)];
      const saturation = arenaColors[c.move];
      const send = (age: number, layer: string, id: string, position: VfxPoint, scale: number, t: number, opts?: {
        velocity?: VfxPoint; direction?: VfxPoint; color?: string; sizeCurve?: VfxEffectDefinition['sizeCurve'];
      }) => {
        const e = this.bindings.get('arena.' + layer);
        if (!e || age >= e.duration) return;
        this.pool.upsert({ key: `${this.keyPrefix}${c.sequence}:${id}`, effect: {
          ...e, size: [scale * e.size[0], scale * e.size[1]], color: opts?.color ?? e.color,
          ...(opts?.sizeCurve ? { sizeCurve: opts.sizeCurve } : {}),
        }, position, normal: c.ground?.normal ?? [0, 1, 0], direction: opts?.direction ?? forward,
          ...(opts?.velocity ? { velocity: opts.velocity } : {}), seed: c.sequence * 37 + t, priority: 3 }, age);
      };
      if (strike >= 0) {
        const reach = c.radius * (ultimate ? 0 : wide ? .21 : .31);
        const scale = c.radius * (ultimate ? .78 : wide ? 1.48 : 1.51);
        // The finishing blade crests over the front rank; the actual fault still follows the ground hit.
        const bladeHeight = ultimate ? .76 : c.move === 'second' ? 2.48 : c.move === 'first' ? 2.22 : 2.35;
        const rise: VfxPoint = [0,c.move === 'first' ? 1.7 : .94,0];
        send(strike, c.move, 'core', [x + forward[0] * reach, y + bladeHeight, z + forward[2] * reach], scale, 0,
          wide ? undefined : { velocity: rise });
        if (ultimate) send(strike, 'pillar', 'pillar', [x + forward[0]*1.74, y + 4.34, z + forward[2]*1.74], 2.85, 1,
          { velocity: [0,.35,0] });
      }
      if (pressure >= 0) {
        if (wide) {
          const wave = this.bindings.has('arena.shock') ? 'shock' : 'ring';
          send(pressure, wave, 'wave', [x, y + .97, z], c.radius * (ultimate ? 2.58 : 2.12), 2, {
            sizeCurve: [{ t: 0, value: .45 }, { t: .40, value: .78 }, { t: 1, value: 1.12 }],
          });
        }
        if (ultimate) for (let i = 0; i < 4; i++) {
          const angle = c.yaw + .44 + i * Math.PI * .5, dx = Math.cos(angle), dz = Math.sin(angle);
          const echo = this.bindings.has('arena.echo') ? 'echo' : 'second';
          send(pressure, echo, 'arc-' + i, [x+dx*c.radius*.49, y+.74, z+dz*c.radius*.49], c.radius*.49, 3+i, {
            color: i % 2 ? '#bacaff' : '#c5ebff', direction: [-dz,0,dx], velocity: [dx*c.radius*.9,.46,dz*c.radius*.9],
          });
        }
        const count = ultimate || c.move === 'second' ? 6 : 5;
        for (let i = 0; i < count; i++) {
          const sweep = wide ? (i<count-2 ? -.70+i*.51 : i===count-2 ? -1.82 : 2.30) : (i/(count-1)-.5)*1.7;
          const angle=c.yaw+sweep, dx=Math.cos(angle),dz=Math.sin(angle);
          const spread = (ultimate ? .60 : wide ? .43 : .50) + (i % 3) * .14;
          const height = (wide ? 1.37 : 1.21) + (i%3)*.38;
          const speed = c.radius * (wide ? 1.02 + (i%3)*.33 : .91);
          send(pressure, 'spark', 'spark-' + i, [x + dx * c.radius * spread, y + height, z + dz * c.radius * spread],
            (wide ? 1.64 : .78) * (.82 + (i % 4)*.21),
            8 + i, { color: ultimate ? '#ffe0b8' : saturation, velocity: [dx*speed, 1.6 + (i % 3) * .8, dz*speed] });
        }
      }
      if (fallout >= 0) {
        // The fast crest gets a head start; loose slabs and low dust follow at different speeds.
        const hitSide=impactHeading(runtime,c);
        const fragments = ultimate ? 4 : 3;
        for (let i = 0; i < fragments; i++) {
          const angle=hitSide+(i%2===0?1:-1)*(.36 + i*.33);
          const dx=Math.cos(angle),dz=Math.sin(angle),spread=c.radius*(.63+i%3*.14);
          const speed=c.radius*(.48+i%3*.24);
          send(fallout, 'rubble', 'rubble-' + i, [x+dx*spread,y+1.48+i%3*.31,z+dz*spread], 1.61+i%3*.43,
            24+i, { velocity:[dx*speed,1.10+i%3*.62,dz*speed] });
        }
        const plumes = ultimate ? 3 : 2;
        for (let i = 0; i < plumes; i++) {
          const angle=hitSide+(i===0?-.71:i===1?.61:1.84);
          const dx=Math.cos(angle),dz=Math.sin(angle),spread=c.radius*(.58 + i*.065);
          const speed=c.radius*(.20+i%2*.10);
          send(fallout, 'dust', 'dust-' + i, [x+dx*spread,y+.94+i%2*.27,z+dz*spread], c.radius*(.34+.06*(i%2)),
            30+i, { velocity:[dx*speed,.65,dz*speed] });
        }
      }
      if (residue >= 0) {
        this.groundResidue(c, residue);
        if (ultimate) send(residue, 'mist', 'peripheral-mist', [x-forward[0]*c.radius*.78, y + .70, z-forward[2]*c.radius*.78],
          c.radius * .27, 21, { velocity: [-forward[0]*2.7,.75,-forward[2]*2.7] });
      }
    }
    for (const move of arenaMoves) if (this.bindings.has('arena.' + move)) this.readyTick.set(move, tick);
    this.lastTick = tick;
    this.bindingCount = this.bindings.size;
  }

  private groundResidue(cast: ArenaCast, age: number): void {
    if (!cast.ground) return;
    const [x,y,z] = cast.ground.point, wide = cast.move === 'finisher' || cast.move === 'ultimate';
    const afterfire = wide ? this.bindings.get('arena.afterfire') : undefined;
    const ember = this.bindings.get('arena.ground-embers');
    const add = (kind: string, index: number, effect: VfxEffectDefinition, position: VfxPoint, velocity?: VfxPoint) => {
      if (age >= effect.duration) return;
      this.pool.upsert({ key: `${this.keyPrefix}${cast.sequence}:residue:${kind}:${index}`, effect, position,
        ...(velocity ? { velocity } : {}), seed: cast.sequence * 53 + index, priority: 3 }, age);
    };
    if (afterfire) {
      const flames = cast.move === 'ultimate' ? 4 : 2;
      for (let i = 0; i < flames; i++) {
        const angle = cast.yaw + 2*Math.PI*i/flames, spread = .65 + cast.radius*(i % 2 ? .26 : .19);
        add('flame', i, afterfire, [x+Math.cos(angle)*spread,y+1.04,z+Math.sin(angle)*spread], [0,.22,0]);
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
    const live = this.pool.active.filter(p => p.key.includes(':arena:'));
    const fact = (p: VfxInstance) => ({ key: p.key, position: p.position, age: p.age, duration: p.effect.duration });
    return { ready: [...this.bindings.keys()], instances: live.length,
      layers: live.filter(p => !p.key.includes(':residue:')).map(fact),
      residue: live.filter(p => p.key.includes(':residue:')).map(fact), light: this.lastLight };
  }

  clear(): void {
    this.bindings.clear(); this.readyTick.clear(); this.bindingCount = 0; this.lastTick = -1; this.run = -1; this.keyPrefix = ''; this.lastLight = null;
  }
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
  private readonly muzzlePosition: [number, number, number] = [0, 0, 0];
  private muzzleActive = false;

  /** Sample once after the frame's weapon pose; active flashes share this anchor. */
  sampleMuzzle(runtime: RuntimeSession, display?: Readonly<WeaponMarkerRoot> | null, model?: VfxPoint | null): void {
    if (!this.muzzleActive) return;
    if (model) {
      this.muzzlePosition[0] = model[0]; this.muzzlePosition[1] = model[1]; this.muzzlePosition[2] = model[2];
    } else if (display !== null) weaponMarkerWorld(runtime, 'muzzle', true, display, this.muzzlePosition);
  }
  update(runtime:RuntimeSession,canDraw:(p:VfxInstance)=>boolean=()=>true):void {
    if(this.run!==runtime.runId){this.pool.clear();this.muzzleActive=false;this.recentEvents.length=0;this.fallbackWeapons.clear();this.fallbackUntil.clear();this.combatCursor=0;this.combatKeys=new WeakMap();this.damageHandles.clear();this.impactAliases.clear();this.run=runtime.runId;this.tick=runtime.tick;}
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
        const position=(kind==='impact'?event.to:event.from) as unknown as VfxPoint;
        const key=`${runtime.runId}:${event.sequence}:${kind}`;
        const request={key,effect,position,...(kind==='trail'?{end:event.to as unknown as VfxPoint}:{}),...(kind==='impact' && event.normal?{normal:event.normal as unknown as VfxPoint}:{}),seed:event.sequence,priority:kind==='muzzle'?3:kind==='impact'?2:1};
        if(!canDraw({...request,age}) || !this.pool.spawn(request)){this.fallbackWeapons.add(weapon.id);this.fallbackUntil.set(weapon.id,runtime.tick+Math.ceil(effect.duration/runtime.fixedStep));return;}
        {
          const instance=this.pool.active.find(p=>p.key===key);if(instance)instance.age=age;
          if (instance && kind === 'muzzle') {
            if (!this.muzzleActive) {
              this.muzzlePosition[0] = position[0]; this.muzzlePosition[1] = position[1]; this.muzzlePosition[2] = position[2];
              this.muzzleActive = true;
            }
            instance.position = this.muzzlePosition;
          }
        }
      };
      if(event.kind==='fire'){if(weapon.behavior!=='melee')play('muzzle');}
      else if(event.kind==='trace'){play('trail');if(event.contact!=='miss')play('impact');if(event.actor)traceContacts.set(contactKey(event),event);}
      else if(event.kind==='impact'){
        const trace=traceContacts.get(contactKey(event));
        this.impactAliases.set(event.sequence,{sequence:trace?.sequence??event.sequence,event});if(this.impactAliases.size>4096)this.impactAliases.delete(this.impactAliases.keys().next().value!);if(!trace)play('impact');
      }
    }
    // Keep the render-phase sample independent of pool size; this replaces the old per-instance mover.
    if (this.muzzleActive) this.muzzleActive = this.pool.active.some(p => p.position === this.muzzlePosition);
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
  clear():void{this.pool.clear();this.ready.clear();this.recentEvents.length=0;this.frameEvents=[];this.fallbackWeapons.clear();this.fallbackUntil.clear();this.combatCursor=0;this.combatKeys=new WeakMap();this.damageHandles.clear();this.impactAliases.clear();this.damageEffect=null;this.damageStats.spawned=this.damageStats.coalesced=this.damageStats.fallback=0;this.muzzleActive=false;this.run=-1;}
}
