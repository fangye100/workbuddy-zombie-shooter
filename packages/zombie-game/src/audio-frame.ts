import type { AudioBinding, GameplayAudioConfig } from '@aether/scene';
import { NPC_STATS } from '@aether/content';
import type { CombatEvent, RuntimeSession } from './session';
import { arenaScore, arenaStageTick } from './arena-score';

export interface AudioRequest { key:string; binding:AudioBinding; position:[number,number,number]|null; weather?:'rain' }
export interface AudioFrame { shots:AudioRequest[]; loops:AudioRequest[] }

/** Presentation event projection. No audio API, damage, hooks or simulation writes. */
export class AudioFramePlanner {
  private run=-1;
  private consumedTick=0;
  private combatCursor=0;
  private decalCursor=0;
  private growth=0;
  private arenaTick=-1;
  private pendingHits=new Map<string,CombatEvent>();
  private seen=new Map<string,number>();
  private windups=new Set<string>();
  reset():void {this.run=-1;this.consumedTick=0;this.combatCursor=0;this.decalCursor=0;this.growth=0;this.arenaTick=-1;this.pendingHits.clear();this.seen.clear();this.windups.clear();}
  update(r:RuntimeSession,config:GameplayAudioConfig,paused:boolean):AudioFrame {
    if(r.runId!==this.run){this.reset();this.run=r.runId;}
    const frame:AudioFrame={shots:[],loops:[]},active=!paused && r.outcome==='running';
    // A lethal shot may open the growth choice in this same step. Preserve its
    // one-shot feedback; sustained loops and fresh enemy warnings freeze.
    const continuous=active && !r.progress?.choosing;
    const t=r.table,player=r.player(),tick=this.consumedTick;
    const reactions=config.reactions;
    const edge=(key:string,eventTick:number,b:AudioBinding|null|undefined,pos:AudioRequest['position'])=>{
      if(eventTick<tick || this.seen.has(key))return;
      this.seen.set(key,eventTick);if(active && b)frame.shots.push({key,binding:b,position:pos});
    };
    for(const e of r.weapons.events){
      if(e.action==='fire')edge('weapon:'+e.sequence,e.tick,config.weapons[e.weaponId]?.fire,r.weaponMount.position);
      else if(reactions){
        const binding=e.action==='reload'?reactions.reload:e.action==='reload-complete'?reactions.lock:e.action==='upgraded'?reactions.growth:null;
        if(binding)edge('mechanism:'+e.sequence,e.tick,binding,null);
      }
    }
    if(reactions){
      if(reactions.material && this.decalCursor!==r.decalEvents.latest){
        for(const fact of r.decalEvents.after(this.decalCursor))if(fact.event==='weapon-solid-impact')edge('material:'+fact.seq,fact.tick,reactions.material,[...fact.point]);
        this.decalCursor=r.decalEvents.latest;
      }
      for(const e of r.weaponCombat.effects)if(e.kind==='explosion')edge('blast:'+e.id,e.tick,reactions.explosion,[...e.position]);
      const growth=r.progress?.growthRevision??0;
      if(growth!==this.growth){this.growth=growth;edge('growth:'+growth,r.tick,reactions.growth,null);}
      if(reactions.arena && r.arena && r.tick!==this.arenaTick){
        for(const cast of r.arena.casts){
          const bindings=reactions.arena[cast.move];if(!bindings)continue;
          const score=arenaScore[cast.move], delays=[0,score.pressure,score.residue];
          for(let i=0;i<bindings.length;i++){
            const due=arenaStageTick(cast,delays[i]!,r.fixedStep);
            if(due>this.arenaTick && due<=r.tick)edge('skill:'+cast.sequence+':'+i,due,bindings[i],
              i===0?[...cast.origin]:[...(cast.ground?.point??cast.origin)]);
          }
        }
        this.arenaTick=r.tick;
      }
    }
    const events=r.combatEvents;
    for(;this.combatCursor<events.length;this.combatCursor++){
      const e=events[this.combatCursor]!;
      if(e.tick<tick || e.runId!==r.runId || e.amount<=0)continue;
      if(e.slot===r.playerEntityId){edge('hurt:'+e.tick,e.tick,reactions?.hurt,null);continue;}
      if(e.sourceSlot!==r.playerEntityId || e.arenaCast || e.damageKind==='burn')continue;
      const key=`hit:${e.tick}:${e.slot}:${e.generation}`;
      if(!this.seen.has(key) && !this.pendingHits.has(key))this.pendingHits.set(key,e);
    }
    // Damage may precede the contact effect within the same tick. Keep unmatched
    // hits until that tick closes; unrelated historical damage never re-enters.
    if(this.pendingHits.size){
      const contacts=new Set<number>();
      for(const f of r.weaponCombat.effects)if(f.tick>=tick && f.hit && ['shot','pellet','pierce','slash','flame'].includes(f.kind))contacts.add(f.tick);
      for(const [key,e] of this.pendingHits){
        if(contacts.has(e.tick))edge(key,e.tick,config.fleshHit,[e.x??player?.x??0,(e.y??player?.y??0)+1,e.z??player?.z??0]);
        if(contacts.has(e.tick) || e.tick<r.tick)this.pendingHits.delete(key);
      }
    }
    const windups=new Set<string>();
    const warning=(slot:number)=>{if(t.isAlive(slot) && slot!==r.playerEntityId && t.behavior[slot]===2){
      const key=`warn:${slot}:${t.generation[slot]}`;windups.add(key);
      if(!this.windups.has(key) && player && Math.hypot(t.posX[slot]!-player.x,t.posZ[slot]!-player.z)<=config.warningDistanceM){
        const id=NPC_STATS.find(s=>s.defId===t.defId[slot])?.id;
        if(continuous && id && config.warnings[id])frame.shots.push({key:`${key}:${r.tick}`,binding:config.warnings[id]!,position:[t.posX[slot]!,t.posY[slot]!+1,t.posZ[slot]!]});
      }
    }};
    const arenaSlots=r.arenaAttackers();
    if(arenaSlots){for(const slot of arenaSlots)warning(slot);}
    else for(let slot=0;slot<t.capacity;slot++)warning(slot);
    this.windups=windups;
    if(reactions?.enemySlam)for(const e of r.enemyAttacks.effects)if((e.kind==='slam'||e.kind==='explode') && e.finishTick!==null){
      edge('enemy-impact:'+e.id,e.finishTick,reactions.enemySlam,[...e.position]);
    }
    for(const e of r.enemyAttacks.effects)if(e.kind==='acid' && !e.blocked){
      const key=`acid:${e.source}:${e.generation}:${e.startTick}`;
      if(e.phase==='flight')edge(key,e.startTick,config.acidLaunch,e.from);
      if(continuous && e.phase==='pool' && config.acidPool)frame.loops.push({key,binding:config.acidPool,position:[...e.position]});
    }
    if(continuous){
      if(config.ambience)frame.loops.push({key:'ambience',binding:config.ambience,position:null});
      const loop=config.weapons[r.weapons.active.id]?.loop;
      if(loop && r.firing && r.weapons.animation.action==='fire')frame.loops.push({key:`held:${r.weapons.active.id}`,binding:loop,position:r.weaponMount.position});
    }
    // The environment and score continue quietly during a growth choice; held weapons and NPC loops do not.
    if(active && (!r.progress?.choosing || config.layers || config.music)){
      if(!continuous && config.ambience)frame.loops.push({key:'ambience',binding:config.ambience,position:null});
      if(config.music)frame.loops.push({key:'music',binding:config.music,position:null});
      config.layers?.forEach((l,i)=>frame.loops.push({key:'environment:'+i,binding:l.binding,position:null,...(l.weather?{weather:l.weather}:{})}));
    }
    // Retain only current-tick edges. consumedTick prevents replay of old ring entries.
    if(r.tick!==this.consumedTick){
      for(const [key,eventTick] of this.seen)if(eventTick<r.tick)this.seen.delete(key);
      this.consumedTick=r.tick;
    }
    return frame;
  }
}
