import { hexToRgb, rgbToHex } from '@aether/core';
import type { ComicSkyData, EnvironmentData } from '@aether/scene';

export interface ClimateFrame {
  hour: number;
  rain: number;
  wetness: number;
  sky: ComicSkyData | null;
  keyAzimuth: number;
  keyElevation: number;
  keyColor: string;
  sun: number;
  daylight: number;
  fillSkyColor: string;
  ambientColor: string;
  fogColor: string;
  fog: number;
  exposure: number;
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => { const x = Math.max(0, Math.min(1, t)); return x * x * (3 - 2 * x); };
const color = (a: string, b: string, t: number) => {
  const x = hexToRgb(a), y = hexToRgb(b);
  return rgbToHex(mix(x[0], y[0], t), mix(x[1], y[1], t), mix(x[2], y[2], t));
};

/** Solar and weather clocks are independent of gameplay time dilation. */
export function sampleClimate(env: EnvironmentData, seconds: number): ClimateFrame | null {
  const rule = env.climate;
  if (!rule) return null;
  const day = ((rule.startHour / 24 + seconds / rule.dayLengthSec) % 1 + 1) % 1;
  const weather = (seconds / rule.weatherPeriodSec + .10) * Math.PI * 2;
  const rain = mix(rule.rain[0], rule.rain[1], smooth(.5 + .5 * Math.sin(weather)));
  const wetness = mix(rule.rain[0], rule.rain[1], smooth(.5 + .5 * Math.sin(weather - .52)));
  const hourAngle = (day - .5) * Math.PI * 2, height = Math.cos(hourAngle);
  const daylight = smooth((height + .20) / .61), dusk = (1 - smooth(Math.abs(height) * 2.1)) * (1 - rain * .42);
  const keyElevation = Math.max(3, Math.asin(height * .89) * 180 / Math.PI);
  const keyAzimuth = 175 + hourAngle * 180 / Math.PI;
  const sunTint = color('#b6cefb', color(rule.sunTint ?? '#e6f7ff', '#ffad70', dusk), daylight);
  const horizon = color('#283653', color(env.sky?.horizon ?? '#9dceea', '#ee9e76', dusk * .65), daylight);
  const sky = env.sky;
  const az = keyAzimuth * Math.PI / 180, elevation = keyElevation * Math.PI / 180;
  return { hour: day * 24, rain, wetness, keyAzimuth, keyElevation, keyColor: sunTint, daylight,
    sun: mix(.22, 1.15, daylight) * (1 - rain * .42),
    fillSkyColor: color(rule.nightFill ?? '#7895db', env.hemisphere.sky, daylight),
    ambientColor: color(rule.nightFill ?? '#829bea', env.ambient.color, daylight),
    fogColor: color(rule.nightFill ? '#34474b' : '#303852', color(env.fog.color, '#87a0b5', rain * .55), daylight),
    fog: 1 + rain * 1.35, exposure: mix(rule.nightExposure ?? .85, 1.07, daylight),
    sky: sky ? { ...sky, zenith: color('#151e42', sky.zenith, daylight), horizon,
      ground: color('#182840', sky.ground, daylight), cloud: color('#425477', sky.cloud, daylight * (1 - rain * .42)),
      cloudCoverage: Math.min(.94, sky.cloudCoverage + rain * .41), sunColor: sunTint,
      sunSize: sky.sunSize * mix(.66, 1, daylight), textureMix: (sky.textureMix ?? 0) * daylight * (1 - rain),
      sunDirection: [Math.sin(az) * Math.cos(elevation), Math.sin(elevation), Math.cos(az) * Math.cos(elevation)],
    } : null,
  };
}
