/** Controlled warehouse and open-arena combat routes. All movement
 * and collision go through the original fixed-step runtime. */
export function installFloor2CrowdTraversal(openArena = false) {
  const perf=window.__crowdPerf;
  const ids=['E-01','E-02','E-03','E-04'];
  const waypoints=openArena ? [[12.5,-17],[25,-17],[25,-8],[25,0],[25,8],[25,14],[12.5,14],[0,14],
    [-11.5,14],[-23,14],[-23,0],[-23,-17],[-11.5,-17],[0,-17]]
    : [[3,5],[9,6],[17,6],[20,0],[16,-6],[7,-6],[2,-6],[1,0]];
  const headings=[0,.35,-.35,.7,-.7,1.05,-1.05,1.4,-1.4,1.75,-1.75,2.15,-2.15,2.65,-2.65,Math.PI];
  let state;

  perf.configure=count=>{
    const editor=window.__editor, runtime=editor.playCtl.session.runtime;
    const nav=runtime.navigation, {world,field}=nav, t=runtime.table, player=runtime.player();
    const existing=runtime.countNpc();
    if(count!==1000||existing!==(openArena?count:48)||t.capacity!==1024||!world?.canOccupy||!field?.cellIndexAtWorld)
      throw Error('Traversal requires the authored first wave, planar navigation and original capacity');
    if(ids.some(id=>!editor.actorLib.get(id)))throw Error('The four original actor meshes are required');
    t.health[player.id]=t.maxHp[player.id]=1e8;
    const grid=[];
    if(openArena){
      const counts=ids.map(()=>0);
      for(const entity of runtime.view()) if(entity.kind==='npc') counts[ids.indexOf(entity.characterId)]++;
      if(counts.some(n=>n!==250))throw Error('Open arena must begin with 250 of each original model');
      state={runtime,world,field,grid,t,skin:nav.settings.skinM};
      return {existing,made:0,npc:count,tick:runtime.tick,player:[player.x,player.z],layout:'open-arena-horde-v4',counts};
    }
    for(let row=0;row<22;row++)for(let col=0;col<69;col++){
      const x=24.55+col*.77+(row%2)*.385,z=-8.4+row*.80;
      grid.push([x,z,(row+col)%4]);
    }
    grid.sort((a,b)=>a[0]-b[0]);
    const counts=ids.map(()=>0), missing=count-existing;
    for(const [x,z,phase] of grid){
      const cell=field.cellIndexAtWorld(x,z);
      if(x>=world.bounds.maxX-.58||cell<0||field.isBlocked(cell)||!world.canOccupy(x,z,.56))continue;
      const type=counts[phase]<missing/4?phase:counts.findIndex(n=>n<missing/4);
      if(type<0)break;
      if(runtime.debugSpawn(ids[type],x,z,1,0)!==1)throw Error('Traversal spawn capacity');
      counts[type]++;
    }
    if(runtime.countNpc()!==count)throw Error('Traversal did not spawn its declared load');
    state={runtime,world,field,grid,t,skin:nav.settings.skinM};
    return {existing,made:missing,npc:count,tick:runtime.tick,player:[player.x,player.z],layout:'floor2-traversal-v2',counts};
  };

  perf.drive=count=>{
    const {runtime,world,field,grid,t,skin}=state, original=runtime.step;
    const nearby=new Int32Array(t.capacity), tmp={x:0,z:0};
    const radii=[.34,.40,.55,.50].map(Math.fround);
    let at=0,totalRefill=0,stats;
    const reset=()=>{
      const p=runtime.player();
      stats={distance:0,maxDistance:0,waypoints:0,shots:0,hits:0,kills:0,reloads:0,choices:0,refills:0,steps:0,movingSteps:0,movingFireSteps:0,movingShots:0,minNpc:count,maxNpc:count,start:[p.x,p.z],samples:[]};
      if(openArena)stats.playerOutside=0;
    };
    reset();runtime.progress.reserve=1000000;
    const refill=()=>{
      const p=runtime.player(), type=totalRefill%4, rr=radii[type];
      for(let trial=0;trial<grid.length;trial++){
        const [x,z]=grid[(totalRefill*53+trial)%grid.length], cell=field.cellIndexAtWorld(x,z);
        if(Math.hypot(p.x-x,p.z-z)<7 || cell<0 || field.isBlocked(cell) || !world.canOccupy(x,z,rr))continue;
        let free=true;
        for(let i=0;i<t.capacity;i++)if(t.isAlive(i)&&Math.hypot(t.posX[i]-x,t.posZ[i]-z)<t.radius[i]+rr+skin){free=false;break;}
        if(!free)continue;
        if(runtime.debugSpawn(ids[type],x,z,1,0)!==1)return false;
        totalRefill++;return true;
      }
      return false;
    };
    runtime.step=function(...args){
      const before=runtime.player(), oldShot=runtime.lastShot, oldKills=runtime.progress.kills;
      if(runtime.progress.choosing){runtime.chooseTalent(runtime.progress.choices[0].id);if(perf.active)stats.choices++;}
      if(Math.hypot(waypoints[at][0]-before.x,waypoints[at][1]-before.z)<1.3){at=(at+1)%waypoints.length;if(perf.active)stats.waypoints++;}
      const [tx,tz]=waypoints[at], direct=Math.atan2(tz-before.z,tx-before.x), radius=t.radius[before.id];
      let n=0,best=-Infinity,vx=Math.cos(direct),vz=Math.sin(direct);
      for(let i=0;i<t.capacity;i++)if(i!==before.id&&t.isAlive(i)&&Math.abs(t.posX[i]-before.x)<3.25&&Math.abs(t.posZ[i]-before.z)<3.25)nearby[n++]=i;
      for(const turn of headings){
        const angle=direct+turn,x=Math.cos(angle),z=Math.sin(angle),span=1.85;
        if(!world.move(before.x,before.z,before.x+x*span,before.z+z*span,radius,tmp))continue;
        const travel=(tmp.x-before.x)*x+(tmp.z-before.z)*z;
        if(travel<.1)continue;
        let free=span,near=0;
        for(let j=0;j<n;j++){
          const i=nearby[j], ax=t.posX[i]-before.x,az=t.posZ[i]-before.z;
          const along=ax*x+az*z,side=Math.abs(ax*z-az*x),rr=radius+t.radius[i]+skin;
          if(along>=0&&side<rr)free=Math.min(free,Math.max(0,along-Math.sqrt(rr*rr-side*side)));
          const distance=Math.hypot(ax-x,az-z);
          if(distance<1.25&&along>=-.2)near+=1.25-distance;
        }
        const score=Math.min(travel,free)*1.5+Math.cos(turn)*.55-near*.36;
        if(score>best){best=score;vx=x;vz=z;}
      }
      runtime.setInput(vx,vz);runtime.setAim(null,null);runtime.setFire(true);
      const reloading=runtime.progress.reloadRemaining>0,result=original.apply(this,args),after=runtime.player();
      // The open arena must refill through its own timed, offscreen spawns.
      const missing=openArena?0:count-runtime.countNpc();
      for(let i=0;i<missing;i++){
        if(!refill()){if(perf.active)perf.errors.push('Traversal refill failed');break;}
        if(perf.active)stats.refills++;
      }
      if(perf.active){
        if(openArena){
          const m=window.__editor.renderer.core.viewProj, {x,z}=after, y=(after.y??0)+.85;
          const w=m[3]*x+m[7]*y+m[11]*z+m[15], u=m[0]*x+m[4]*y+m[8]*z+m[12], v=m[1]*x+m[5]*y+m[9]*z+m[13];
          if(!(w>0)||Math.abs(u)>w||Math.abs(v)>w)stats.playerOutside++;
        }
        const distance=Math.hypot(after.x-before.x,after.z-before.z);
        stats.steps++;stats.distance+=distance;stats.kills+=runtime.progress.kills-oldKills;
        stats.maxDistance=Math.max(stats.maxDistance,Math.hypot(after.x-stats.start[0],after.z-stats.start[1]));
        if(distance>.001){stats.movingSteps++;if(runtime.firing)stats.movingFireSteps++;}
        if(runtime.lastShot&&runtime.lastShot!==oldShot){stats.shots++;if(distance>.001)stats.movingShots++;if(runtime.lastShot.hit)stats.hits++;}
        if(!reloading&&runtime.progress.reloadRemaining>0)stats.reloads++;
        const population=runtime.countNpc();stats.minNpc=Math.min(population,stats.minNpc);stats.maxNpc=Math.max(population,stats.maxNpc);
        stats.samples.push([performance.now(),runtime.tick,after.x,after.z,stats.distance,stats.movingShots,stats.waypoints,stats.hits,stats.reloads]);
      }
      return result;
    };
    perf.gameplay={reset,snapshot:()=>({...stats,player:[runtime.player().x,runtime.player().z]})};
    perf.restores.push(()=>{runtime.step=original;runtime.setInput(0,0);runtime.setFire(false);});
  };
}

export function evaluateFloor2Traversal(gameplay,firstFrameMs,lastFrameMs) {
  const samples=(gameplay?.samples??[]).filter(s=>s[0]>=firstFrameMs&&s[0]<=lastFrameMs);
  const traveled=(start,end)=>{
    const first=samples.find(s=>s[0]>=start),last=samples.findLast(s=>s[0]<=end);
    return first&&last&&last[0]>=first[0]?last[4]-first[4]:0;
  };
  const distance=traveled(firstFrameMs,lastFrameMs),lastDistance=traveled(lastFrameMs-5000,lastFrameMs);
  const maxDistance=samples.reduce((max,s)=>Math.max(max,Math.hypot(s[2]-samples[0][2],s[3]-samples[0][3])),0);
  const delta=i=>samples.length?samples.at(-1)[i]-samples[0][i]:0;
  const movingShots=delta(5),waypoints=delta(6),hits=delta(7),reloads=delta(8);
  const windowDistances=[];
  for(let start=firstFrameMs;start+5000<=lastFrameMs;start+=5000)windowDistances.push(traveled(start,start+5000));
  return {passed:!!gameplay&&distance>=30&&maxDistance>=10&&waypoints>=4&&lastDistance>=2
    &&movingShots>0&&hits>0&&reloads>0&&(gameplay.playerOutside??0)===0,distance,lastDistance,maxDistance,movingShots,waypoints,hits,reloads,windowDistances};
}
