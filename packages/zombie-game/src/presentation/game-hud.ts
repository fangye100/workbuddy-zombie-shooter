import { gameText as g, gameLanguage, setGameLanguage } from './game-language';
import type { RuntimeSession } from '@aether/zombie-game';
import { RunHud } from './run-hud';
import { ExpeditionHud, expeditionHint } from './expedition-hud';
import { CombatOverlay, type CombatActorPresentation, type CombatViewport, type WorldProjection } from './combat-overlay';
import { arenaCommand } from './game-controls';
import { arenaMoveName } from './vfx-planner';
import type { WeaponModelView } from './weapon-model';
import './game-hud.css';

/** Read-only projection of simulation state; interaction goes back through PlaySession. */
export function gameHudModel(runtime: RuntimeSession) {
  const player = runtime.player();
  const rooms = runtime.desc.rooms.filter(r => r.enabled);
  const current = player ? rooms.find(r => runtime.insideRoom(r,player)) : undefined;
  const cleared = runtime.clearedRooms();
  const run = runtime.expedition;
  const survival = runtime.survivalStatus();
  const action = run?.action(runtime.expeditionPosition, cleared);
  const canInteract = (!!current && runtime.interactionTarget() === current.nodeId) || !!action;
  const wave = [...runtime.sessionEvents].reverse().find(e => e.type === 'wave-start' && e.roomNodeId === current?.nodeId)?.wave;
  return {
    title: g(runtime.desc.sceneName),
    hp: player?.hp ?? 0, maxHp: player?.maxHp ?? 1, hit: (player?.hitFlash ?? 0) > 0,
    time: Math.floor(runtime.tick * runtime.fixedStep), enemies: survival?.alive ?? runtime.countNpc(),
    progress: survival ? `${survival.alive} / ${survival.limit}`
      : run ? `${run.completed(cleared)} / ${run.plan.objectives.length}` : `${cleared.length} / ${rooms.length}`,
    survival,
    room: run ? run.district(runtime.expeditionPosition)?.name ?? '城区边界' : g(current?.name ?? '前往下一个房间'),
    objective: survival ? (survival.wave ? '生存第 ' + survival.wave + ' 波' : '首波准备') + ' · ' + (survival.alive >= survival.limit
      ? '达到存活上限，击杀后继续补员' : survival.nextSec.toFixed(1) + ' 秒后补波')
      : run ? expeditionHint(runtime) : g(canInteract ? '按 E 交互，完成事件房'
      : current && cleared.includes(current.nodeId) ? '房间已完成 · 沿道路继续前进'
      : current?.clearRule === 'elite-dead' ? '击败精英目标' : wave ? `第 ${wave} 波 · 消灭敌人` : '探索并清理房间'),
    canInteract,
    outcome: runtime.outcome,
  };
}

interface GameHudActions {
  interact(): void;
  retry(): void | Promise<void>;
  next(): Promise<'navigating' | 'complete' | 'blocked'>;
  stop(): void;
  resume(): void;
  pause(): void;
  toggleTouch(): boolean;
  usingTouch(): boolean;
  audioControl?: HTMLElement;
  enableAudio?: () => void;
  settlement?: HTMLElement;
  weaponModels?: () => WeaponModelView;
}

type HudOverlay = '' | 'pause' | 'result' | 'choice' | 'route' | 'map';

function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function setAttribute(element: HTMLElement, name: string, value: string): void {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

export class GameHud {
  private readonly runHud = new RunHud();
  private readonly expedition: ExpeditionHud;
  private readonly feedback: CombatOverlay | null;
  private readonly root = document.createElement('section');
  private readonly status = document.createElement('div');
  private readonly title = document.createElement('strong');
  private readonly health = document.createElement('progress');
  private readonly healthText = document.createElement('b');
  private readonly radar = document.createElement('canvas');
  private readonly stats = document.createElement('span');
  private readonly objective = document.createElement('p');
  private readonly dialog = document.createElement('section');
  private readonly dialogTitle = document.createElement('strong');
  private readonly result = document.createElement('div');
  private readonly interact = document.createElement('button');
  private readonly next = document.createElement('button');
  private readonly retry = document.createElement('button');
  private readonly resume = document.createElement('button');
  private readonly stopButton = document.createElement('button');
  private readonly help = document.createElement('small');
  private readonly toolbar = document.createElement('nav');
  private readonly settings = document.createElement('details');
  private readonly settingsLabel = document.createElement('summary');
  private readonly pause = document.createElement('button');
  private readonly language = document.createElement('button');
  private readonly debug = document.createElement('button');
  private readonly view = document.createElement('button');
  private readonly touch = document.createElement('button');
  private readonly skills = document.createElement('section');
  private readonly skillSummary = document.createElement('strong');
  private readonly skillCharge = document.createElement('progress');
  private readonly skillButtons: readonly HTMLButtonElement[];
  private skillRuntime: RuntimeSession | null = null;
  private gameView = new URLSearchParams(location.search).has('game') || matchMedia('(pointer: coarse)').matches;
  private overlay: HudOverlay = '';
  private stamp = '';
  private nextBusy = false;
  private campaignComplete = false;
  private currentRun = -1;

  constructor(private readonly actions: GameHudActions, project?: WorldProjection) {
    this.expedition = new ExpeditionHud(open => open ? actions.pause() : actions.resume());
    this.feedback = project ? new CombatOverlay(project, actions.weaponModels) : null;
    this.root.className = 'game-hud';
    this.root.hidden = true;
    this.interact.onclick = actions.interact;
    this.resume.onclick = actions.resume;
    this.pause.onclick = actions.pause;
    this.pause.setAttribute('aria-keyshortcuts', 'Space');
    this.stopButton.onclick = actions.stop;
    this.retry.onclick = () => {
      this.retry.disabled = true;
      void Promise.resolve(actions.retry()).finally(() => { this.retry.disabled = false; });
    };
    this.next.onclick = () => {
      this.nextBusy = this.next.disabled = true;
      void actions.next().then(result => { this.campaignComplete = result === 'complete'; })
        .finally(() => { this.nextBusy = false; this.next.disabled = this.campaignComplete; });
    };
    this.language.onclick = () => setGameLanguage(gameLanguage() === 'zh' ? 'en' : 'zh');
    this.debug.onclick = () => { if (this.feedback) this.feedback.debugRanges = !this.feedback.debugRanges; };
    this.view.onclick = () => { this.gameView = !this.gameView; this.settings.open = false; };
    this.touch.onclick = () => { actions.toggleTouch(); this.settings.open = false; };

    const life = document.createElement('div');
    life.className = 'hud-life';
    this.healthText.className = 'hud-health-value';
    life.append(this.title, this.health, this.healthText);
    this.stats.className = 'hud-wave';
    const prompt = document.createElement('div');
    prompt.className = 'hud-objective';
    prompt.append(this.objective, this.interact);
    this.status.className = 'hud-status';
    this.status.append(life, this.stats, prompt, this.expedition.root);

    this.radar.className = 'hud-radar';
    this.radar.width = this.radar.height = 180;
    this.settings.className = 'game-settings';
    this.settingsLabel.onclick = () => actions.enableAudio?.();
    const options = document.createElement('div');
    options.className = 'game-settings-panel';
    this.help.className = 'hud-help';
    options.append(this.language, this.touch, this.view, this.debug);
    if (actions.audioControl) options.append(actions.audioControl);
    options.append(this.help);
    this.settings.append(this.settingsLabel, options);
    this.settings.ontoggle = () => {
      if (!this.settings.open && actions.audioControl instanceof HTMLDetailsElement) actions.audioControl.open = false;
    };
    for (const drawer of [this.runHud.equipment, this.runHud.supply, this.settings]) drawer.setAttribute('name', 'game-tools');
    this.toolbar.className = 'game-toolbar';
    this.toolbar.append(this.runHud.equipment, this.runHud.supply, this.pause, this.settings);
    const tools = document.createElement('div');
    tools.className = 'hud-tools';
    tools.append(this.radar, this.toolbar);

    this.dialog.className = 'hud-dialog';
    this.dialog.hidden = true;
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-labelledby', 'hud-dialog-title');
    this.dialogTitle.id = this.dialogTitle.className = 'hud-dialog-title';
    this.dialogTitle.tabIndex = -1;
    this.result.className = 'hud-result';
    this.result.append(this.retry, this.next, this.stopButton);
    this.resume.className = 'hud-resume';
    this.dialog.append(this.dialogTitle);
    if (actions.settlement) this.dialog.append(actions.settlement);
    this.dialog.append(this.resume, this.result);
    this.skills.className = 'arena-skills';
    this.skills.hidden = true;
    this.skills.setAttribute('aria-label', '潮闸技能');
    this.skillCharge.max = 100;
    this.skillCharge.setAttribute('aria-label', '雷暴过载能量');
    const skillControls = document.createElement('div');
    const skillBindings = [['combo', 'Q'], ['ultimate', 'F'], ['focus', 'T'], ['demo', 'G']] as const;
    this.skillButtons = skillBindings.map(([command, key]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-keyshortcuts', key);
      button.onclick = () => { if (this.skillRuntime) arenaCommand(this.skillRuntime, command); };
      skillControls.append(button);
      return button;
    });
    this.skills.append(this.skillSummary, this.skillCharge, skillControls);
    this.root.append(this.status, tools, this.runHud.notice, this.runHud.root, this.skills, this.dialog);
    document.getElementById('center')!.append(this.root);

    document.addEventListener('pointerdown', event => {
      if (this.root.hidden || !(event.target instanceof Element)) return;
      if (!(event.target instanceof HTMLCanvasElement) && !event.target.closest('.game-touch-controls')) return;
      const drawer = this.openDrawer();
      if (!drawer || drawer.contains(event.target)) return;
      drawer.open = false;
      // 用战斗区收起菜单时，消耗这次按下，避免同时开火。
      event.preventDefault();
      event.stopPropagation();
    }, true);
    document.addEventListener('click', event => {
      if (this.root.hidden || !(event.target instanceof Node)) return;
      const drawer = this.openDrawer();
      // 可操作目标收到 click 后再收起，避免指针按下和抬起之间的重排移走目标。
      if (drawer && !drawer.contains(event.target)) drawer.open = false;
    });
    document.addEventListener('keydown', event => {
      if (this.root.hidden || event.key !== 'Escape') return;
      const drawer = this.openDrawer();
      if (drawer) {
        const inner = drawer.querySelector<HTMLDetailsElement>('details[open]');
        const closing = inner ?? drawer;
        closing.open = false;
        closing.querySelector('summary')?.focus({ preventScroll: true });
      } else if (this.expedition.dismissMap()) this.actions.resume();
      else return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
  }

  private openDrawer(): HTMLDetailsElement | undefined {
    return [this.runHud.equipment, this.runHud.supply, this.settings].find(d => d.open);
  }

  get blocksCombatInput(): boolean { return this.overlay !== ''; }

  private showOverlay(overlay: HudOverlay): void {
    if (overlay === this.overlay) return;
    this.openDrawer()?.removeAttribute('open');
    this.overlay = overlay;
    this.root.dataset.overlay = overlay;
    this.dialog.hidden = overlay !== 'pause' && overlay !== 'result';
    this.resume.hidden = overlay !== 'pause';
    this.result.hidden = overlay !== 'result';
    if (!this.dialog.hidden) {
      // 暂停时可安全查阅装备、使用所在补给站。结算时把重试和下一层排在这些工具前。
      const anchor = overlay === 'pause' ? this.resume : null;
      for (const drawer of [this.runHud.supply, this.runHud.equipment, this.settings]) this.dialog.insertBefore(drawer, anchor);
    } else if (this.settings.parentElement !== this.toolbar) {
      this.toolbar.replaceChildren(this.runHud.equipment, this.runHud.supply, this.pause, this.settings);
    }
    if (overlay === 'result') this.dialog.insertBefore(this.expedition.root, this.resume);
    else if (overlay === 'map' || overlay === 'route') this.root.append(this.expedition.root);
    else if (this.expedition.root.parentElement !== this.status) this.status.append(this.expedition.root);
    if (!this.dialog.hidden && (this.gameView || this.root.contains(document.activeElement))) {
      this.dialogTitle.focus({ preventScroll: true });
    }
  }

  update(runtime: RuntimeSession | null, paused: boolean, credited = false, observing = false, climate?: { hour: number; rain: number } | null): void {
    document.body.classList.toggle('game-view', !!runtime && this.gameView);
    if (this.root.hidden !== !runtime) this.root.hidden = !runtime;
    const choosing = !!runtime?.progress?.choosing && runtime.outcome !== 'game-over';
    const terminal = !!runtime && runtime.outcome !== 'running';
    if (!paused) this.expedition.dismissMap(); // 从编辑器恢复播放也会结束读图。
    this.expedition.update(runtime, credited, (paused && !this.expedition.mapOpen) || observing || choosing);
    let overlay: HudOverlay = '';
    if (choosing) overlay = 'choice';
    else if (terminal) overlay = 'result';
    else if (this.expedition.mapOpen) overlay = 'map';
    else if (runtime && paused && !observing) overlay = 'pause';
    else if (runtime?.expedition && !runtime.expedition.mode && !paused) overlay = 'route';
    this.showOverlay(overlay);
    this.runHud.update(runtime?.expedition && !runtime.expedition.mode ? null : runtime, paused || observing || !!overlay);
    const arena = runtime?.arena;
    this.root.classList.toggle('arena-hud', !!arena);
    if (this.radar.hidden !== !!arena) this.radar.hidden = !!arena;
    const hideSkills = !arena || !!overlay || observing;
    if (this.skills.hidden !== hideSkills) this.skills.hidden = hideSkills;
    this.skillRuntime = hideSkills ? null : runtime;
    if (arena && !hideSkills) {
      const last = arena.casts.at(-1), age = last ? (runtime!.tick - last.tick) * runtime!.fixedStep : Infinity;
      const text = last && age < 1.5 ? arenaMoveName[last.move] + (last.hits ? ' · 命中 ' + last.hits : '')
        : arena.auto ? '自动演示 · 操作即可接管' : '手动战斗 · 续按 Q 接下一式';
      const reward = arena.lastTalent;
      const showingReward = reward && (runtime!.tick - reward.tick) * runtime!.fixedStep < 1.85;
      const summary = showingReward ? `已强化 · ${reward.name} ×${reward.stacks}` : arena.timeScale < 1 ? '绝杀慢镜 · ' + text : text;
      setText(this.skillSummary, summary);
      if (this.skillCharge.value !== arena.energy) this.skillCharge.value = arena.energy;
      setAttribute(this.skills, 'data-slow', String(arena.timeScale < 1));
      const labels = ['Q  ' + (['潮刃', '回潮', '碎闸'][arena.comboLevel] ?? '潮刃'), 'F  雷暴过载', 'T  凝时', arena.auto ? 'G  接管' : 'G  自动'];
      for (let i = 0; i < this.skillButtons.length; i++) {
        const button = this.skillButtons[i]!;
        setText(button, labels[i]!);
        const disabled = (i === 1 && !arena.ultimateReady) || (i === 2 && !arena.focusReady);
        if (button.disabled !== disabled) button.disabled = disabled;
      }
    }
    if (!runtime) {
      this.openDrawer()?.removeAttribute('open');
      this.stamp = '';
      this.currentRun = -1;
      return;
    }
    if (this.currentRun !== runtime.runId) {
      this.openDrawer()?.removeAttribute('open');
      this.currentRun = runtime.runId;
      this.campaignComplete = false;
    }
    if (!arena) this.drawRadar(runtime);
    const m = gameHudModel(runtime);
    const touch = this.actions.usingTouch();
    // 满员期间下一波计时仍会推进，界面只需跟随实际显示的目标、人数和整秒时钟。
    const { survival, ...display } = m;
    const weather = climate && arena ? (climate.rain > .66 ? '暴雨' : climate.rain > .27 ? '阵雨' : '云隙') + '  ' + String(Math.floor(climate.hour)).padStart(2, '0') + ':00' : '';
    const stamp = JSON.stringify([display, !!survival, paused, overlay, gameLanguage(), touch, this.gameView, this.feedback?.debugRanges, this.campaignComplete, weather]);
    if (this.stamp === stamp) return;
    this.stamp = stamp;
    setAttribute(this.root, 'aria-label', g('游戏状态'));
    this.root.classList.toggle('hit', m.hit);
    setAttribute(this.title, 'title', m.title);
    setText(this.title, m.title);
    if (this.health.getAttribute('max') !== String(m.maxHp)) this.health.max = m.maxHp;
    const health = Math.max(0, m.hp);
    if (this.health.getAttribute('value') !== String(health)) this.health.value = health;
    setAttribute(this.health, 'aria-label', g('生命值'));
    const healthText = Math.ceil(m.hp) + ' / ' + m.maxHp;
    setText(this.healthText, healthText);
    setAttribute(this.health, 'aria-valuetext', healthText);
    setAttribute(this.radar, 'aria-label', g('附近敌人雷达 · 范围 20 米'));
    const clock = Math.floor(m.time / 60) + ':' + String(m.time % 60).padStart(2, '0');
    const counts = m.survival ? `存活敌人 ${m.progress}` : `敌人 ${m.enemies} · ${runtime.expedition ? '目标' : '房间'} ${m.progress}`;
    setText(this.stats, g(counts) + ' · ' + clock);
    setText(this.objective, arena ? '海闸 00  /  ' + (weather || '尸潮来袭') : g(m.survival ? m.objective : m.room + ' · ' + m.objective));
    setText(this.interact, g('交互 E'));
    const hideInteract = !m.canInteract || terminal || !!overlay;
    if (this.interact.hidden !== hideInteract) this.interact.hidden = hideInteract;
    if (this.interact.disabled !== paused) this.interact.disabled = paused;
    setText(this.settingsLabel, g('菜单'));
    setText(this.language, gameLanguage() === 'zh' ? 'EN' : '中文');
    setAttribute(this.language, 'aria-label', gameLanguage() === 'zh' ? 'Switch game to English' : '切换游戏为中文');
    if (this.pause.disabled !== terminal) this.pause.disabled = terminal;
    this.pause.onclick = paused ? this.actions.resume : this.actions.pause;
    setText(this.pause, g(paused ? '继续' : '暂停'));
    setText(this.touch, g(touch ? '键鼠' : '触控'));
    setText(this.view, g(this.gameView ? '编辑器视图' : '游戏视图'));
    setText(this.debug, g('调试范围'));
    setAttribute(this.debug, 'aria-pressed', String(this.feedback?.debugRanges ?? false));
    setText(this.help, arena ? 'WASD 移动 · 左键或 J 射击 · Q 连招 · F 大招 · T 慢镜 · G 自动/接管 · 空格 暂停'
      : g(touch ? '左摇杆移动 · 右摇杆瞄准射击 · 点击按钮换弹与交互' : 'WASD / 方向键移动 · 鼠标瞄准 · 左键射击 · R 换弹 · 1–7 换武器 · E 交互 · 空格暂停'));
    setText(this.dialogTitle, g(m.outcome === 'game-over' ? '本局结束 · 再试一次' : m.outcome === 'floor-clear'
      ? runtime.expedition ? '撤离成功' : '本层通关！' : '已暂停'));
    setText(this.retry, g('再来一局'));
    setText(this.resume, g('准备好了 · 继续战斗'));
    setText(this.stopButton, g('返回编辑'));
    setText(this.next, g(this.campaignComplete ? '全部楼层已完成' : '继续下一层'));
    const hideNext = !!runtime.expedition || m.outcome !== 'floor-clear';
    if (this.next.hidden !== hideNext) this.next.hidden = hideNext;
    const disableNext = this.nextBusy || this.campaignComplete || choosing;
    if (this.next.disabled !== disableNext) this.next.disabled = disableNext;
  }
  flushExpedition(runtime: RuntimeSession | null, credited: boolean): void { this.expedition.flush(runtime, credited); }
  updateFeedback(runtime: RuntimeSession | null, viewport?: CombatViewport, arenaOffset = 0, presented?: CombatActorPresentation): void {
    this.feedback?.update(runtime, viewport, arenaOffset, presented);
  }
  private drawRadar(runtime: RuntimeSession): void {
    const c=this.radar.getContext('2d'); if(!c)return;
    c.clearRect(0,0,180,180);c.fillStyle='#171327';c.beginPath();c.arc(90,90,85,0,Math.PI*2);c.fill();
    c.strokeStyle='#2bc4d650';c.lineWidth=1;
    for(const r of [30,60,83]){c.beginPath();c.arc(90,90,r,0,Math.PI*2);c.stroke();}
    c.beginPath();c.moveTo(7,90);c.lineTo(173,90);c.moveTo(90,7);c.lineTo(90,173);c.stroke();
    const player=runtime.player();if(!player)return;
    const table=runtime.table;c.fillStyle='#e8402a';
    for(let i=0;i<table.capacity;i++){
      if(!table.isAlive(i)||i===runtime.playerEntityId)continue;
      const x=(table.posX[i]!-player.x)*4,z=(table.posZ[i]!-player.z)*4;
      if(x*x+z*z>80*80)continue;c.beginPath();c.arc(90+x,90+z,3.5,0,Math.PI*2);c.fill();
    }
    c.save();c.translate(90,90);c.rotate(player.yaw);c.fillStyle='#ffc531';c.beginPath();c.moveTo(8,0);c.lineTo(-5,-5);c.lineTo(-3,0);c.lineTo(-5,5);c.closePath();c.fill();c.restore();
  }
}
