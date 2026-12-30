import { expect, test } from 'vitest';
import { profile } from '@aether/core';

test('公开标记接口支持未录制、同名嵌套、默认名称和 finally', () => {
  profile.start();
  profile.end();
  const events: string[] = [];
  Object.defineProperty(globalThis, '__aetherProfile', { configurable: true, value: {
    start: (name: string) => events.push(name), end: () => events.push('end'),
  } });
  try {
    expect(() => {
      profile.start('outer');
      try {
        profile.start('outer');
        try {
          profile.start();
          try { throw Error('test'); } finally { profile.end(); }
        } finally { profile.end(); }
      } finally { profile.end(); }
    }).toThrow('test');
    expect(events).toEqual(['outer', 'outer', '(未命名)', 'end', 'end', 'end']);
  } finally {
    Reflect.deleteProperty(globalThis, '__aetherProfile');
  }
});
