import { describe, expect, it } from 'vitest';
import { palettePlayerMotionChoice, playerMotionChoice, sceneMotionChoice, weaponHandGoals } from '../../src/presentation/player-motion';
import { WeaponSystem } from '@aether/runtime';
import { legacyWeaponArsenal } from '@aether/scene';

describe('full-body player weapon presentation policy', () => {
  const input = { defaultState: 'idle', speed: 1, keepGait: false, firing: false, runId: 7 };
  const weapon = { action: 'equip', clip: 'pistol-equip', fallback: 'idle', phase: .4, weaponId: 'pistol', startTick: 4 } as const;

  it.each([
    [['walk', 'idle', 'equip', 'pistol-equip'], 'pistol-equip', .4],
    [['walk', 'idle', 'equip'], 'equip', .4],
    [['walk', 'idle'], 'idle', .4],
    [['walk', 'attack'], 'walk', null],
  ] as const)('selects the same weapon clip and phase with available states %j', (available, expected, phase) => {
    const clips = available.map(name => ({ name }));
    const states = Object.fromEntries(available.map(name => [name, {}]));
    expect(sceneMotionChoice({ ...input, states, weapon })).toMatchObject({ state: expected, phase });
    const palette = palettePlayerMotionChoice(clips, weapon, input.runId, 0);
    expect(clips[palette.index]!.name).toBe(expected);
    expect(palette.phase).toBe(phase);
  });

  it('leaves gait running when fire candidates are missing and retains the legacy fire input', () => {
    const clips = ['walk', 'idle', 'attack'].map(name => ({ name }));
    const weaponWithoutFallback = { ...weapon, action: 'fire', clip: 'pistol-fire', fallback: 'missing' } as const;
    expect(palettePlayerMotionChoice(clips, weaponWithoutFallback, input.runId, 0)).toMatchObject({ index: 0, phase: null });
    expect(sceneMotionChoice({ ...input, firing: true, states: { walk: {}, shoot: {} }, weapon: null })).toMatchObject({ state: 'shoot', phase: null });
  });
});

describe('player region presentation policy',()=>{
  const states={idle:{},walk:{},run:{},walk_r:{},shoot:{},reload:{},ready:{}};
  const input={states,defaultState:'idle',speed:3,locomotionState:'walk_r',runId:1};
  it.each(['fire','reload','equip','unequip'] as const)('keeps gait while %s has its own request and phase',action=>{
    const choice=playerMotionChoice({...input,weapon:{action,clip:`pistol-${action}`,fallback:'idle',phase:.4,startTick:6,weaponId:'pistol'}});
    expect(choice.base).toBe('walk_r');expect(choice.phase).toBe(.4);
    expect(choice.upper).toBe(action==='fire'?'shoot':action==='reload'?'reload':'ready');
    expect(choice.diagnostics.length).toBe(action==='equip'||action==='unequip'?1:0);
  });
  it('keeps ready pose at rest, does not animate held fire input, and never uses locomotion as an upper fallback',()=>{
    expect(playerMotionChoice({...input,weapon:null})).toMatchObject({base:'walk_r',upper:'ready',phase:null});
    expect(playerMotionChoice({...input,speed:0,weapon:null}).base).toBe('idle');
    const choice=playerMotionChoice({...input,states:{idle:{},walk:{}},weapon:{action:'equip',clip:'missing',fallback:'walk',phase:.5,startTick:1,weaponId:'pistol'}});
    expect(choice).toMatchObject({base:'walk',upper:null});expect(choice.diagnostics[0]).toContain('WEAPON_CLIP_MISSING');
  });
  it('maps actual weapon markers/recoil and switching to different world hand goals without mutating pose intent',()=>{
    const weapons=new WeaponSystem(legacyWeaponArsenal({magazineSize:5,reserveRounds:10,reloadSec:1}));
    const pose=weapons.poseIntent,before=structuredClone(pose),idle=weaponHandGoals(pose,[2,1,3],Math.PI/2);
    expect(idle.right).toEqual([2,1,3]);expect(idle.left[2]).toBeGreaterThan(idle.right[2]);
    const recoil=weaponHandGoals({...pose,recoil:{translation:[-.05,0,0],pitchDeg:10}},[2,1,3],0);expect(recoil.right[0]).toBeCloseTo(1.95);
    const lowered=weaponHandGoals({...pose,action:'unequip',phase:1},[2,1,3],0);expect(lowered.right[1]).toBeCloseTo(.75);
    expect(weaponHandGoals({...pose,action:'equip',phase:0},[2,1,3],0)).toEqual(lowered);
    expect(pose).toEqual(before);
  });
  it.each([0, 3])('consumes an authored idle upper alias while preserving locomotion at speed %s', speed=>{
    const choice=playerMotionChoice({...input,speed,states:{...states,'fuel-ready':{}},weapon:{action:'idle',clip:'fuel-ready',fallback:'idle',phase:0,startTick:0,weaponId:'flame'}});
    expect(choice).toMatchObject({base:speed?'walk_r':'idle',upper:'fuel-ready',requested:'fuel-ready',phase:null,stamp:'',fallback:null,diagnostics:[]});
  });
  it.each(['missing', 'idle', 'walk_r'])('diagnoses unavailable or locomotion-only idle %s and retains the ready fallback', clip=>{
    const choice=playerMotionChoice({...input,weapon:{action:'idle',clip,fallback:'idle',phase:0,startTick:0,weaponId:'flame'}});
    expect(choice).toMatchObject({base:'walk_r',upper:'ready',phase:null,stamp:''});
    expect(choice.diagnostics[0]).toContain(`WEAPON_CLIP_MISSING: ${clip}`);
  });
});
