import { expect, it } from 'vitest';
import { remapSkinnedOutline } from '../src/outline-index';

it('keeps outline triangle order and masks while sharing vertices split only by UV or face normal', () => {
  const vertices = new Float32Array(6*15), joints = new Uint16Array(6*4), weights = new Float32Array(6*4);
  for(let i=0;i<6;i++){vertices[i*15+6]=1; weights[i*4]=1;}
  vertices[15+3] = 1; vertices[15+9] = .75; // ignored by the outline shader
  vertices[2*15+14] = -1; // cut cap below threshold
  vertices[3*15+7] = 1; // different smooth normal
  joints[4*4] = 2; // different skin binding
  vertices[5*15] = 1; // different position
  const indices = Uint32Array.of(0,2,5,1,4,3,5,2,1);
  expect(remapSkinnedOutline(vertices,indices,joints,weights)).toEqual(Uint32Array.of(0,2,5,0,4,3,5,2,0));
  expect(indices).toEqual(Uint32Array.of(0,2,5,1,4,3,5,2,1));
});
