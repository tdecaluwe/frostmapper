// Feature-preserving smoothing of elevation (Sun et al. 2007, "Fast and
// effective feature-preserving mesh denoising"; for DEMs Stevenson, Sun and
// Mitchell 2010, as WhiteboxTools' FeaturePreservingSmoothing):
//
// 1. Surface normals from the Horn (3×3) gradient.
// 2. Each normal is averaged with those in a window around it whose
//    direction is within `threshold` degrees, weighted (nᵢ·nⱼ − cos T)²,
//    so slope breaks (cliff edges, ridges) are not smoothed across.
// 3. `iterations` times, each height moves to the mean of the planes of its
//    8 neighbours (their smoothed normals through their heights), only
//    neighbours with a similar smoothed normal, at most `maxChange` metres
//    from the original height.
//
// Heights are an n by height grid, row-major; spacing[row] is the
// ground distance between pixels of that row (Web Mercator pixels are square
// on the ground). Missing heights (NaN) stay missing and are left out.
// slope-gpu.js runs the same steps on the GPU.

export const FEATURE_SMOOTHING=Object.freeze({window:7,threshold:15,iterations:3,maxChange:.5})

/** Pixels next to the grid's edge whose smoothed heights are incomplete. */
export const smoothingMargin=({window,iterations}=FEATURE_SMOOTHING)=>(window>>1)+iterations+1

/** Runs a generator of synchronous chunks to its end; returns its value. */
export function drain(steps){for(;;){const {done,value}=steps.next();if(done)return value}}
/** The smoothed heights (see above). */
export const smoothHeights=(heights,n,spacing,options)=>drain(smoothingSteps(heights,n,spacing,options))
// Rows per chunk: about 64×n pixels of 3×3 work, or a quarter of that of the window's.
const ROWS=64
function writeUnit(smooth,c,wx,wy,wz) {
 const k=1/Math.sqrt(wx*wx+wy*wy+wz*wz)
 smooth[3*c]=wx*k;smooth[3*c+1]=wy*k;smooth[3*c+2]=wz*k
}

// A complete 7 × 7 window uses four accumulators to share normal reads.
// Each accumulator still visits its own neighbours in the original order.
// Rejected finite normals contribute zero without changing the sum.
function averageCompleteRow(nx,ny,nz,smooth,n,y,T) {
 const rowStart=y*n
 let x=4
 for(;x+3<n-4;x+=4){
  const c=rowStart+x
  const ax0=nx[c+0],ay0=ny[c+0],az0=nz[c+0]
  const ax1=nx[c+1],ay1=ny[c+1],az1=nz[c+1]
  const ax2=nx[c+2],ay2=ny[c+2],az2=nz[c+2]
  const ax3=nx[c+3],ay3=ny[c+3],az3=nz[c+3]
  let wx0=0,wy0=0,wz0=0,wx1=0,wy1=0,wz1=0,wx2=0,wy2=0,wz2=0,wx3=0,wy3=0,wz3=0
  for(let row=y-3;row<=y+3;row++){
   const first=row*n+x-3
   {
    const bx=nx[first+0],by=ny[first+0],bz=nz[first+0]
    const delta0=ax0*bx+ay0*by+az0*bz-T
    const v0=delta0>0?delta0*delta0:0
    wx0+=v0*bx;wy0+=v0*by;wz0+=v0*bz
   }
   {
    const bx=nx[first+1],by=ny[first+1],bz=nz[first+1]
    const delta0=ax0*bx+ay0*by+az0*bz-T
    const v0=delta0>0?delta0*delta0:0
    wx0+=v0*bx;wy0+=v0*by;wz0+=v0*bz
    const delta1=ax1*bx+ay1*by+az1*bz-T
    const v1=delta1>0?delta1*delta1:0
    wx1+=v1*bx;wy1+=v1*by;wz1+=v1*bz
   }
   {
    const bx=nx[first+2],by=ny[first+2],bz=nz[first+2]
    const delta0=ax0*bx+ay0*by+az0*bz-T
    const v0=delta0>0?delta0*delta0:0
    wx0+=v0*bx;wy0+=v0*by;wz0+=v0*bz
    const delta1=ax1*bx+ay1*by+az1*bz-T
    const v1=delta1>0?delta1*delta1:0
    wx1+=v1*bx;wy1+=v1*by;wz1+=v1*bz
    const delta2=ax2*bx+ay2*by+az2*bz-T
    const v2=delta2>0?delta2*delta2:0
    wx2+=v2*bx;wy2+=v2*by;wz2+=v2*bz
   }
   for(let d=first+3;d<first+7;d++){
    const bx=nx[d],by=ny[d],bz=nz[d]
    const delta0=ax0*bx+ay0*by+az0*bz-T
    const v0=delta0>0?delta0*delta0:0
    wx0+=v0*bx;wy0+=v0*by;wz0+=v0*bz
    const delta1=ax1*bx+ay1*by+az1*bz-T
    const v1=delta1>0?delta1*delta1:0
    wx1+=v1*bx;wy1+=v1*by;wz1+=v1*bz
    const delta2=ax2*bx+ay2*by+az2*bz-T
    const v2=delta2>0?delta2*delta2:0
    wx2+=v2*bx;wy2+=v2*by;wz2+=v2*bz
    const delta3=ax3*bx+ay3*by+az3*bz-T
    const v3=delta3>0?delta3*delta3:0
    wx3+=v3*bx;wy3+=v3*by;wz3+=v3*bz
   }
   {
    const bx=nx[first+7],by=ny[first+7],bz=nz[first+7]
    const delta1=ax1*bx+ay1*by+az1*bz-T
    const v1=delta1>0?delta1*delta1:0
    wx1+=v1*bx;wy1+=v1*by;wz1+=v1*bz
    const delta2=ax2*bx+ay2*by+az2*bz-T
    const v2=delta2>0?delta2*delta2:0
    wx2+=v2*bx;wy2+=v2*by;wz2+=v2*bz
    const delta3=ax3*bx+ay3*by+az3*bz-T
    const v3=delta3>0?delta3*delta3:0
    wx3+=v3*bx;wy3+=v3*by;wz3+=v3*bz
   }
   {
    const bx=nx[first+8],by=ny[first+8],bz=nz[first+8]
    const delta2=ax2*bx+ay2*by+az2*bz-T
    const v2=delta2>0?delta2*delta2:0
    wx2+=v2*bx;wy2+=v2*by;wz2+=v2*bz
    const delta3=ax3*bx+ay3*by+az3*bz-T
    const v3=delta3>0?delta3*delta3:0
    wx3+=v3*bx;wy3+=v3*by;wz3+=v3*bz
   }
   {
    const bx=nx[first+9],by=ny[first+9],bz=nz[first+9]
    const delta3=ax3*bx+ay3*by+az3*bz-T
    const v3=delta3>0?delta3*delta3:0
    wx3+=v3*bx;wy3+=v3*by;wz3+=v3*bz
   }
  }
  writeUnit(smooth,c+0,wx0,wy0,wz0)
  writeUnit(smooth,c+1,wx1,wy1,wz1)
  writeUnit(smooth,c+2,wx2,wy2,wz2)
  writeUnit(smooth,c+3,wx3,wy3,wz3)
 }
 for(;x<n-4;x++){
  const c=rowStart+x,ax=nx[c],ay=ny[c],az=nz[c]
  let wx=0,wy=0,wz=0
  for(let row=y-3;row<=y+3;row++){
   for(let d=row*n+x-3,end=d+7;d<end;d++){
    const bx=nx[d],by=ny[d],bz=nz[d]
    const delta0=ax*bx+ay*by+az*bz-T
    const v0=delta0>0?delta0*delta0:0
    wx+=v0*bx;wy+=v0*by;wz+=v0*bz
   }
  }
  writeUnit(smooth,c,wx,wy,wz)
 }
}

// In the default complete window, the full mask guarantees eight valid
// planes. Other masks retain the same per-neighbour validity checks.
function updateHeightRow(z,next,heights,rise,admissions,n,y,r,maxChange,full) {
 for(let x=r+2;x<n-r-2;x++){
   const c=y*n+x,accepted=admissions[c]
   if(full&&accepted===255){
    let sum=0
    {
     const d=c+(-1)*n+(-1)
     sum+=z[d]-rise[2*d]*(-1)-rise[2*d+1]*(-1)
    }
    {
     const d=c+(-1)*n+(0)
     sum+=z[d]-rise[2*d]*(0)-rise[2*d+1]*(-1)
    }
    {
     const d=c+(-1)*n+(1)
     sum+=z[d]-rise[2*d]*(1)-rise[2*d+1]*(-1)
    }
    {
     const d=c+(0)*n+(-1)
     sum+=z[d]-rise[2*d]*(-1)-rise[2*d+1]*(0)
    }
    {
     const d=c+(0)*n+(1)
     sum+=z[d]-rise[2*d]*(1)-rise[2*d+1]*(0)
    }
    {
     const d=c+(1)*n+(-1)
     sum+=z[d]-rise[2*d]*(-1)-rise[2*d+1]*(1)
    }
    {
     const d=c+(1)*n+(0)
     sum+=z[d]-rise[2*d]*(0)-rise[2*d+1]*(1)
    }
    {
     const d=c+(1)*n+(1)
     sum+=z[d]-rise[2*d]*(1)-rise[2*d+1]*(1)
    }
    const h=heights[c]
    next[c]=Math.max(h-.5,Math.min(h+.5,sum/8))
    continue
   }
   let sum=0,count=0
    {
     const d=c-1*n-1
     if(accepted & 1){
      const v=z[d]-rise[2*d]*(-1)-rise[2*d+1]*(-1)
      if(v===v){sum+=v;count++}
     }
    }
    {
     const d=c-1*n+0
     if(accepted & 2){
      const v=z[d]-rise[2*d]*(0)-rise[2*d+1]*(-1)
      if(v===v){sum+=v;count++}
     }
    }
    {
     const d=c-1*n+1
     if(accepted & 4){
      const v=z[d]-rise[2*d]*(1)-rise[2*d+1]*(-1)
      if(v===v){sum+=v;count++}
     }
    }
    {
     const d=c+0*n-1
     if(accepted & 8){
      const v=z[d]-rise[2*d]*(-1)-rise[2*d+1]*(0)
      if(v===v){sum+=v;count++}
     }
    }
    {
     const d=c+0*n+1
     if(accepted & 16){
      const v=z[d]-rise[2*d]*(1)-rise[2*d+1]*(0)
      if(v===v){sum+=v;count++}
     }
    }
    {
     const d=c+1*n-1
     if(accepted & 32){
      const v=z[d]-rise[2*d]*(-1)-rise[2*d+1]*(1)
      if(v===v){sum+=v;count++}
     }
    }
    {
     const d=c+1*n+0
     if(accepted & 64){
      const v=z[d]-rise[2*d]*(0)-rise[2*d+1]*(1)
      if(v===v){sum+=v;count++}
     }
    }
    {
     const d=c+1*n+1
     if(accepted & 128){
      const v=z[d]-rise[2*d]*(1)-rise[2*d+1]*(1)
      if(v===v){sum+=v;count++}
     }
    }
   const h=heights[c]
   next[c]=count&&h===h?Math.max(h-maxChange,Math.min(h+maxChange,sum/count)):z[c]
 }
}

/** smoothHeights in synchronous chunks: yields between bands of rows, so a
 * pool job can end its step there (ctx.yield); returns the heights. */
export function* smoothingSteps(heights,n,spacing,{window,threshold,iterations,maxChange}=FEATURE_SMOOTHING,height=n){
 const N=n*height,r=window>>1,T=Math.cos(threshold*Math.PI/180)
 // 1. Unit normals (−∂z/∂x, −∂z/∂y, 1)/‖…‖, interleaved.
 let complete=true
 const nx=new Float32Array(N).fill(NaN),ny=new Float32Array(N).fill(NaN),nz=new Float32Array(N).fill(NaN)
 for(let y=1;y<height-1;y++){
  const scale=1/(8*spacing[y])
  if(y%ROWS===0)yield
  for(let x=1;x<n-1;x++){
   const c=y*n+x,a=heights[c-n-1],b=heights[c-n],d=heights[c-n+1],l=heights[c-1],rt=heights[c+1],e=heights[c+n-1],f=heights[c+n],g=heights[c+n+1]
   const gx=((d+2*rt+g)-(a+2*l+e))*scale,gy=((e+2*f+g)-(a+2*b+d))*scale,k=1/Math.sqrt(gx*gx+gy*gy+1)
   nx[c]=-gx*k;ny[c]=-gy*k;nz[c]=k
   if(!(nz[c]>0))complete=false
  }
 }
 // 2. Thresholded, weighted average over the window; the normal itself
 // always counts (n·n = 1 > cos T). NaN normals fail `dot>T`.
 const smooth=new Float32Array(3*N).fill(NaN)
 const normalizedAt = (c, wx, wy, wz) => {
  const k=1/Math.sqrt(wx*wx+wy*wy+wz*wz)
  smooth[3*c]=wx*k;smooth[3*c+1]=wy*k;smooth[3*c+2]=wz*k
 }
 for(let y=r+1;y<height-r-1;y++){
  if(y%(ROWS>>2)===0)yield
  if(complete&&r===3&&Number.isFinite(T)){
   averageCompleteRow(nx,ny,nz,smooth,n,y,T)
   continue
  }
  let x=r+1
  for(;x<n-r-1;x++){
   const c=y*n+x,ax=nx[c],ay=ny[c],az=nz[c]
   if(!(az>0))continue
   let wx=0,wy=0,wz=0
   for(let row=y-r;row<=y+r;row++){
    for(let d=row*n+x-r,end=d+2*r+1;d<end;d++){
     const bx=nx[d],by=ny[d],bz=nz[d],dot=ax*bx+ay*by+az*bz
     if(dot>T){const delta=dot-T,w=delta*delta;wx+=w*bx;wy+=w*by;wz+=w*bz}
    }
   }
   normalizedAt(c,wx,wy,wz)
  }
 }
 // Rise per pixel along x and y of each smoothed plane.
 let full=complete && window===7 && threshold===15 && maxChange===.5
 const rise=new Float32Array(2*N).fill(NaN)
 for(let y=0;y<height;y++)for(let x=0;x<n;x++){
  const c=y*n+x,z=smooth[3*c+2];if(!(z>0))continue
  rise[2*c]=-smooth[3*c]/z*spacing[y];rise[2*c+1]=-smooth[3*c+1]/z*spacing[y]
  if(full&&(!Number.isFinite(rise[2*c])||!Number.isFinite(rise[2*c+1])||
   !Number.isFinite(heights[c])||Math.abs(heights[c])>=2**120))full=false
 }
 // 3. Neighbour d's plane predicts z at c as z_d + rise_d·(c − d).
 const admissions=new Uint8Array(N)
 for(let y=r+2;y<height-r-2;y++){
  if(y%ROWS===0)yield
  for(let x=r+2;x<n-r-2;x++){
   const c=y*n+x,ax=smooth[3*c],ay=smooth[3*c+1],az=smooth[3*c+2]
   let accepted=0
    {
     const d=c-1*n-1
     if(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T)accepted|=1
    }
    {
     const d=c-1*n+0
     if(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T)accepted|=2
    }
    {
     const d=c-1*n+1
     if(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T)accepted|=4
    }
    {
     const d=c+0*n-1
     if(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T)accepted|=8
    }
    {
     const d=c+0*n+1
     if(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T)accepted|=16
    }
    {
     const d=c+1*n-1
     if(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T)accepted|=32
    }
    {
     const d=c+1*n+0
     if(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T)accepted|=64
    }
    {
     const d=c+1*n+1
     if(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T)accepted|=128
    }
   admissions[c]=accepted
  }
 }
 let z=Float32Array.from(heights),next=Float32Array.from(heights)
 for(let it=0;it<iterations;it++){
  for(let y=r+2;y<height-r-2;y++){
   if(y%ROWS===0)yield
   updateHeightRow(z,next,heights,rise,admissions,n,y,r,maxChange,full)
  }
  const swap=z;z=next;next=swap
 }
 return z
}
