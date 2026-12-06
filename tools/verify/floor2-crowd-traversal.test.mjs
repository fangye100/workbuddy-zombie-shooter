import assert from 'node:assert/strict';
import {it} from 'node:test';
import {evaluateFloor2Traversal} from './floor2-crowd-traversal.mjs';

it('does not qualify a fight that moves early but is trapped for the last five seconds',()=>{
  const crowded={distance:41,maxDistance:19,waypoints:6,movingFireSteps:215,hits:15,reloads:2,
    samples:[[500,15,3,2,1,0,0,0,0],[3500,105,11,3,16,5,2,4,1],[31000,930,22,3,41,12,5,12,2],[34000,1020,22,3,41,12,5,12,2],[35200,1056,30,3,49,14,6,15,3]]};
  const stopped=evaluateFloor2Traversal(crowded,0,35000);
  assert.equal(stopped.passed,false);assert.equal(stopped.lastDistance,0);
  const moving={...crowded,samples:[...crowded.samples.slice(0,3),[34000,1020,27,3,46,13,5,14,2]]};
  const accepted=evaluateFloor2Traversal(moving,0,35000);
  assert.equal(accepted.passed,true);assert.equal(accepted.lastDistance,5);
  const delayed={...crowded,samples:moving.samples.map(s=>[...s.slice(0,6),0,0,0]).concat([[35200,1056,30,3,49,14,6,15,3]])};
  assert.equal(evaluateFloor2Traversal(delayed,0,35000).passed,false);
  assert.equal(evaluateFloor2Traversal(null,0,35000).passed,false);
});
