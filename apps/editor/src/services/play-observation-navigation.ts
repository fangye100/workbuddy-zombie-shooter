/** Editor 临时 Play 观察输入；相机生命周期仍归 PlayCameraController。 */
import type { ViewCameraControl,ViewCameraState } from './play-camera';
const clamp=(v:number,a:number,b:number)=>Math.max(a,Math.min(b,v));
export const PLAY_OBSERVATION_TITLE='Play/Pause 观察：左拖环绕、右/中键平移、滚轮缩放；V 切换、Esc 返回游戏相机';
export function orbitViewCamera(s:ViewCameraState,dx:number,dy:number):ViewCameraState {
  return {...s,target:[...s.target],yaw:s.yaw-dx*.006,elevationDeg:clamp(s.elevationDeg+dy*.25,-89,89)};
}
export function panViewCamera(s:ViewCameraState,dx:number,dy:number,height:number,mapView=false):ViewCameraState {
  const el=s.elevationDeg*Math.PI/180,se=Math.sin(el),ce=Math.cos(el),sy=Math.sin(s.yaw),cy=Math.cos(s.yaw),scale=2*s.distance*Math.tan(Math.PI/8)/Math.max(1,height);
  if (mapView) {
    // 俯视时沿地面移动，避免跨区拖动累积高度。近水平视角改沿画面平移，避免除以接近零的俯角。
    const ground = Math.abs(se) >= .15;
    const depth = ground ? dy / se : se * dy;
    return { ...s, target: [
      s.target[0] + (-cy * dx - sy * depth) * scale,
      s.target[1] + (ground ? 0 : ce * dy * scale),
      s.target[2] + (sy * dx - cy * depth) * scale,
    ] };
  }
  return {...s,target:[clamp(s.target[0]+(-cy*dx-sy*se*dy)*scale,-120,120),clamp(s.target[1]+ce*dy*scale,.05,8),clamp(s.target[2]+(sy*dx-cy*se*dy)*scale,-120,120)]};
}
export function zoomViewCamera(s:ViewCameraState,factor:number,maxDistance=120):ViewCameraState {return {...s,target:[...s.target],distance:clamp(s.distance*factor,1.2,maxDistance)};}

export interface ObservationPorts {
  mapView?():boolean;
  zoomLimit?():number;
  playing():boolean; observing():boolean; setObservation(on:boolean):boolean;
  releaseGameInput():void; equip(index:number):void; changed():void;
  /** Pause创作handle窄声明；空白仍归观察导航。 */
  claimPointer?(event:PointerEvent):boolean;
  /** 编辑器叠层开启时，左键轻点交给拾取。拖动仍可操作观察相机。 */
  tapAction?(): ((clientX: number, clientY: number) => void) | null;
}
/** 捕获阶段独占导航事件，阻止既有游戏/编辑输入接收它们。Digits仍走原equip端口。 */
export class PlayObservationNavigation {
  private drag: {
    id: number; x: number; y: number; startX: number; startY: number; pan: boolean;
    tap: ((x: number, y: number) => void) | null;
  } | null = null;
  constructor(private canvas:HTMLCanvasElement,private button:HTMLButtonElement,private hint:HTMLElement,view:ViewCameraControl,private ports:ObservationPorts){
    button.onclick=()=>this.toggle(!ports.observing());
    const consume=(e:Event)=>{e.preventDefault();e.stopImmediatePropagation();};
    canvas.addEventListener('pointerdown', e => {
      const observing = ports.observing();
      const pan = e.button !== 0 || (observing && e.shiftKey);
      const tap = !pan && ports.playing() ? ports.tapAction?.() ?? null : null;
      if (!observing && !tap) return;
      consume(e);
      if (observing && ports.claimPointer?.(e)) return;
      if (this.drag) { this.drag.tap = null; return; }
      this.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, pan, tap };
      canvas.setPointerCapture(e.pointerId);
    }, true);
    canvas.addEventListener('pointermove', e => {
      const observing = ports.observing(), drag = this.drag;
      if (!observing && drag?.id !== e.pointerId) return;
      consume(e);
      if (observing && ports.claimPointer?.(e)) return;
      if (!drag || drag.id !== e.pointerId) return;
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 6) drag.tap = null;
      if (!observing) return;
      const state = view.get(), dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      view.set(drag.pan ? panViewCamera(state, dx, dy, canvas.clientHeight, ports.mapView?.()) : orbitViewCamera(state, dx, dy));
      drag.x = e.clientX; drag.y = e.clientY;
      ports.changed();
    }, true);
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) canvas.addEventListener(name, e => {
      const observing = ports.observing(), drag = this.drag;
      if (!observing && drag?.id !== e.pointerId) return;
      consume(e);
      if (observing && ports.claimPointer?.(e)) return;
      if (!drag || drag.id !== e.pointerId) return;
      this.release();
      if (name === 'pointerup' && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) <= 6) drag.tap?.(e.clientX, e.clientY);
    }, true);
    canvas.addEventListener('wheel',e=>{if(!ports.observing())return;consume(e);view.set(zoomViewCamera(view.get(),Math.exp(e.deltaY*.0012),ports.zoomLimit?.()));ports.changed();},{capture:true,passive:false});
    for(const name of ['dblclick','contextmenu'] as const)canvas.addEventListener(name,e=>{if(ports.observing())consume(e);},true);
    window.addEventListener('keydown',e=>{if(!ports.observing()||e.ctrlKey||e.metaKey||e.altKey||e.target instanceof HTMLElement&&(e.target.isContentEditable||['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName)))return;
      if(e.key==='Escape'||e.key.toLowerCase()==='v'){consume(e);if(!e.repeat)this.toggle(false);return;}
      if(/^[1-7]$/.test(e.key)){consume(e);if(!e.repeat)ports.equip(Number(e.key)-1);return;}
      if(['w','a','s','d','q','e','r','j','v','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)||['w','a','s','d','q','e','r','j','v'].includes(e.key.toLowerCase()))consume(e);
    },true);
    window.addEventListener('blur',()=>{this.release();ports.releaseGameInput();});
    document.addEventListener('visibilitychange',()=>{if(document.hidden){this.release();ports.releaseGameInput();}});
    this.sync();
  }
  toggle(on:boolean):void {this.release();this.ports.releaseGameInput();if(this.ports.setObservation(on)){this.sync();this.ports.changed();}}
  release():void {const d=this.drag;this.drag=null;if(d&&this.canvas.hasPointerCapture(d.id))this.canvas.releasePointerCapture(d.id);}
  sync():void {if(!this.ports.playing())this.release();const on=this.ports.observing();this.button.disabled=!this.ports.playing();this.button.textContent=on?'回游戏相机':'观察视角';this.button.title=PLAY_OBSERVATION_TITLE;this.button.classList.toggle('active',on);this.button.setAttribute('aria-pressed',String(on));this.hint.hidden=!on;this.canvas.style.cursor=on?'grab':'';}
}
