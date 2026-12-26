import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const from = path => fileURLToPath(new URL('../../' + path, import.meta.url));
const read = path => JSON.parse(fs.readFileSync(from(path), 'utf8'));
const old = read('assets/audio/calibration/gameplay-audio.json');
const mix = read('assets/audio/play-mix/cues.json');
const bind = (name, rate = 1, gain = 1) => ({ cue: mix[name].id, rate, gain });
export const sceneAudioProfile = {
  'assets/scenes/act1/floor-1.scene.json': 'road',
  'assets/scenes/act1/floor-2.scene.json': 'warehouse',
  'assets/scenes/act1/floor-3.scene.json': 'alley',
  'assets/scenes/sandbox/combat-decal-whitebox.scene.json': 'whitebox',
  'assets/scenes/sandbox/fracture-wu06.scene.json': 'courtyard',
  'assets/scenes/sandbox/fracture-wu07.scene.json': 'courtyard',
  'assets/scenes/sandbox/crowd-open-1000.scene.json': 'crowd',
  'assets/scenes/act1/pier-07.scene.json': 'pier',
  'assets/scenes/act1/harbour-district.scene.json': 'harbour',
  'assets/scenes/act1/stormgate-horde.scene.json': 'storm',
};

export function gameplayAudio(profile) {
  const a = structuredClone(old);
  a.cues = a.cues.filter(q => q.id !== 'SFX-ENV-HIGHWAY-BED');
  a.cues.find(q => q.id === 'SFX-WPN-PISTOL-SHOT').gain = .79;
  a.cues.find(q => q.id === 'SFX-WPN-SMG-SHOT').gain = .56;
  a.cues.find(q => q.id === 'SFX-HIT-FLESH').gain = .51;
  a.cues.find(q => q.id === 'SFX-E03-ACID-LAUNCH').gain = .43;
  a.cues.find(q => q.id === 'SFX-E02-POUNCE-WARN').gain = .47;
  a.masterGain = .72;
  const bed = {
    road: ['BED-FIRE-ROAD',1,1], warehouse: ['BED-WAREHOUSE',1,1], alley: ['BED-ALLEY',.95,.93],
    whitebox: ['BED-ALLEY',1.12,.45], courtyard: ['BED-TEST-YARD',1,.83], crowd: ['BED-FIRE-ROAD',.87,.74],
    pier: ['BED-SEA',.96,1], harbour: ['BED-SEA',1.05,.79], storm: ['BED-SEA',.96,.91],
  }[profile];
  if (!bed) throw Error('Unknown Play audio profile: ' + profile);
  a.ambience = bind(...bed);
  a.weapons.shotgun.fire = bind('WPN-SHOTGUN');
  a.weapons.sniper.fire = bind('WPN-SNIPER');
  a.weapons.launcher.fire = bind('WPN-LAUNCHER');
  a.weapons.chainsaw.loop = bind('WPN-SAW');
  a.warnings['E-01'] = bind('ENEMY-CLOSE',1,.82);
  a.warnings['E-04'] = bind('ENEMY-RUSH');
  a.warnings['E-05'] = bind('ENEMY-RUSH',.84,1);
  a.warnings['B-01'] = bind('ENEMY-RUSH',.76,1);
  a.reactions = {
    reload: bind('WPN-RELOAD'), lock: bind('WPN-LOCK'), explosion: bind('WPN-GRENADE'),
    material: bind('HIT-MATERIAL'), hurt: bind('HIT-PLAYER'), growth: bind('RUN-GROWTH'), enemySlam: bind('ENEMY-SLAM'),
  };
  if (profile === 'pier') a.layers = [{ binding: bind('BED-TEST-YARD',.9,.47) }];
  if (profile === 'harbour') a.layers = [{ binding: bind('BED-WAREHOUSE',1.09,.55) }];
  const score = { road:[1.02,.79], warehouse:[.92,.69], alley:[.87,.56], pier:[.94,.64], harbour:[1.04,.65], storm:[1,1] }[profile];
  if (score) a.music = bind('MUSIC-STORM', ...score);
  if (profile === 'storm') {
    a.layers = [{ binding: bind('BED-RAIN'), weather: 'rain' }];
    a.reactions.arena = {
      first: [bind('ARENA-TIDE'), bind('ARENA-SPLINTER',1.28,.53), null],
      second: [bind('ARENA-RETURN'), bind('ARENA-SPLINTER',.91,.64), null],
      finisher: [bind('ARENA-BREAK'), bind('ARENA-SPLINTER',.76,.87), bind('ARENA-THUNDER',1.36,.36)],
      ultimate: [bind('ARENA-OVERLOAD'), bind('ARENA-ARC'), bind('ARENA-THUNDER')],
    };
  }
  const ids = new Set();
  function refs(item) {
    if (!item || typeof item !== 'object') return;
    if (typeof item.cue === 'string') ids.add(item.cue);
    else Object.values(item).forEach(refs);
  }
  refs(a);
  a.cues.push(...Object.values(mix).filter(q => ids.has(q.id)));
  return a;
}

// Rewrite just the audio object, preserving independently authored scene layout.
export function rewriteSceneAudio(check) {
  for (const [path, profile] of Object.entries(sceneAudioProfile)) {
    const file = from(path), s = fs.readFileSync(file, 'utf8');
    const m = /^( +)"audio": \{/m.exec(s);
    if (!m) throw Error('Missing RunRules.audio: ' + path);
    const begin = m.index + m[0].length - 1;
    const end = s.indexOf('\n' + m[1] + '}', begin) + m[1].length + 2;
    if (end <= begin) throw Error('Missing audio block end: ' + path);
    JSON.parse(s.slice(begin, end));
    const next = s.slice(0, begin) + JSON.stringify(gameplayAudio(profile), null, 2).replaceAll('\n', '\n' + m[1]) + s.slice(end);
    if (next === s) continue;
    if (check) throw Error('Outdated Play audio projection: ' + path);
    fs.writeFileSync(file, next);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  rewriteSceneAudio(process.argv.includes('--check'));
}
