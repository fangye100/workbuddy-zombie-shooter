import type { RuntimeSession } from '@aether/zombie-game';
import { gameLanguage, gameText as g, type GameLanguage } from './game-language';

/** 装备信息按需展开。切换提示只在模拟确认装备后触发一次。 */
export class RunHud {
  readonly root = document.createElement('section');
  readonly equipment = document.createElement('details');
  readonly supply = document.createElement('details');
  readonly notice = document.createElement('div');
  private readonly gearLabel = document.createElement('summary');
  private readonly supplyLabel = document.createElement('summary');
  private readonly noticeName = document.createElement('strong');
  private readonly noticeAmmo = document.createElement('small');
  private readonly info = document.createElement('div');
  private readonly choices = document.createElement('div');
  private readonly heal = document.createElement('button');
  private readonly buy = document.createElement('button');
  private readonly cancel = document.createElement('button');
  private readonly assist = document.createElement('button');
  private readonly reload = document.createElement('button');
  private readonly ammo = document.createElement('button');
  private readonly arsenal = document.createElement('select');
  private readonly weaponInfo = document.createElement('small');
  private readonly upgrade = document.createElement('button');
  private current: RuntimeSession | null = null;
  private runId = -1;
  private equipped = '';
  private language: GameLanguage | null = null;
  private noticeTimer: number | undefined;
  private offerStamp = '';

  constructor() {
    this.root.className = 'run-hud';
    this.root.hidden = true;
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-labelledby', 'run-choice-title');
    this.choices.className = 'talent-choices';
    this.cancel.onclick = () => this.current?.progress?.cancelShop();
    this.root.append(this.choices, this.cancel);

    this.equipment.className = 'run-equipment';
    this.equipment.hidden = true;
    const gear = document.createElement('div');
    gear.className = 'run-equipment-panel';
    this.arsenal.className = 'weapon-select';
    this.arsenal.onchange = () => {
      if (this.current?.equipWeapon(this.arsenal.value)) {
        this.equipment.open = false;
        this.gearLabel.focus({ preventScroll: true });
      } else if (this.current) this.arsenal.value = this.current.weapons.equippedId;
    };
    this.weaponInfo.className = 'weapon-info';
    this.upgrade.className = 'weapon-upgrade';
    this.upgrade.onclick = () => this.current?.upgradeWeapon();
    this.reload.className = 'run-ammo';
    this.reload.onclick = () => this.current?.reload();
    this.info.className = 'run-build-info';
    this.assist.className = 'run-assist';
    this.assist.onclick = () => { if (this.current) this.current.aimAssist = !this.current.aimAssist; };
    gear.append(this.arsenal, this.weaponInfo, this.reload, this.upgrade, this.info, this.assist);
    this.equipment.append(this.gearLabel, gear);
    this.equipment.ontoggle = () => { if (this.equipment.open && this.current?.progress) this.updateGear(this.current); };

    this.supply.className = 'run-supply';
    this.supply.hidden = true;
    const supplies = document.createElement('div');
    this.heal.onclick = () => this.current?.buyHeal();
    this.buy.onclick = () => this.current?.buyTalent();
    this.ammo.onclick = () => this.current?.buyAmmo();
    supplies.append(this.heal, this.buy, this.ammo);
    this.supply.append(this.supplyLabel, supplies);

    this.notice.className = 'weapon-notice';
    this.notice.hidden = true;
    this.notice.setAttribute('role', 'status');
    this.notice.setAttribute('aria-atomic', 'true');
    this.notice.append(this.noticeName, this.noticeAmmo);
  }

  private clearNotice(): void {
    window.clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    this.notice.hidden = true;
  }

  private showWeapon(runtime: RuntimeSession): void {
    const w = runtime.weapons;
    this.clearNotice();
    this.noticeName.textContent = gameLanguage() === 'zh' ? w.active.name : w.active.nameEn;
    this.noticeAmmo.textContent = w.active.ammo.reloadMode === 'none' ? g('近战') : g(`弹药 ${w.state.magazine} / ${w.state.reserve}`);
    this.notice.hidden = false;
    this.noticeTimer = window.setTimeout(() => this.clearNotice(), 1800);
  }

  update(runtime: RuntimeSession | null, blocked: boolean): void {
    const fresh = this.current !== runtime || this.runId !== (runtime?.runId ?? -1);
    const lang = gameLanguage();
    if ((fresh || blocked) && this.noticeTimer !== undefined) this.clearNotice();
    if (fresh) {
      this.equipment.open = false;
      this.supply.open = false;
      this.choices.replaceChildren();
      this.offerStamp = '';
    }
    this.current = runtime;
    this.runId = runtime?.runId ?? -1;
    const p = runtime?.progress;
    this.equipment.hidden = !p;
    const hideChoices = !p?.choosing || runtime?.outcome === 'game-over';
    if (this.root.hidden !== hideChoices) this.root.hidden = hideChoices;
    this.root.classList.toggle('choosing', !this.root.hidden);
    const hideSupply = !runtime?.atSupply;
    if (this.supply.hidden !== hideSupply) this.supply.hidden = hideSupply;
    if (this.supply.hidden) this.supply.open = false;
    if (!runtime) return;

    const w = runtime.weapons;
    if (!fresh && !blocked && this.equipped !== w.equippedId) {
      this.equipment.open = false;
      this.showWeapon(runtime);
    }
    this.equipped = w.equippedId;
    if (!p) return;
    if (fresh || lang !== this.language) {
      this.language = lang;
      this.gearLabel.textContent = g('装备');
      this.supplyLabel.textContent = g('补给站');
      this.cancel.textContent = g('取消购买');
      this.arsenal.setAttribute('aria-label', g('切换武器（1–7）'));
      this.arsenal.replaceChildren(...w.definitions.map((d, i) => new Option(`${i + 1} · ${lang === 'zh' ? d.name : d.nameEn}`, d.id)));
    }
    this.arsenal.value = w.animation.weaponId;
    this.arsenal.disabled = blocked || w.switching;
    if (this.equipment.open) this.updateGear(runtime);
    this.updateChoices(runtime);
    if (!this.supply.hidden) this.updateSupply(runtime);
  }

  private updateGear(runtime: RuntimeSession): void {
    const w = runtime.weapons, p = runtime.progress!;
    const damage = (w.active.damage * w.damageMultiplier).toFixed(0);
    const rate = (w.hasteMultiplier / w.active.cooldownSec).toFixed(1);
    this.weaponInfo.textContent = g(`Lv.${w.state.level} · 伤害 ${damage} · ${rate}次/秒 · 射程 ${w.active.rangeM}m`);
    const cost = w.upgradeCost;
    this.upgrade.textContent = g(cost === null ? '武器已满级' : `升级武器 · ${cost} 废料`);
    this.upgrade.disabled = this.arsenal.disabled || w.reloadRemaining > 0 || cost === null || p.scrap < cost;
    const talents = p.rules.talents.filter(t => p.stacks.has(t.id)).map(t => `${t.name} ×${p.stacks.get(t.id)}`);
    const build = talents.join(' · ') || '击杀敌人，解锁首个流派';
    const notice = talents.includes(p.notice) ? '' : p.notice;
    this.info.textContent = g([`废料 ${p.scrap} · 尸髓 ${p.essence} · 击杀 ${p.kills}`, build, notice].filter(Boolean).join('\n'));
    this.assist.textContent = g(`辅助瞄准：${runtime.aimAssist ? '开' : '关'} · 鼠标 / J 开火`);
    this.assist.setAttribute('aria-pressed', String(runtime.aimAssist));
    this.assist.disabled = runtime.outcome !== 'running';
    const melee = w.active.ammo.reloadMode === 'none';
    this.reload.textContent = g(w.switching ? '换装中…' : melee ? '近战 · 无需弹药' : w.reloadRemaining > 0
      ? `换弹中 ${w.reloadRemaining.toFixed(1)}s` : `弹药 ${p.magazine} / ${p.reserve} · 换弹 R`);
    this.reload.disabled = this.arsenal.disabled || melee || w.reloadRemaining > 0 || p.magazine >= w.capacity || p.reserve <= 0;
  }

  private updateChoices(runtime: RuntimeSession): void {
    const p = runtime.progress!;
    const hideCancel = !p.shopping || this.root.hidden;
    if (this.cancel.hidden !== hideCancel) this.cancel.hidden = hideCancel;
    if (this.root.hidden) {
      if (this.offerStamp) { this.choices.replaceChildren(); this.offerStamp = ''; }
      return;
    }
    const stamp = JSON.stringify([gameLanguage(), p.shopping, p.choices.map(t => [t.id, p.stacks.get(t.id)])]);
    if (stamp === this.offerStamp) return;
    this.offerStamp = stamp;
    const heading = document.createElement('strong');
    heading.id = 'run-choice-title';
    heading.textContent = g(p.shopping ? '补给站 · 选择购买的强化' : '选择强化 · 战斗已暂停');
    this.choices.replaceChildren(heading, ...p.choices.map(t => {
      const button = document.createElement('button');
      const title = document.createElement('strong');
      title.textContent = g(`${t.name} (${(p.stacks.get(t.id) ?? 0) + 1}/${t.maxStacks})`);
      const desc = document.createElement('span');
      desc.textContent = g(t.description);
      button.append(title, desc);
      button.onclick = () => { runtime.arena?.takeControl(); runtime.chooseTalent(t.id); };
      return button;
    }));
  }

  private updateSupply(runtime: RuntimeSession): void {
    const p = runtime.progress!;
    this.heal.textContent = g(`急救 +${p.rules.healAmount} HP · ${p.rules.healCost} 废料`);
    this.buy.textContent = g(`购买强化 · ${p.rules.talentCost} 废料`);
    this.ammo.textContent = g(`弹药 +${p.rules.weapon.ammoSupply} · ${p.rules.weapon.ammoCost} 废料`);
    this.ammo.disabled = p.scrap < p.rules.weapon.ammoCost || runtime.weapons.active.ammo.reloadMode === 'none';
    const player = runtime.player();
    this.heal.disabled = !player || player.hp >= player.maxHp || p.scrap < p.rules.healCost;
    this.buy.disabled = p.scrap < p.rules.talentCost || p.availableTalents.every(t => (p.stacks.get(t.id) ?? 0) >= t.maxStacks);
  }
}
