import {
  SceneGraph, rotateWorldMapUnit,
  type NodeId, type SceneDocument, type WorldMapComponent, type WorldMapPort,
} from '@aether/scene';
import { t } from '../i18n';
import './world-map-overview.css';

type Point = [number, number];
const sides = { N: [0, -.5], E: [.5, 0], S: [0, .5], W: [-.5, 0] } as const;

function portPoint(port: WorldMapPort): Point {
  const [dx, dz] = sides[port.side];
  return [port.x + .5 + dx, port.z + .5 + dz];
}

/** 图面坐标为世界 X/Z。每个城区的局部坐标从首格西北角起算，单位为格。 */
export function worldMapOverview(doc: SceneDocument, currentId: NodeId) {
  const current = doc.nodes.find(n => n.id === currentId)?.components.find(c => c.kind === 'WorldMap');
  if (!current) throw new Error('当前城区不存在');
  const graph = SceneGraph.fromDocument(doc);
  const districts = doc.nodes.flatMap(node => {
    const map = node.components.find(c => c.kind === 'WorldMap');
    if (!map || map.worldId !== current.worldId) return [];
    const m = graph.worldMatrix(node.id);
    const project = (x: number, z: number): Point => {
      const u = (x - .5) * map.cellSize, v = (z - .5) * map.cellSize;
      return [m[12]! + u * m[0]! + v * m[8]!, m[14]! + u * m[2]! + v * m[10]!];
    };
    const { width, height } = map.grid;
    const corners = [project(0, 0), project(width, 0), project(width, height), project(0, height)];
    const metres = (n: number) => Number(n.toFixed(2));
    const w = metres(width * map.cellSize * Math.hypot(m[0]!, m[2]!));
    const h = metres(height * map.cellSize * Math.hypot(m[8]!, m[10]!));
    return [{ id: node.id, name: node.name, map, project, corners, size: `${width} × ${height} · ${w} × ${h} m` }];
  });
  const byId = new Map(districts.map(d => [d.id, d]));
  const links = districts.flatMap(d => d.map.links.map(link => {
    const target = byId.get(link.target);
    if (!target) throw new Error(`找不到跨区连接目标 ${link.target}`);
    return { from: d.project(...portPoint(link.from)), to: target.project(...portPoint(link.to)) };
  }));
  return { worldId: current.worldId, districts, links };
}

/** 有碰撞盒的单元按原生格宽还原街道留空，包含多格码头内部的支路。 */
function drawStreets(ctx: CanvasRenderingContext2D, map: WorldMapComponent) {
  const units = new Map(map.grid.units.map(u => [u.id, u]));
  const street = '#b4cdd2', block = '#334744';
  for (const p of map.grid.placements) {
    const unit = units.get(p.unitId);
    if (!unit) continue;
    const shape = rotateWorldMapUnit(unit, p.rotation);
    ctx.save();
    ctx.translate(p.x + shape.width / 2, p.z + shape.height / 2);
    ctx.rotate(p.rotation * Math.PI / 2);
    ctx.fillStyle = unit.ports.length && unit.colliders.length ? street : block;
    ctx.fillRect(-unit.width / 2, -unit.height / 2, unit.width, unit.height);
    ctx.fillStyle = block;
    for (const { center, halfExtents } of unit.colliders) {
      const [x, , z] = center, [w, , h] = halfExtents;
      ctx.fillRect((x - w) / unit.cellSize, (z - h) / unit.cellSize, 2 * w / unit.cellSize, 2 * h / unit.cellSize);
    }
    if (!unit.colliders.length) {
      ctx.strokeStyle = street;
      ctx.lineWidth = .18;
      ctx.lineCap = 'round';
      for (const port of unit.ports) {
        const [x, z] = portPoint(port);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(x - unit.width / 2, z - unit.height / 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

export function openWorldMapOverview(doc: SceneDocument, currentId: NodeId, select: (id: NodeId) => void): void {
  const { worldId, districts, links } = worldMapOverview(doc, currentId);
  const dialog = document.createElement('dialog');
  dialog.className = 'wm-overview';
  dialog.setAttribute('aria-label', t('世界总览'));
  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.textContent = t('世界总览');
  const world = document.createElement('span');
  world.textContent = worldId;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = t('关闭');
  close.onclick = () => dialog.close();
  header.append(title, world, close);
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d')!;
  const list = document.createElement('nav');
  const choose = (id: NodeId) => {
    dialog.close();
    if (id !== currentId) select(id);
  };
  for (const district of districts) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = district.name;
    if (district.id === currentId) button.setAttribute('aria-current', 'true');
    const size = document.createElement('small');
    size.textContent = district.size;
    button.append(size);
    button.onclick = () => choose(district.id);
    list.append(button);
  }
  const legend = document.createElement('footer');
  for (const name of ['当前城区', '街道', '跨区连接']) {
    const item = document.createElement('span');
    item.textContent = t(name);
    legend.append(item);
  }
  dialog.append(header, canvas, list, legend);
  const corners = districts.flatMap(d => d.corners);
  const xs = corners.map(p => p[0]), zs = corners.map(p => p[1]);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...zs), bottom = Math.max(...zs);
  const hits = new Map<NodeId, Path2D>();
  function draw() {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const scale = Math.max(.000001, Math.min((width - 48) / (right - left || 1), (height - 56) / (bottom - top || 1)));
    const screen = ([x, z]: Point): Point => [
      width / 2 + (x - (left + right) / 2) * scale,
      height / 2 + (z - (top + bottom) / 2) * scale,
    ];
    hits.clear();
    for (const district of districts) {
      const path = new Path2D();
      for (const point of district.corners) path.lineTo(...screen(point));
      path.closePath();
      hits.set(district.id, path);
      ctx.fillStyle = '#24322f';
      ctx.fill(path);
      const [x, y] = screen(district.project(0, 0));
      const east = screen(district.project(1, 0)), south = screen(district.project(0, 1));
      ctx.save();
      ctx.clip(path);
      ctx.transform(east[0] - x, east[1] - y, south[0] - x, south[1] - y, x, y);
      drawStreets(ctx, district.map);
      ctx.restore();
      ctx.strokeStyle = district.id === currentId ? '#bce37c' : '#758983';
      ctx.lineWidth = district.id === currentId ? 3 : 1.5;
      ctx.stroke(path);
      const points = district.corners.map(screen);
      const span = Math.max(...points.map(p => p[0])) - Math.min(...points.map(p => p[0]));
      if (span >= 68) {
        const [cx, cy] = screen(district.project(district.map.grid.width / 2, district.map.grid.height / 2));
        ctx.font = '600 14px system-ui';
        ctx.textAlign = 'center';
        ctx.lineWidth = 5;
        ctx.strokeStyle = '#0d1819';
        ctx.strokeText(district.name, cx, cy + 5, span - 10);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(district.name, cx, cy + 5, span - 10);
      }
    }
    for (const link of links) {
      const a = screen(link.from), b = screen(link.to);
      ctx.beginPath();
      ctx.moveTo(...a);
      ctx.lineTo(...b);
      ctx.strokeStyle = '#061c20';
      ctx.lineWidth = 5;
      ctx.stroke();
      ctx.strokeStyle = '#58f2df';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      for (const point of [a, b]) {
        ctx.beginPath();
        ctx.arc(...point, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = '#58f2df';
        ctx.fill();
      }
    }
    ctx.fillStyle = '#b7c8c0';
    ctx.font = '13px system-ui';
    ctx.textAlign = 'left';
    ctx.fillText('↑ N', 12, 20);
  }
  canvas.onclick = event => {
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) * canvas.width / rect.width;
    const y = (event.clientY - rect.top) * canvas.height / rect.height;
    for (const [id, path] of [...hits].reverse()) {
      if (ctx.isPointInPath(path, x, y)) { choose(id); return; }
    }
  };
  const observer = new ResizeObserver(draw);
  dialog.addEventListener('close', () => {
    observer.disconnect();
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  observer.observe(canvas);
}
