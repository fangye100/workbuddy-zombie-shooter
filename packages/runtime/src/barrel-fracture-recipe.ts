import { bakeFractureGlb, type FractureBakePiece } from './fracture-bake';

/** 可复用的直立金属桶烘焙台：只有制作工具或编辑器按钮会调用。 */
export function bakeBarrelExplosion(radius: number, height: number, spread = 1.25, lift = 2.15, spin = 7): Promise<ArrayBuffer> {
  if (![radius,height,spread,lift,spin].every(n=>Number.isFinite(n)&&n>0) || radius>.8 || height>1.8 || spread>2.4 || lift>3.8 || spin>12)
    throw new Error('桶尺寸或爆炸参数超出烘焙预算');
  const pieces: FractureBakePiece[]=[];
  for(let piece=0;piece<3;piece++) {
    const a=(piece+.5)*2*Math.PI/3, x=Math.cos(a), z=Math.sin(a), y=height*.48;
    const center=[x*radius*.67,y,z*radius*.67] as const;
    const points:number[]=[], indices:number[]=[];
    // 三片有厚度的桶皮；两道折边让飞散时仍能辨认油桶轮廓。
    const rings = [[0,.92],[.12,1],[.87,1],[1,.89]] as const;
    const angles=4, n=angles*rings.length;
    for(const inside of [false,true])for(const [h,r] of rings)for(let j=0;j<angles;j++){
      const angle=(piece+(j/(angles-1)))*2*Math.PI/3;
      const R=radius*(r-(inside ? .06 : 0));
      points.push(R*Math.cos(angle)-center[0],h*height-y,R*Math.sin(angle)-center[2]);
    }
    const quad=(i:number,j:number,k:number,l:number)=>indices.push(i,j,k,i,k,l);
    for(let h=0;h<rings.length-1;h++)for(let j=0;j<angles-1;j++){
      const i=h*angles+j;
      quad(i,i+angles,i+angles+1,i+1);
      quad(n+i,n+i+1,n+i+angles+1,n+i+angles);
    }
    for(let j=0;j<angles-1;j++){
      quad(j,j+1,n+j+1,n+j);
      const i=n-angles+j;quad(i,n+i,n+i+1,i+1);
    }
    for(let h=0;h<rings.length-1;h++){
      const i=h*angles,j=i+angles-1;
      quad(i,n+i,n+i+angles,i+angles);quad(j,j+angles,n+j+angles,n+j);
    }
    pieces.push({name:'barrel-piece-'+(piece+1),positions:points,indices,color:[.57+piece*.065,.25+piece*.025,.14+piece*.022,1],
      body:{position:center,rotation:[0,0,0,1],shape:{type:'convex',points:new Float32Array(points.map(v=>v*.99))},
        linearVelocity:[x*spread*(1+.12*piece),lift*(1-.10*piece),z*spread*(1+.12*piece)],
        angularVelocity:[z*spin,(piece-1)*spin*.34,-x*spin],mass:.5,friction:.86,restitution:.56,collisionGroup:'environment',ccd:true}});
  }
  // P-01 模型的原点在桶底，场景以桶自身半高作为该原点到支撑面的距离。
  // 保持首帧在模型空间原位；下落距离交给离线物理解算，不在手机端混合位移。
  return bakeFractureGlb(pieces,4.5,-height/2);
}
