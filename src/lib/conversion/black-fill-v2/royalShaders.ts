// All kernels use the same padded, premultiplied Royal 47 atlas taps.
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
  return vec2f((d.x*q.c+d.y*q.s)/q.sx+10.5,(d.y*q.c-d.x*q.s)/q.sy+6.5);
}
fn outside(uv:vec2f)->bool {return any(uv<=vec2f(-1))||any(uv>=vec2f(21,17));}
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
    if(abs(q.c*d.x+q.s*d.y)<=10.5*abs(q.sx)+pad &&
       abs(q.c*d.y-q.s*d.x-q.sy)<=8.5*abs(q.sy)+pad){bits|=1u<<(i%32);}
  }
  bins[group.x*64+lane]=bits;
}
`;
export const gradients =
  tiled +
  /* wgsl */ `
fn loss(t:f32,c:f32,fill:bool)->f32{
  let e=max(0.,c-select(.021,.012,params.penalty>500.));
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
    var t=1.;var orange=0.;
    for(var j=0u;j*32<u32(params.n)&&t>.0001;j++){
      var bits=bins[b*64+j];
      while(bits!=0&&t>.0001){
        let i=j*32+firstTrailingBit(bits);bits&=bits-1;
        let q=poses[i];let uv=local(q,point);
        if(outside(uv)){continue;}
        let ip=floor(uv);let f=uv-ip;let a=u32(ip.x+1)+23*u32(ip.y+1);
        let top=mix(tex[a],tex[a+1],f.x);let bot=mix(tex[a+23],tex[a+24],f.x);
        let val=mix(top,bot,f.y);
        if(val.x<=.004){continue;}
        let nt=t*(1.-val.x);let nc=orange+t*val.y;
        if(phase==1){
          let bt=select(0.,ft/max(nt,1e-8),nt>.0001);
          let bc=select(.2,(fc-nc)/max(nt,1e-8),nt>.0001);
          let g=i*6;
          // Negative penalty selects deletion analysis, without Adam gradients.
          if(params.penalty<0.){
            let risk=max(0.,orange+bc*t-.018)-max(0.,fc-.018);
            add(g+5, max(0.,bt*t-.035)-max(0.,ft-.035)+max(0.,risk)*500.);
            t=nt;orange=nc;continue;
          }
          let cost=loss(bt*t,orange+bc*t,z==1)-base;
          add(g+5,max(cost,0.)+t*val.x*.000001);
          if(dt!=0||dc!=0){
            let grad=t*vec2f(-bt*dt-bc*dc,dc);
            let du=dot(mix(tex[a+1]-tex[a],tex[a+24]-tex[a+23],f.y),grad);
            let dv=dot(bot-top,grad);
            let gu=du/q.sx;let gv=dv/q.sy;
            add(g,-gu*q.c+gv*q.s);add(g+1,-gu*q.s-gv*q.c);
            add(g+2,-du*(uv.x-10.5));add(g+3,-dv*(uv.y-14.0));
            add(g+4,gu*(uv.y-14.0)*q.sy-gv*(uv.x-10.5)*q.sx);
          }
        }
        t=nt;orange=nc;
      }
    }
    // Fixed-budget trials need only the first compositing pass.
    if(params.penalty == -2.){
      let slot=(b%u32(params.n))*6;
      let opacity=1.-t;
      if(opacity>.08 && orange>.035*opacity){add(slot+2,1.);}
      if(z==1 && (t>.036 || orange>.035*opacity)){add(slot+3,1.);}
      return;
    }
    if(phase==0 && params.penalty<0.){
      add((b%u32(params.n))*6+2,max(0.,orange-.018));
    }
    ft=t;fc=orange;base=loss(ft,fc,z==1);
    dt=select(0.,1./(1.+40.*(ft-.017)),z==1&&ft>.017);
    dc=2.*params.penalty*max(0.,fc-select(.021,.012,params.penalty>500.));
    if(params.penalty>=2000.){
      dc=2.*(params.penalty-2000.)*max(0.,fc-.026*(1.-ft));
      dt=select(0.,1./(1.+20.*(ft-.032)),z==1&&ft>.032)+.026*dc;
    }
  }
}
`;
