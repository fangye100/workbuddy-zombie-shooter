/** 零号潮闸地坪。所有笔触以场景米为单位，烘入一张覆盖全场的纹理。 */
import { pngRgba } from '../level/authored-glb.mjs';

const clamp = (x) => Math.max(0, Math.min(1, x));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const smooth = (lo, hi, x) => ease(clamp((x - lo) / (hi - lo)));

function hash(x, z, salt) {
  let h = Math.imul(x + 1619, 0x1b873593) ^ Math.imul(z + 31337, 0x85ebca6b) ^ salt;
  h = Math.imul(h ^ (h >>> 15), 0xc2b2ae35);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

function noise(x, z, salt) {
  const qx = x * .8 + z * .6, qz = z * .8 - x * .6;
  const ix = Math.floor(qx), iz = Math.floor(qz);
  const tx = ease(qx - ix), tz = ease(qz - iz);
  return lerp(lerp(hash(ix, iz, salt), hash(ix + 1, iz, salt), tx),
    lerp(hash(ix, iz + 1, salt), hash(ix + 1, iz + 1, salt), tx), tz);
}

// 点为 [x, z, 半宽]。不同次施工沿磨损方向铺回，折点和收口都不对齐。
function trace(points, feather) {
  const segments = points.slice(1).map(([bx, bz, bw], i) => {
    const [ax, az, aw] = points[i];
    const dx = bx - ax, dz = bz - az;
    return [ax, az, aw, dx, dz, bw - aw, 1 / (dx * dx + dz * dz)];
  });
  const xs = points.map(([x]) => x), zs = points.map((p) => p[1]);
  const pad = Math.max(...points.map((p) => p[2])) + feather + 1.5;
  const minX = Math.min(...xs) - pad, maxX = Math.max(...xs) + pad;
  const minZ = Math.min(...zs) - pad, maxZ = Math.max(...zs) + pad;
  return (x, z, chip = 0) => {
    if (x < minX || x > maxX || z < minZ || z > maxZ) return 0;
    let edge = Infinity;
    for (const [ax, az, aw, dx, dz, dw, inverse] of segments) {
      const px = x - ax, pz = z - az;
      const t = clamp((px * dx + pz * dz) * inverse);
      edge = Math.min(edge, Math.hypot(px - dx * t, pz - dz * t) - aw - dw * t);
    }
    return 1 - smooth(-feather, feather, edge + chip);
  };
}

const repairs = [
  // 西侧抢修带沿车辆转向展开。冷青侧有两次不同年代的回铺和一块较浅的骨料面。
  [trace([[-36.2, 12.6, .22], [-32.8, 10.7, 1.2], [-27.3, 7.3, 2.4], [-24.6, 3.5, 1.1],
    [-18.9, 2.1, .62], [-15.1, 2.8, .10]], .15), -18],
  [trace([[-26.7, 18.5, .22], [-23.1, 16.5, 1.2], [-19.8, 13.6, 1.52], [-15.7, 12.5, .91],
    [-12.6, 13.6, .37]], .18), 14],
  [trace([[-21.9, -16.1, .16], [-20.1, -13, 1.8], [-19.1, -8.9, 1.12], [-16.1, -6.7, .42]], .14), -15],
  [trace([[14.1, -7.8, .25], [16.1, -4.4, 1.95], [20.3, -5.5, 2.35],
    [24.7, -3.1, 1.05], [28.1, -.9, .45]], .21), -17],
  [trace([[19.8, -.2, .25], [21.6, 2.5, .78], [20.5, 5.7, 1.2], [24.7, 8.4, .13]], .17), 10],
  [trace([[29.8, 21.8, .13], [27.2, 18.4, 1.14], [24.7, 16.8, 2.2], [22.3, 13.7, 1.63],
    [18, 12.9, .68], [14.8, 10.6, .14]], .15), -22],
  [trace([[9.4, 18.5, .22], [7, 19.8, 1.15], [2.9, 21.3, 1.67], [.1, 24.7, .5],
    [-2.1, 26, .19]], .16), 9],
];

// 断裂集中在接缝、重车转弯和旧补丁缩陷处。分枝各自收尖，中央净区不穿越长裂缝。
const fractures = [
  trace([[-31.2, 10.7, .22], [-28.3, 10.2, .28], [-26.7, 8.6, .25], [-23.6, 7.9, .20],
    [-22.2, 7.2, .16], [-20.8, 5.2, .055]], .075),
  trace([[-26.7, 8.6, .16], [-25.8, 10.2, .10], [-23.6, 10.8, .042]], .055),
  trace([[-23.6, 7.9, .14], [-21.9, 8.8, .10], [-19.8, 8.3, .037]], .055),
  trace([[-16.8, -18.0, .21], [-16.7, -15.7, .18], [-17.4, -14.1, .14],
    [-16.6, -12.4, .11], [-16.1, -10.8, .04]], .065),
  trace([[-17.4, -14.1, .135], [-18.9, -14.4, .10], [-19.6, -13.5, .043]], .055),
  trace([[22.7, -8.5, .06], [21.4, -6.1, .19], [22.1, -4.5, .24], [20, -2.3, .19],
    [20.2, -.5, .14], [18, 1.1, .06]], .076),
  trace([[22.1, -4.5, .15], [23, -3.3, .115], [26.1, -2.4, .06]], .063),
  trace([[20.2, -.5, .12], [21.6, .7, .13], [21.2, 1.6, .09], [22.3, 3.2, .045]], .058),
  trace([[25.9, 19.9, .065], [25.1, 17.4, .19], [23.5, 15.3, .25], [20.2, 14.5, .18],
    [19, 13.1, .14], [17.3, 12.8, .07]], .065),
  trace([[23.5, 15.3, .18], [24.3, 13.7, .11], [24.3, 12.2, .045]], .057),
];

// 旧黄线沿两侧检修通道。修补切开车道线，遗留短段、双线转角及闸渠水口警告。
const markings = [
  trace([[-24.05, -14.1, .08], [-23.8, -10.6, .19], [-23.5, -6.5, .16]], .072),
  trace([[-23.42, -3.4, .17], [-23.16, 1.4, .155], [-22.81, 6.85, .13]], .074),
  trace([[-22.53, 12.2, .13], [-22.42, 14.6, .13], [-20.1, 17.7, .16], [-17.2, 18.55, .09]], .074),
  trace([[23.75, -13.4, .16], [23.2, -11.9, .145], [22.5, -7.35, .16]], .075),
  trace([[22.08, -4.55, .15], [21.77, -.95, .155], [21.73, 5.6, .135]], .073),
  trace([[21.54, 8.35, .16], [21.68, 11.6, .15], [24.9, 15.6, .11]], .074),
  trace([[23.05, 8.9, .075], [23.12, 11.05, .13], [26.15, 14.47, .12], [28.3, 15.9, .07]], .076),
  trace([[24.9, 17.4, .09], [26.7, 19.9, .15], [28.4, 20.8, .10]], .074),
  trace([[-14.8, -17.1, .145], [-13.6, -17.1, .15], [-11.2, -17.05, .11]], .068),
  trace([[10.55, -17.05, .09], [11.85, -17.06, .15], [14.8, -17.04, .145]], .068),
];

const westRunoff = trace([[-14.7, -19.05, .81], [-15.05, -16.7, 1.10], [-16.2, -13.5, .88],
  [-17.8, -11.6, 1.15], [-20.0, -11.4, .53], [-21.1, -10.2, .12]], .70);
const eastRunoff = trace([[14.55, -19.0, .80], [15, -16.65, 1.1], [16.15, -14.7, .84],
  [17.36, -10.9, 1.35], [19.4, -9.6, .83], [20.3, -7.25, .13]], .72);
const runoffSpread = trace([[16.4, -14.4, 2.1], [19.7, -12.5, 3.15], [23.9, -10.6, 1.9],
  [26.4, -8.1, 1.25], [30.5, -7.15, .25]], 1.05);
const rightRuts = trace([[19.3, 24.5, .19], [20.1, 20.6, 1.22], [17.4, 16.9, 1.65],
  [14.75, 14.4, .77], [13.1, 11.1, .14]], .95);
const leftRuts = trace([[-27.2, 16.7, .34], [-26.6, 13.5, 1.35], [-24.1, 9.9, .96],
  [-21.7, 8.4, .36]], .76);
const gateCenters = [-9.05, 0, 9.05];

function poolLight(x, z, cx, cz, dx, dz, width, length) {
  const across = ((x - cx) * dz - (z - cz) * dx) / width;
  const along = ((x - cx) * dx + (z - cz) * dz) / length;
  return Math.exp(-across * across - along * along);
}

export function stormgateDeckTexture() {
  const dimension = 1024;
  return pngRgba(dimension, dimension, (i, j) => {
    const x = (i + .5) * 128 / dimension - 64, z = (j + .5) * 128 / dimension - 64;
    const broad = noise(x * .075, z * .075, 42);
    const warp = noise(x * .29, z * .34, 119) - .5;
    const aggregate = noise(x * 2.4 + warp, z * 2.8 - warp, 740) - .5;
    const chip = warp * .84 + aggregate * .29;
    const grains = (hash(i, j, 57) - .5) * 3.2;
    const quiet = (1 - smooth(6.5, 14.5, Math.abs(x - z * .1)))
      * smooth(-16, -5, z) * (1 - smooth(12, 23, z));

    // 三个闸口流入一片北渠。渠尾按各处冲刷深度起伏，泡沫沿水口扩散。
    const mouth = -17.72 + (noise(x * .32, .2, 72) - .5) * .55 + warp * .24;
    const inlet = (1 - smooth(15.05, 15.36, Math.abs(x))) * smooth(-24.8, -24.45, z);
    const basin = inlet * (1 - smooth(-.16, .11, z - mouth));
    const drains = Math.max(westRunoff(x, z, chip), eastRunoff(x, z, chip));
    const water = Math.max(basin, smooth(.57, .96, drains) * .83);
    const fall = clamp((z + 21) / 3.8);
    let spill = 0;
    if (basin > 0) {
      const width = .62 + fall * 1.64;
      for (const gap of gateCenters) {
        spill = Math.max(spill, 1 - smooth(.3, width, Math.abs(x - gap - warp * .65)));
      }
      spill *= 1 - fall * .7;
    }
    const foam = Math.max(inlet * (1 - smooth(.13, .46, Math.abs(z - mouth + .12)))
      * smooth(.22, .81, broad + warp), spill * smooth(-21.2, -20.4, z) * smooth(.25, .85, broad + warp));
    const minerals = clamp(inlet * smooth(-.15, .16, z - mouth) * (1 - smooth(.22, .83, z - mouth + chip))
      + runoffSpread(x, z, chip) * smooth(.16, .75, broad + warp) * .61
      + drains * (1 - water) * .37);
    const tires = Math.max(leftRuts(x, z, chip) * .8, rightRuts(x, z, chip));

    let repair = 0;
    let repairCover = 0;
    for (const [coverage, tone] of repairs) {
      const fill = coverage(x, z, chip);
      repair = lerp(repair, tone * (.74 + broad * .53) + aggregate * 5, fill);
      repairCover = Math.max(repairCover, fill);
    }
    let fracture = 0;
    for (const crack of fractures) fracture = Math.max(fracture, crack(x, z, chip * .34));
    let paint = 0;
    for (const mark of markings) paint = Math.max(paint, mark(x, z, chip * .22));
    paint *= smooth(.18, .62, broad * .6 + warp * .52 + .23) * (1 - repairCover * .83)
      * (1 - fracture * .74) * (1 - drains * .76) * (1 - smooth(.29, .48, aggregate) * .83);

    // 暖色来自两侧检修灯的落区，低对比中心保持通路和巡卫剪影。
    const copper = (poolLight(x, z, -13.1, -2, .78, .63, 4.9, 12.6) * .87
      + poolLight(x, z, 16.0, 14.2, .89, -.46, 4.3, 8.6) * .71
      + poolLight(x, z, -25.4, 16.8, .69, .72, 4.6, 6.3) * .42)
      * (.89 + broad * .20) * (1 - quiet * .12);
    const tideLoss = smooth(23, 29, -z) + smooth(34, 43, Math.abs(x)) * .7;
    const tone = ((broad - .5) * 15 + warp * 4.8 + aggregate * 3.2 + grains) * (1 - quiet * .69)
      + (repair - fracture * 24 - tires * 10) * (1 - quiet * .32) - 9 * tideLoss + 4 * quiet;
    const depth = smooth(-24.1, -17.7, z);
    const wetness = clamp(.29 + broad * .29 + warp * .105 + tires * .22 + drains * .23 + minerals * .10
      - paint * .09 - quiet * .065);

    return [
      lerp(53 + tone + copper * 59 + paint * 68 + minerals * 18, 20 + depth * 8 + foam * 25, water),
      lerp(76 + tone + copper * 30 + paint * 48 + minerals * 27, 62 + depth * 20 + foam * 43, water),
      lerp(92 + tone + copper * 5 + paint * 15 + minerals * 21, 87 + depth * 26 + foam * 46, water),
      lerp(lerp(62, 242, wetness), 236, water),
    ];
  });
}
