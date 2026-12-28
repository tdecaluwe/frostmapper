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
/** smoothHeights in synchronous chunks: yields between bands of rows, so a
 * pool job can end its step there (ctx.yield); returns the heights. */
export function* smoothingSteps(heights,n,spacing,{window,threshold,iterations,maxChange}=FEATURE_SMOOTHING,height=n){
 const N=n*height,r=window>>1,T=Math.cos(threshold*Math.PI/180)
 // 1. Unit normals (−∂z/∂x, −∂z/∂y, 1)/‖…‖, interleaved.
 const normal=new Float32Array(3*N).fill(NaN)
 for(let y=1;y<height-1;y++){
  const scale=1/(8*spacing[y])
  if(y%ROWS===0)yield
  for(let x=1;x<n-1;x++){
   const c=y*n+x,a=heights[c-n-1],b=heights[c-n],d=heights[c-n+1],l=heights[c-1],rt=heights[c+1],e=heights[c+n-1],f=heights[c+n],g=heights[c+n+1]
   const gx=((d+2*rt+g)-(a+2*l+e))*scale,gy=((e+2*f+g)-(a+2*b+d))*scale,k=1/Math.sqrt(gx*gx+gy*gy+1)
   normal[3*c]=-gx*k;normal[3*c+1]=-gy*k;normal[3*c+2]=k
  }
 }
 // 2. Thresholded, weighted average over the window; the normal itself
 // always counts (n·n = 1 > cos T). NaN normals fail `dot>T`.
 const smooth=new Float32Array(3*N).fill(NaN)
 for(let y=r+1;y<height-r-1;y++){if(y%(ROWS>>2)===0)yield;for(let x=r+1;x<n-r-1;x++){
  const c=y*n+x,ax=normal[3*c],ay=normal[3*c+1],az=normal[3*c+2]
  if(!(az>0))continue
  let wx=0,wy=0,wz=0
  for(let j=-r;j<=r;j++){
   let d=3*((y+j)*n+x-r)
   for(let i=-r;i<=r;i++,d+=3){
    const bx=normal[d],by=normal[d+1],bz=normal[d+2],dot=ax*bx+ay*by+az*bz
    if(dot>T){const w=(dot-T)*(dot-T);wx+=w*bx;wy+=w*by;wz+=w*bz}
   }
  }
  const k=1/Math.sqrt(wx*wx+wy*wy+wz*wz)
  smooth[3*c]=wx*k;smooth[3*c+1]=wy*k;smooth[3*c+2]=wz*k
 }}
 // Rise per pixel along x and y of each smoothed plane.
 const rise=new Float32Array(2*N).fill(NaN)
 for(let y=0;y<height;y++)for(let x=0;x<n;x++){
  const c=y*n+x,z=smooth[3*c+2];if(!(z>0))continue
  rise[2*c]=-smooth[3*c]/z*spacing[y];rise[2*c+1]=-smooth[3*c+1]/z*spacing[y]
 }
 // 3. Neighbour d's plane predicts z at c as z_d + rise_d·(c − d).
 let z=Float32Array.from(heights),next=Float32Array.from(heights)
 for(let it=0;it<iterations;it++){
  for(let y=r+2;y<height-r-2;y++){if(y%ROWS===0)yield;for(let x=r+2;x<n-r-2;x++){
   const c=y*n+x,ax=smooth[3*c],ay=smooth[3*c+1],az=smooth[3*c+2]
   let sum=0,count=0
   for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
    if(!i&&!j)continue
    const d=c+j*n+i
    if(!(ax*smooth[3*d]+ay*smooth[3*d+1]+az*smooth[3*d+2]>T))continue
    const v=z[d]-rise[2*d]*i-rise[2*d+1]*j
    if(v===v){sum+=v;count++}
   }
   const h=heights[c]
   next[c]=count&&h===h?Math.max(h-maxChange,Math.min(h+maxChange,sum/count)):z[c]
  }}
  const swap=z;z=next;next=swap
 }
 return z
}
