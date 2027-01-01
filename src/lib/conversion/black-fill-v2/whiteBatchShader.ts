// Packed texture is premultiplied RGBA. Pose pairs are in front-to-back order.
export const batchShader = /* wgsl */ `
struct Pose {x:f32,y:f32,sx:f32,sy:f32,c:f32,s:f32}
struct Params {x:f32,y:f32,step:f32,w:f32,h:f32,n:f32,stride:f32,seed:f32,royal:f32}
@group(0) @binding(0) var<storage,read> poses:array<Pose>;
@group(0) @binding(1) var<storage,read> tex:array<vec4f>;
@group(0) @binding(2) var<storage,read> raster:array<u32>;
@group(0) @binding(3) var<storage,read_write> bins:array<u32>;
@group(0) @binding(4) var<storage,read> p:Params;
@group(0) @binding(5) var<storage,read_write> result:array<atomic<i32>>;
fn localPoint(q:Pose,d:vec2f)->vec2f{
  return vec2f(q.c*d.x+q.s*d.y,q.c*d.y-q.s*d.x);
}
fn visible(q:Pose,point:vec2f,size:f32)->bool{
  let royal=p.royal>0.;
  let scale=vec2f(q.sx,q.sy);
  let offset=select(vec2f(.5,.5),vec2f(0.,1.),royal);
  let dims=select(vec2f(8.,12.),vec2f(11.,9.),royal);
  let pad=.5*size*(abs(q.c)+abs(q.s))+.0001;
  return all(abs(localPoint(q,point-vec2f(q.x,q.y))-offset*scale)<=dims*abs(scale)+pad);
}
@compute @workgroup_size(16)
fn pairBins(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let nx=(u32(p.w)+95)/96;
  let size=96.*p.step;
  let point=vec2f(p.x,p.y)+(vec2f(f32(group.x%nx),f32(group.x/nx))+.5)*size;
  var bits=0u;
  for(var i=lane*32;i<min((lane+1)*32,u32(p.n));i++){
    if(visible(poses[2*i],point,size)||visible(poses[2*i+1],point,size)){bits|=1u<<(i%32);}
  }
  bins[group.x*16+lane]=bits;
}
fn tap(q:Pose,point:vec2f)->vec4f{
  let royal=p.royal>0.;
  let dims=select(vec2f(15.,23.),vec2f(21.,17.),royal);
  let uv=localPoint(q,point-vec2f(q.x,q.y))/vec2f(q.sx,q.sy)+select(vec2f(6.5,10.5),vec2f(10.5,6.5),royal);
  if(any(uv<=vec2f(-1.))||any(uv>=dims)){return vec4f(0.);}
  let ip=floor(uv);let f=uv-ip;let w=u32(dims.x)+2;
  let a=u32(ip.x+1)+w*u32(ip.y+1);
  let t=mix(mix(tex[a],tex[a+1],f.x),mix(tex[a+w],tex[a+w+1],f.x),f.y);
  return select(vec4f(0.),t,t.a>1.02);
}
fn over(s:vec4f,d:vec4f)->vec4f{
  if(s.a==0.){return d;}
  let back=d.a*(1.-s.a/255.);
  return floor(vec4f((s.rgb+d.rgb*back)/(s.a+back),s.a+back)+.5);
}
fn quality(t:vec4f,z:u32)->vec3i{
  let lo=min(t.r,min(t.g,t.b));let diff=max(t.r,max(t.g,t.b))-lo;
  let solid=z==1u&&t.a>=245.&&lo>=239.&&diff<=16.;
  let leak=t.a>=24.&&(lo<231.||diff>20.);
  let cyan=p.royal==0.&&(min(t.g,t.b)-t.r)*t.a>36.*255.;
  return vec3i(i32(solid),i32(leak),i32(cyan));
}
@compute @workgroup_size(64)
fn pairDelta(@builtin(global_invocation_id) id:vec3u){
  let stride=u32(p.stride);let side=96u/stride;
  let b=id.y;let k=id.x;
  if(k>=side*side){return;}
  let nx=(u32(p.w)+95)/96;
  var rnd=(k+234545u*b+u32(p.seed)*2345321u)*2654435761u;
  rnd=(rnd^(rnd>>16))*0x7feb352du;
  let x=(b%nx)*96+(k%side)*stride+rnd%stride;
  let y=(b/nx)*96+(k/side)*stride+(rnd>>16)%stride;
  if(x>=u32(p.w)||y>=u32(p.h)){return;}
  let idx=y*u32(p.w)+x;
  let z=(raster[idx/4]>>((idx%4)*8))&255;
  if(z!=1&&z!=3){return;}
  let point=vec2f(p.x,p.y)+(vec2f(f32(x),f32(y))+.5)*p.step;
  var old:array<vec4f,12>;var alt:array<vec4f,12>;var ids:array<u32,12>;
  var count=0u;var opaque=0u;
  for(var j=0u;j*32<u32(p.n)&&count<12&&opaque<2;j++){
    var bits=bins[b*16+j];
    while(bits!=0&&count<12&&opaque<2){
      let i=j*32+firstTrailingBit(bits);bits&=bits-1;
      let a=tap(poses[2*i],point);let c=tap(poses[2*i+1],point);
      if(a.a+c.a==0.){continue;}
      old[count]=a;alt[count]=c;ids[count]=i;count++;
      if(a.a>=255.){opaque++;}
    }
  }
  if(count==0){return;}
  var pixel=vec4f(0.);
  for(var k2=count;k2>0;k2--){pixel=over(old[k2-1],pixel);}
  let base=quality(pixel,z);
  var behind=vec4f(0.);
  for(var h=count;h>0;h--){
    let i=h-1;
    if(any(old[i]!=alt[i])){
      var c=over(alt[i],behind);
      for(var j=i;j>0;j--){c=over(old[j-1],c);}
      let d=quality(c,z)-base;
      for(var s=0u;s<3;s++){if(d[s]!=0){atomicAdd(&result[3*ids[i]+s],d[s]);}}
    }
    behind=over(old[i],behind);
  }
}
`;
