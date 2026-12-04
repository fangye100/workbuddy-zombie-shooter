import { VFX_COMPOSITION_LIMITS as LIMIT, VFX_ENTRY_KEY, type VfxAsset, type VfxCompositionLayer } from '@aether/scene';
import { parseParticleNumber } from './particle-asset';
import type { ParticleFieldEdit } from './particle-curve-control';

export const spriteKeys = (asset: VfxAsset) => Object.keys(asset.effects).filter(key => asset.effects[key]!.kind === 'sprite');
export function firstFreeKey(taken: Iterable<string>, base: string): string {
  const keys = new Set(taken);
  base = base.slice(0,64);
  if (!keys.has(base)) return base;
  for (let i = 2;; i++) { const key = base.slice(0, 59) + '-' + i; if (!keys.has(key)) return key; }
}
export function newCompositionLayer(layers: readonly VfxCompositionLayer[], effectKey: string): VfxCompositionLayer {
  return {id:firstFreeKey(layers.map(l => l.id), 'layer'), effectKey, mode:'burst', burstCount:1, enabled:true, startSec:0};
}
export function addComposition(asset: VfxAsset, key: string, effectKey: string, from?: string): void {
  if (!VFX_ENTRY_KEY.test(key)) throw new Error('组合键需要以小写字母开头，只用小写字母、数字和连字符');
  if (Object.hasOwn(asset.effects,key) || Object.hasOwn(asset.compositions??{},key)) throw new Error('组合键已存在：' + key);
  (asset.compositions??={})[key] = from ? structuredClone(asset.compositions![from]!) : {layers:[newCompositionLayer([],effectKey)]};
}

type Input = Parameters<ParticleFieldEdit>[0];
export interface CompositionControlsPort {
  edit(input: Input, change:(asset: VfxAsset)=>void, restore?:()=>void): boolean;
  selectLayer(id: string): void;
  soloLayer(id: string): void;
  selectComposition(key: string): void;
  invalid(): boolean;
}

/** Mounts selectors and the editable layer; parameter panel still belongs to ParticleWorkspace. */
export function particleCompositionControls(host: HTMLElement, asset: VfxAsset, key: string, selected: string, solo: string,
  time: number, port: CompositionControlsPort): ((tickSec: number, asset: VfxAsset) => void) {
  host.replaceChildren();
  const div = (className: string) => {const el = document.createElement('div'); el.className = className; host.append(el); return el;};
  const buttons = div('pw-actions');
  const button = (parent: HTMLElement, text: string, action: (input: HTMLButtonElement)=>void, disabled=false) => {
    const b = document.createElement('button'); b.type='button'; b.textContent=text; b.disabled=disabled;
    b.onclick=()=>{if(!port.invalid())action(b);}; parent.append(b); return b;
  };
  const bind = (parent: HTMLElement, name: string, input: HTMLInputElement | HTMLSelectElement) => {
    const l = document.createElement('label'); l.append(name,input); input.setAttribute('aria-label',name); parent.append(l);
  };
  const combos=Object.keys(asset.compositions??{}), sprites=spriteKeys(asset), entries=[...Object.keys(asset.effects),...combos];
  const select=document.createElement('select');
  select.replaceChildren(new Option('单个 Sprite',''),...combos.map(k=>new Option(k,k))); select.value=key;
  select.onchange=()=>{if(port.invalid())select.value=key;else port.selectComposition(select.value);};
  bind(host,'组合预览',select);
  const name=document.createElement('input'); name.placeholder='例如 fire-burst'; name.maxLength=64;
  bind(host,'新组合键（可留空）',name);
  const create=(copy: boolean)=>{
    if(port.invalid())return;
    const next=name.value.trim() || firstFreeKey(entries,copy ? key.slice(0,59)+'-copy' : 'composition');
    if(port.edit(name,a=>addComposition(a,next,sprites[0]!,copy?key:undefined)))port.selectComposition(next);
  };
  // Editing the key after a rejected creation clears its error through the document gateway.
  name.oninput=()=>{if(name.hasAttribute('aria-invalid'))port.edit(name,()=>{});};
  button(buttons,'新建组合',()=>create(false),combos.length>=LIMIT.compositions);
  button(buttons,'复制组合',()=>create(true),!key || combos.length>=LIMIT.compositions);
  if(!key)return ()=>{};

  const {layers}=asset.compositions![key]!;
  const list=div('pw-combo-layers'), options=div('pw-combo-options'), layer=layers.find(l=>l.id===selected)??layers[0]!;
  const hint=document.createElement('p'); hint.textContent='组合以 CPU 模拟、WebGPU 绘制；持续单层最多 120 个/s、128 粒子。'; host.append(hint);
  const bars:{marker:HTMLElement;fill:HTMLElement;tail:HTMLElement;track:HTMLElement}[]=[];
  for(const [i,item] of layers.entries()){
    const b=button(list,(i+1)+' · '+item.effectKey+(item.enabled?'':'（停用）')+(item.id===solo?' · 独显':''),()=>port.selectLayer(item.id));
    b.setAttribute('aria-pressed',String(item.id===layer.id));
    const timeline=document.createElement('div'); timeline.className='pw-combo-track';
    const fill=document.createElement('span'); fill.className=item.enabled?'':'is-disabled';
    const tail=document.createElement('span'); tail.className='pw-combo-tail'+(item.enabled?'':' is-disabled');
    const marker=document.createElement('i'); bars.push({marker,fill,tail,track:timeline});
    timeline.setAttribute('role','img');
    timeline.append(tail,fill,marker); list.append(timeline);
  }
  const axis=document.createElement('p'); host.append(axis);
  const actions=div('pw-actions');
  const index=layers.indexOf(layer);
  const change=(input:Input, mut:(layers:VfxCompositionLayer[])=>void,restore?:()=>void)=>port.edit(input,a=>mut(a.compositions![key]!.layers),restore);
  const selectedChange=(input:Input, mut:(layer:VfxCompositionLayer)=>void,restore?:()=>void)=>change(input, rows=>mut(rows[index]!),restore);
  button(actions,'新增层',input=>{
    const next=newCompositionLayer(layers,layer.effectKey); if(change(input,rows=>rows.push(next)))port.selectLayer(next.id);
  },layers.length>=LIMIT.layers);
  button(actions,'复制层',input=>{
    const id=firstFreeKey(layers.map(l=>l.id),layer.id+'-copy');
    if(change(input,rows=>rows.splice(index+1,0,{...rows[index]!,id})))port.selectLayer(id);
  },layers.length>=LIMIT.layers);
  button(actions,'删除层',input=>{
    if(port.edit(input,a=>{const combo=a.compositions![key]!;combo.layers.splice(index,1);if(combo.mobile)delete combo.mobile[layer.id];}))
      port.selectLayer(layers[index===0?1:index-1]!.id);
  },layers.length<=1);
  for(const [label,offset] of [['上移层',-1],['下移层',1]] as const)button(actions,label,input=>{
    if(change(input,rows=>{[rows[index],rows[index+offset]]=[rows[index+offset]!,rows[index]!];}))port.selectLayer(layer.id);
  },!layers[index+offset]);
  button(actions,solo===layer.id?'取消独显':'独显所选层',()=>port.soloLayer(solo===layer.id?'':layer.id),!layer.enabled);
  const enabled=document.createElement('input'); enabled.type='checkbox'; enabled.checked=layer.enabled;
  enabled.onchange=()=>{if(selectedChange(enabled,l=>{l.enabled=enabled.checked;},()=>{enabled.checked=layer.enabled;}))port.selectLayer(layer.id);}; bind(options,'启用所选层',enabled);
  const effect=document.createElement('select'); effect.replaceChildren(...sprites.map(k=>new Option(k,k))); effect.value=layer.effectKey;
  effect.onchange=()=>{if(selectedChange(effect,l=>{l.effectKey=effect.value;},()=>{effect.value=layer.effectKey;}))port.selectLayer(layer.id);}; bind(options,'层引用 Sprite',effect);
  const mode=document.createElement('select'); mode.replaceChildren(new Option('一次 Burst','burst'),new Option('持续窗口','continuous')); mode.value=layer.mode;
  mode.onchange=()=>{
    if(port.edit(mode,a=>{
      const combo=a.compositions![key]!, current=combo.layers[index]!;
      const next={id:current.id,effectKey:current.effectKey,enabled:current.enabled,startSec:current.startSec,...(current.priority===undefined?{}:{priority:current.priority})};
      combo.layers[index]=mode.value==='burst'?{...next,mode:'burst',burstCount:1}:{...next,mode:'continuous',durationSec:1};
      if(combo.mobile?.[current.id])delete combo.mobile[current.id];
    },()=>{mode.value=layer.mode;}))port.selectLayer(layer.id);
  }; bind(options,'发射模式',mode);
  const num=(label:string,n:number,min:number,max:number,step:string, apply:(layer:VfxCompositionLayer,n:number)=>void)=>{
    const input=document.createElement('input'); input.type='number'; input.step=step; input.min=String(min); input.max=String(max); input.value=String(n);
    input.oninput=()=>selectedChange(input,l=>apply(l,parseParticleNumber(label,input.value))); bind(options,label,input);
  };
  num('开始延迟（s）',layer.startSec,0,LIMIT.delay,'any',(l,n)=>{l.startSec=n;});
  if(layer.mode==='continuous')num('持续窗口（s）',layer.durationSec,LIMIT.minDuration,LIMIT.duration,'any',(l,n)=>{if(l.mode==='continuous')l.durationSec=n;});
  else {
    num('Burst 数量',layer.burstCount,1,LIMIT.burst,'1',(l,n)=>{if(l.mode==='burst')l.burstCount=n;});
    num('Burst 圆锥半角（°）',layer.coneDeg??0,0,180,'any',(l,n)=>{if(l.mode==='burst'){if(n===0)delete l.coneDeg;else l.coneDeg=n;}});
  }
  num('层优先级',layer.priority??1,0,3,'1',(l,n)=>{l.priority=n;});
  let last:VfxAsset|undefined, limit=.1;
  const update=(sec:number,current:VfxAsset)=>{
    if(last!==current){
      last=current;const rows=current.compositions?.[key]?.layers??[];
      limit=Math.max(.1,...rows.map(l=>l.startSec+(l.mode==='continuous'?l.durationSec:0)+current.effects[l.effectKey]!.duration));
      const pct=(n:number)=>n/limit*100+'%';
      for(const [i,l] of rows.entries()){
        const bar=bars[i];if(!bar)continue;
        const duration=l.mode==='continuous'?l.durationSec:0;
        bar.fill.style.left=pct(l.startSec);bar.fill.style.width=pct(duration);
        bar.tail.style.left=pct(l.startSec+duration);bar.tail.style.width=pct(current.effects[l.effectKey]!.duration);
        bar.track.setAttribute('aria-label',l.effectKey+' · '+(duration?'持续 ':'突发 ')+l.startSec+' s'+(duration?' 至 '+(l.startSec+duration)+' s':''));
      }
      axis.textContent='0 s → '+limit.toFixed(2)+' s · 浅色为粒子尾迹窗口';
    }
    const left=Math.min(100,sec/limit*100)+'%'; for(const {marker} of bars)if(marker.style.left!==left)marker.style.left=left;
  };
  update(time,asset); return update;
}
