// All kernels use the same padded, premultiplied Third 45 atlas taps.
// Raster bytes are packed four per storage word.
export const common = /* wgsl */ `
struct Pose { x:f32,y:f32,sx:f32,sy:f32,c:f32,s:f32 }
struct Params {
  x:f32,y:f32,step:f32,width:f32,height:f32,n:f32,stride:f32,seed:f32,penalty:f32,
}
@group(0) @binding(0) var<storage,read> poses:array<Pose>;
@group(0) @binding(1) var<storage,read> tex:array<vec2f>;
@group(0) @binding(2) var<storage,read> raster:array<u32>;
@group(0) @binding(3) var<storage,read_write> bins:array<u32>;
@group(0) @binding(4) var<storage,read> params:Params;
@group(0) @binding(5) var<storage,read_write> result:array<atomic<u32>>;
fn getByte(i:u32)->u32 {return (raster[i/4]>>((i%4)*8))&255;}
fn world(x:u32,y:u32)->vec2f {
  return vec2f(params.x,params.y)+(vec2f(f32(x),f32(y))+.5)*params.step;
}
fn local(q:Pose, point:vec2f)->vec2f {
  let d=point-vec2f(q.x,q.y);
  return vec2f((d.x*q.c+d.y*q.s)/q.sx+6.5,(d.y*q.c-d.x*q.s)/q.sy+10.5);
}
fn outside(uv:vec2f)->bool {return any(uv<=vec2f(-1))||any(uv>=vec2f(15,23));}
fn tap(uv:vec2f)->vec2f {
  let ip=floor(uv);let f=uv-ip;
  let a=u32(ip.x+1)+17*u32(ip.y+1);
  return mix(mix(tex[a],tex[a+1],f.x),mix(tex[a+17],tex[a+18],f.x),f.y);
}
`;

const tiled =
  common +
  /* wgsl */ `
// One 64-word visibility bitset per tile, up to 2048 layers.
@compute @workgroup_size(64)
fn tile(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let nx=(u32(params.width)+95)/96;
  let size=96.*params.step;
  let point=vec2f(params.x,params.y)+(vec2f(f32(group.x%nx),f32(group.x/nx))+.5)*size;
  var bits=0u;
  for(var i=lane*32;i<min((lane+1)*32,u32(params.n));i++){
    let q=poses[i];let d=point-vec2f(q.x,q.y);
    let pad=.5*size*(abs(q.s)+abs(q.c))+.0001;
    if(abs(q.c*d.x+q.s*d.y-.5*q.sx)<=8*abs(q.sx)+pad &&
       abs(q.c*d.y-q.s*d.x-.5*q.sy)<=12*abs(q.sy)+pad){bits|=1u<<(i%32);}
  }
  bins[group.x*64+lane]=bits;
}
`;
export const gradients =
  tiled +
  /* wgsl */ `
fn loss(t:f32,c:f32,fill:bool)->f32{
  let e=max(0.,c-.019*select(1.,1.-t,params.penalty>=1000.));
  return select(0.,log(1.+40.*max(0.,t-.017))*.025,fill)+params.penalty*e*e;
}
// Accumulate in float using atomic compare/exchange to avoid fixed-point
// overflow in large layers and underflow in nearly redundant ones.
fn add(i:u32,value:f32){
  if(value==0.){return;}
  var old=atomicLoad(&result[i]);
  loop {
    let next=bitcast<u32>(bitcast<f32>(old)+value);
    let r=atomicCompareExchangeWeak(&result[i],old,next);
    if(r.exchanged){break;}
    old=r.old_value;
  }
}
@compute @workgroup_size(64)
fn render(@builtin(global_invocation_id) id:vec3u){
  let stride=u32(params.stride);
  let side=96u/stride;
  let b=id.x/(side*side);let k=id.x%(side*side);
  let nx=(u32(params.width)+95)/96;
  var rnd=(k+234545u*b+u32(params.seed)*2345321u)*2654435761u;
  rnd=(rnd^(rnd>>16))*0x7feb352du;
  let x=(b%nx)*96+(k%side)*stride+rnd%stride;
  let y=(b/nx)*96+(k/side)*stride+(rnd>>16)%stride;
  if(x>=u32(params.width)||y>=u32(params.height)){return;}
  let z=getByte(y*u32(params.width)+x);
  if(z!=1&&z!=3){return;}
  let point=world(x,y);
  var ft=0.;var fc=0.;var dt=0.;var dc=0.;var base=0.;
  for(var phase=0;phase<2;phase++){
    var t=1.;var cyan=0.;
    for(var j=0u;j*32<u32(params.n)&&t>.0001;j++){
      var bits=bins[b*64+j];
      while(bits!=0&&t>.0001){
        let i=j*32+firstTrailingBit(bits);bits&=bits-1;
        let q=poses[i];let uv=local(q,point);
        if(outside(uv)){continue;}
        let ip=floor(uv);let f=uv-ip;let a=u32(ip.x+1)+17*u32(ip.y+1);
        let top=mix(tex[a],tex[a+1],f.x);let bot=mix(tex[a+17],tex[a+18],f.x);
        let val=mix(top,bot,f.y);
        if(val.x<=.004){continue;}
        let nt=t*(1.-val.x);let nc=cyan+t*val.y;
        if(phase==1){
          let bt=select(0.,ft/max(nt,1e-8),nt>.0001);
          let bc=select(.2,(fc-nc)/max(nt,1e-8),nt>.0001);
          let g=i*6;
          // Negative penalty selects deletion analysis, without Adam gradients.
          if(params.penalty<0.){
            let risk=max(0.,cyan+bc*t-.055)-max(0.,fc-.055);
            add(g+5, max(0.,bt*t-.035)-max(0.,ft-.035)+max(0.,risk)*500.);
            t=nt;cyan=nc;continue;
          }
          let cost=loss(bt*t,cyan+bc*t,z==1)-base;
          add(g+5,max(cost,0.)+t*val.x*.000001);
          if(dt!=0||dc!=0){
            let grad=t*vec2f(-bt*dt-bc*dc,dc);
            let du=dot(mix(tex[a+1]-tex[a],tex[a+18]-tex[a+17],f.y),grad);
            let dv=dot(bot-top,grad);
            let gu=du/q.sx;let gv=dv/q.sy;
            add(g,-gu*q.c+gv*q.s);add(g+1,-gu*q.s-gv*q.c);
            add(g+2,-du*(uv.x-1));add(g+3,-dv*(uv.y-10.5));
            add(g+4,gu*(uv.y-10.5)*q.sy-gv*(uv.x-1)*q.sx);
          }
        }
        t=nt;cyan=nc;
      }
    }
    // Fixed-budget trials need only the first compositing pass.
    if(params.penalty == -2.){
      let slot=(b%u32(params.n))*6;
      let opacity=1.-t;
      if(opacity>.08 && cyan>.052*opacity){add(slot+2,1.);}
      if(z==1 && (t>.036 || cyan>.052*opacity)){add(slot+3,1.);}
      return;
    }
    if(phase==0 && params.penalty<0.){
      add((b%u32(params.n))*6+2,max(0.,cyan-.055));
    }
    ft=t;fc=cyan;base=loss(ft,fc,z==1);
    dt=select(0.,1./(1.+40.*(ft-.017)),z==1&&ft>.017);
    dc=2.*params.penalty*max(0.,fc-.019*select(1.,1.-ft,params.penalty>=1000.));
    if(params.penalty>=1000.){dt+=.019*dc;}
    if(params.penalty>=2000.){
      dc=2.*(params.penalty-2000.)*max(0.,fc-.042*(1.-ft));
      dt=select(0.,1./(1.+20.*(ft-.032)),z==1&&ft>.032)+.042*dc;
    }
  }
}
`;

const counts = /* wgsl */ `
fn tally(base:u32,z:u32,a:f32,r:f32){
  let diff=255.-r;
  let t=params.stride;
  if(z==0){
    if(a>=8.){atomicStore(&result[base],1);}
  }else if(z==1){
    if(params.penalty>0.&&diff*a>255.*params.penalty){atomicStore(&result[base],1);}
    if(a>=245.&&diff<=t){atomicAdd(&result[base+1],1);}
    if(a>=24.&&diff>min(t+8.,max(8.,t)+4.)){atomicAdd(&result[base+2],1);}
  }
}
`;

// Each initial candidate is a short fan of strokes. Screen the entire
// fan against the current composite and return three counters per fan.
export const seedShader =
  common +
  counts +
  /* wgsl */ `
@compute @workgroup_size(64)
fn seedBlock(@builtin(global_invocation_id) id:vec3u){
  let idx=id.x;
  let w=u32(params.width);
  let len=w*u32(params.height);
  if(idx>=len){return;}
  let zone=getByte(idx);
  if(zone==2){return;}
  let cur=raster[(len+3)/4+idx];
  let ca=f32(cur>>24u)/255.;
  
  let point=world(idx%w,idx/w);
  let header=poses[id.y];
  var alpha=0.;var red=0.;
  for(var i=u32(header.x);ca<1.&&i<u32(header.y);i++){
    let uv=local(poses[i],point);
    if(outside(uv)){continue;}
    let val=tap(uv);
    if(val.x<=.004){continue;}
    let behind=alpha*(1.-val.x);
    red=floor((val.x-val.y+red*behind)*255./(val.x+behind)+.5)/255.;
    alpha=floor(255.*(val.x+behind)+.5)/255.;
  }
  let a=ca+alpha*(1.-ca);
  let r=floor((f32(cur&255u)*ca+255.*red*alpha*(1.-ca))/max(a,.00001)+.5);
  tally(3*id.y,zone,floor(255.*a+.5),r);
}
`;

// During a wave, the tile bitsets occupy the front of bins. A persistent
// per-pixel array follows them: low byte = opacity, bit 8 = tinted seed.
export const waveShader =
  tiled +
  counts +
  /* wgsl */ `
fn imageOffset()->u32{
  return ((u32(params.width)+95)/96)*((u32(params.height)+95)/96)*64;
}
fn compositeAt(x:u32,y:u32,initial:bool)->u32{
  let w=u32(params.width);
  let i=y*w+x;
  if(getByte(i)==2){return 255;}
  let pos=imageOffset()+i;
  var old=0u;
  if(!initial){old=bins[pos];}
  var alpha=f32(old&255u);
  if(alpha>=240.){return old;}
  var red=0.;
  let point=world(x,y);
  let base=((y/96)*((w+95)/96)+x/96)*64;
  for(var j=0u;j*32<u32(params.n);j++){
    var bits=bins[base+j];
    while(bits!=0){
      let k=j*32+firstTrailingBit(bits);bits&=bits-1;
      let uv=local(poses[k],point);
      if(outside(uv)){continue;}
      let a=tap(uv);
      if(a.x<=.004){continue;}
      if(initial){
        let back=alpha*(1.-a.x);
        let total=a.x*255.+back;
        red=floor(((a.x-a.y)*65025.+red*back)/total+.5);
        alpha=floor(total+.5);
      }else{
        alpha+=floor(a.x*(255.-alpha));
        if(alpha>=240.){return u32(alpha);}
      }
    }
  }
  if(!initial){return u32(alpha)|(old&256u);}
  if(params.seed<0.){
    tally(0,getByte(i),alpha,red);
    return 0;
  }
  if(alpha>=240.&&alpha*red<237.*255.){alpha=239.;}
  return u32(alpha)+select(0u,256u,alpha>0.&&red<239.);
}
@compute @workgroup_size(16,16)
fn fineScreen(@builtin(global_invocation_id) id:vec3u){
  if(id.x<u32(params.width)&&id.y<u32(params.height)){
    _=compositeAt(id.x,id.y,true);
  }
}
@compute @workgroup_size(16,16)
fn advance(@builtin(global_invocation_id) id:vec3u){
  if(id.x>=u32(params.width)||id.y>=u32(params.height)){return;}
  let i=id.x+id.y*u32(params.width);
  bins[imageOffset()+i]=compositeAt(id.x,id.y,params.penalty>0.);
}
// One workgroup per spatial cell. Select the first open boundary sample
// in raster order and estimate the normal using the same rays as the CPU.
var<workgroup> first:atomic<u32>;
var<workgroup> uncovered:atomic<u32>;
@compute @workgroup_size(128)
fn boundary(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let w=u32(params.width);let h=u32(params.height);
  let side=u32(params.stride);
  let off=imageOffset();
  if(lane==0){atomicStore(&first,0xffffffffu);atomicStore(&uncovered,0);}
  workgroupBarrier();
  let shift=u32(params.seed);
  let x0=group.x*side;let y0=group.y*side;
  for(var k=lane;k<side*side;k+=128){
    let x=x0+k%side-shift;let y=y0+k/side-shift;
    if(x>=w||y>=h){continue;}
    let i=y*w+x;
    if(getByte(i)!=1||(bins[off+i]&255u)>=240){continue;}
    atomicAdd(&uncovered,1);
    if((bins[off+i-1]&255u)>=240||(bins[off+i+1]&255u)>=240||
       (bins[off+i-w]&255u)>=240||(bins[off+i+w]&255u)>=240){atomicMin(&first,i);}
  }
  workgroupBarrier();
  if(lane!=0){return;}
  let i=atomicLoad(&first);
  atomicAdd(&result[0],atomicLoad(&uncovered));
  if(i==0xffffffffu){return;}
  let index=1+2*(group.y*((w+shift+side-1)/side)+group.x);
  var normal=vec2f(0);
  for(var j=0u;j<40;j++){
    let ray=tex[425+j];
    for(var r=0u;r<3;r++){
      let radius=select(select(5.,9.,r==1),12.,r==2)*params.n;
      let q=vec2u(vec2i(i32(i%w),i32(i/w))+vec2i(round(ray*radius)));
      if(q.x<w&&q.y<h&&(bins[off+q.y*w+q.x]&255u)>=240){normal+=ray;}
    }
  }
  atomicStore(&result[index],i+1);
  atomicStore(&result[index+1],bitcast<u32>(select(atan2(normal.y,normal.x),0.,length(normal)<.00001)));
}

// Every depth is evaluated against the same snapshot. Early rejection
// leaves the result zero. Successful lanes reduce the new opacity.
var<workgroup> rejected:atomic<u32>;
@compute @workgroup_size(256)
fn measure(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let q=poses[group.x];
  let w=i32(params.width);let h=i32(params.height);
  let center=vec2f(q.x,q.y)+.5*vec2f(q.sx*q.c-q.sy*q.s,q.sx*q.s+q.sy*q.c);
  let r=vec2f(8.*q.sx,12.*q.sy);
  let extent=abs(q.c)*r+abs(q.s)*r.yx;
  let origin=vec2f(params.x,params.y);
  let lo=max(vec2i(0),vec2i(floor((center-extent-origin)/params.step)));
  let hi=min(vec2i(w,h),vec2i(ceil((center+extent-origin)/params.step)));
  let size=vec2u(max(hi-lo,vec2i(0)));
  let off=imageOffset();
  var gain=0u;
  for(var k=lane;k<size.x*size.y;k+=256){
    if(atomicLoad(&rejected)!=0){break;}
    let x=u32(lo.x)+k%size.x;let y=u32(lo.y)+k/size.x;
    let idx=y*u32(w)+x;
    let old=bins[off+idx];
    if((old&255u)>=240){continue;}
    let uv=local(q,world(x,y));
    if(outside(uv)){continue;}
    let val=tap(uv);
    if(val.x<=.004){continue;}
    if(old>=256||getByte(idx)==0||val.y*255.>16.*val.x){
      atomicStore(&rejected,1);break;
    }
    gain+=u32(val.x*f32(255u-old));
  }
  workgroupBarrier();
  if(atomicLoad(&rejected)==0&&gain>0){atomicAdd(&result[group.x],gain);}
}
`;
