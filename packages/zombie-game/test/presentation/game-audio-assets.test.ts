import {expect, it} from 'vitest';
import type {AudioCue, SceneDocument} from '@aether/scene';
import {audioResource} from '../../src/presentation/game-audio-assets';
const scenes=import.meta.glob('../../../../assets/scenes/**/*.scene.json',{eager:true,import:'default'});
const doc=scenes['../../../../assets/scenes/act1/floor-1.scene.json'] as SceneDocument;
const rules=doc.nodes.flatMap(n=>n.components).find(c=>c.kind==='RunRules');
if(rules?.kind!=='RunRules' || !rules.audio)throw new Error('Calibration audio scene missing');
const refs=rules.audio.cues.flatMap(c=>c.variants);
it('resolves each authored mix through the production asset resolver within its decoded budget',()=>{
  let active=0;
  for(const scene of Object.values(scenes) as SceneDocument[])for(const node of scene.nodes)for(const c of node.components){
    if(c.kind!=='RunRules'||!c.audio?.enabled)continue;
    active++;
    const a=c.audio, files=new Map(a.cues.flatMap(q=>q.variants).map(r=>[r.guid,r]));
    let bytes=0;
    for(const ref of files.values()){
      const {url,info}=audioResource(ref);expect(url).toContain('.wav');expect(info.sampleRate).toBe(48000);
      bytes+=info.frames*info.channels*4;
    }
    expect(bytes,scene.id).toBeLessThanOrEqual(a.decodedBudgetMiB*1048576);
    const byId=new Map<string,AudioCue>(a.cues.map(q=>[q.id,q]));
    expect(byId.get(a.ambience?.cue??'')?.id,scene.id).toMatch(/^SFX-BED-/);
    if(scene.id==='sc_stormgate_horde'){
      expect(a.layers?.map(l=>l.weather)).toEqual(['rain']);
      expect(Object.keys(a.reactions?.arena??{})).toEqual(['first','second','finisher','ultimate']);
    }
  }
  expect(active).toBeGreaterThanOrEqual(10);
});
it('rejects unavailable paths and mismatched GUIDs instead of falling back silently',()=>{
  expect(()=>audioResource({...refs[0]!,guid:'wrong-guid'})).toThrow(/mismatched/);
  expect(()=>audioResource({...refs[0]!,path:'assets/audio/missing.wav'})).toThrow(/unavailable/);
});
