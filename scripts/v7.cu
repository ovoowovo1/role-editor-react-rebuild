extern "C" __global__ void raster(const unsigned char *data,const double *t,const double *poses,
 unsigned char *out, double x0,double y0,double step,int w,int n,int count){
 int i=blockIdx.x*blockDim.x+threadIdx.x,j=blockIdx.y;
 if(i>=n)return;
 double x=x0+(i%w+.5)*step,y=y0+(i/w+.5)*step;
 double R=0,G=0,B=0,A=0;
 for(int k=0;k<count;k++){
   auto p=poses+(j*count+k)*7;
   int m=(int)p[0];if(m<0)break;
   auto h=t+5*m;
   double dx=x-p[1],dy=y-p[2],co=p[5],si=p[6];
   double u=(dx*co+dy*si)/p[3]-h[2]-.5,v=(dy*co-dx*si)/p[4]-h[3]-.5;
   int W=(int)h[0],H=(int)h[1];
   if(u< -1||v< -1||u>=W||v>=H)continue;
   int ix=(int)floor(u),iy=(int)floor(v);
   double tx=u-ix,ty=v-iy,a=0,r=0,g=0,b=0;
   for(int tap=0;tap<4;tap++){
     int xx=ix+tap%2,yy=iy+tap/2;
     if(xx<0||yy<0||xx>=W||yy>=H)continue;
     auto z=data+(int)h[4]+4*(yy*W+xx);
     double wt=(tap%2?tx:1-tx)*(tap>=2?ty:1-ty)*z[3];
     a+=wt;r+=z[0]*wt;g+=z[1]*wt;b+=z[2]*wt;
   }
   if(a<=1.02)continue;
   double alpha=a/255,back=A/255*(1-alpha),total=alpha+back;
   R=floor((r/a*alpha+R*back)/total+.5);
   G=floor((g/a*alpha+G*back)/total+.5);
   B=floor((b/a*alpha+B*back)/total+.5);
   A=floor(255*total+.5);
 }
 auto dst=out+(j*n+i)*4;
 dst[0]=R;dst[1]=G;dst[2]=B;dst[3]=A;
}
