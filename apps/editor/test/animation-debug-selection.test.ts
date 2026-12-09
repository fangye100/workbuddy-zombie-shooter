import { describe, expect, it } from 'vitest';
import { behaviorClipIndex } from '@aether/zombie-game/presentation/npc-motion';
import { palettePlayerMotionChoice, sceneMotionChoice, type SceneMotionInput } from '@aether/zombie-game/presentation/player-motion';
import { describePaletteChoice, describeSceneChoice } from '../src/services/animation-debug/selection';

const input: SceneMotionInput = { states: { idle: {}, walk: {}, run: {}, shoot: {}, reload: {} }, defaultState: 'idle',
  speed: 3, keepGait: false, firing: true, runId: 7, weapon: { action: 'fire', clip: 'pistol-fire', fallback: 'reload', phase: .4, weaponId: 'pistol', startTick: 4 } };

describe('execution selection explanations', () => {
  it('shows the chosen clip and the rules that produced it', () => {
    expect(describeSceneChoice(input, sceneMotionChoice(input))).toMatchObject({ requested: 'pistol-fire', actual: 'shoot', fallback: 'pistol-fire → shoot' });
    const aiming = { ...input, keepGait: true, locomotionState: 'walk_l', states: { ...input.states, walk_l: {} } };
    expect(describeSceneChoice(aiming, sceneMotionChoice(aiming))).toMatchObject({ actual: 'walk_l', source: 'locomotion' });
    const missingGait = { ...input, weapon: null, keepGait: true, speed: 1, states: { idle: {} } };
    expect(describeSceneChoice(missingGait, sceneMotionChoice(missingGait))).toMatchObject({ requested: 'walk', actual: 'idle', fallback: 'walk → idle' });
  });

  it('explains the actual palette fallback, behavior clip zero, and bind pose', () => {
    const clips = ['idle', 'attack', 'reload'].map(name => ({ name }));
    const behaviorIndex = behaviorClipIndex(clips, 1);
    const choice = palettePlayerMotionChoice(clips, input.weapon!, input.runId, behaviorIndex);
    expect(describePaletteChoice(clips, 1, choice.index, choice)).toMatchObject({ actual: 'reload', source: 'weapon', fallback: 'pistol-fire → reload' });
    expect(describePaletteChoice(clips, 1, behaviorIndex, undefined).fallback).toContain('clip 0');
    expect(describePaletteChoice([], 1, -1, undefined).actual).toBe('bind pose');
  });
});
