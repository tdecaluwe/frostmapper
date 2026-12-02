// Speed (and a rough quality read) of slope estimators with and without
// smoothing, on real elevation tiles. Input: a Float32 mosaic of whole
// 256×256 elevation tiles (row-major, side given), e.g. from prepare.py.
//   node tools/slope-smoothing/bench.mjs <mosaic.f32> <side> <z> <tileX0> <tileY0> [outDir]
// Each method gets a padded tile (halo cut from the mosaic, not timed) and
// returns slope in degrees for the 256×256 centre.
import fs from 'node:fs'
import {groundSpacing,padHeights} from '../../src/map/terrain/slope.js'

const [file,sideArg,zArg,x0Arg,y0Arg,outDir]=process.argv.slice(2)
const side=+sideArg,z=+zArg,tileX0=+x0Arg,tileY0=+y0Arg
const mosaic=new Float32Array(fs.readFileSync(file).buffer.slice(0))
const tilesPerSide=side/256,DEG=180/Math.PI

function padded(tx,ty,h){
 const n=256+2*h,out=new Float32Array(n*n)
 for(let y=0;y<n;y++)out.set(mosaic.subarray((ty*256-h+y)*side+tx*256-h,(ty*256-h+y)*side+tx*256-h+n),y*n)
 return out
}
const spacings=ty=>Float32Array.from({length:256},(_,y)=>groundSpacing(z,(tileY0+ty)*256+y))

// Gradient (per pixel, metres/pixel) → slope degrees for the centre.
function slopeOf(gx,gy,n,h,spacing){
 const out=new Float32Array(65536)
 for(let y=0;y<256;y++){const s=spacing[y];for(let x=0;x<256;x++){const c=(y+h)*n+x+h;out[y*256+x]=Math.atan(Math.hypot(gx[c],gy[c])/s)*DEG}}
 return out
}
function central(u,n){
 const gx=new Float32Array(n*n),gy=new Float32Array(n*n)
 for(let y=1;y<n-1;y++)for(let x=1;x<n-1;x++){const c=y*n+x;gx[c]=(u[c+1]-u[c-1])/2;gy[c]=(u[c+n]-u[c-n])/2}
 return [gx,gy]
}
function horn(u,n){
 const gx=new Float32Array(n*n),gy=new Float32Array(n*n)
 for(let y=1;y<n-1;y++)for(let x=1;x<n-1;x++){
  const c=y*n+x,a=u[c-n-1],b=u[c-n],d=u[c-n+1],l=u[c-1],r=u[c+1],e=u[c+n-1],f=u[c+n],g=u[c+n+1]
  gx[c]=((d+2*r+g)-(a+2*l+e))/8;gy[c]=((e+2*f+g)-(a+2*b+d))/8
 }
 return [gx,gy]
}
// Least-squares plane (= quadratic surface) gradient over a 5×5 window.
function fit5(u,n){
 const gx=new Float32Array(n*n),gy=new Float32Array(n*n)
 for(let y=2;y<n-2;y++)for(let x=2;x<n-2;x++){
  let sx=0,sy=0
  for(let j=-2;j<=2;j++)for(let i=-2;i<=2;i++){const v=u[(y+j)*n+x+i];sx+=i*v;sy+=j*v}
  gx[y*n+x]=sx/50;gy[y*n+x]=sy/50
 }
 return [gx,gy]
}
// Separable 5×5 gradient: derivative taps `d` along the axis, smoothing taps
// `p` across it. Sobel 5×5 (the 5×5 Horn): d=[-1,-2,0,2,1]/8, p=[1,4,6,4,1]/16.
// Farid–Simoncelli: taps optimised for rotation-invariant gradients.
const SOBEL5={d:[-1,-2,0,2,1].map(v=>v/8),p:[1,4,6,4,1].map(v=>v/16)}
const FARID5={d:[-0.109603762960254,-0.276690988455557,0,0.276690988455557,0.109603762960254],
 p:[0.0376593171958126,0.249153396177344,0.426374573253687,0.249153396177344,0.0376593171958126]}
function separable5(u,n,{d,p}){
 const N=n*n,hd=new Float32Array(N),hp=new Float32Array(N),gx=new Float32Array(N),gy=new Float32Array(N)
 for(let y=0;y<n;y++)for(let x=2;x<n-2;x++){
  const c=y*n+x;let a=0,b=0
  for(let i=0;i<5;i++){const v=u[c+i-2];a+=d[i]*v;b+=p[i]*v}
  hd[c]=a;hp[c]=b
 }
 for(let y=2;y<n-2;y++)for(let x=2;x<n-2;x++){
  const c=y*n+x;let a=0,b=0
  for(let i=0;i<5;i++){const o=c+(i-2)*n;a+=p[i]*hd[o];b+=d[i]*hp[o]}
  gx[c]=a;gy[c]=b
 }
 return [gx,gy]
}
function gaussian(u,n,sigma){
 const r=Math.ceil(3*sigma),k=Float32Array.from({length:2*r+1},(_,i)=>Math.exp(-((i-r)**2)/(2*sigma*sigma)))
 const sum=k.reduce((a,b)=>a+b);k.forEach((v,i)=>k[i]=v/sum)
 const t=new Float32Array(n*n),o=new Float32Array(n*n)
 for(let y=0;y<n;y++)for(let x=r;x<n-r;x++){let s=0;for(let i=-r;i<=r;i++)s+=k[i+r]*u[y*n+x+i];t[y*n+x]=s}
 for(let y=r;y<n-r;y++)for(let x=r;x<n-r;x++){let s=0;for(let i=-r;i<=r;i++)s+=k[i+r]*t[(y+i)*n+x];o[y*n+x]=s}
 return o
}
// Bilateral filter of the gradient vectors (5×5), range σ in grade units.
function bilateral(gx,gy,n,spacing,sigmaRange){
 const ox=new Float32Array(n*n),oy=new Float32Array(n*n),s=spacing,w2=1/(2*(sigmaRange*s)**2)
 const spatial=Float32Array.from({length:25},(_,i)=>Math.exp(-(((i%5)-2)**2+(((i/5)|0)-2)**2)/2))
 for(let y=3;y<n-3;y++)for(let x=3;x<n-3;x++){
  const c=y*n+x,cx=gx[c],cy=gy[c];let sw=0,sx=0,sy=0
  for(let j=-2;j<=2;j++)for(let i=-2;i<=2;i++){
   const d=c+j*n+i,dx=gx[d]-cx,dy=gy[d]-cy,w=spatial[(j+2)*5+i+2]*Math.exp(-(dx*dx+dy*dy)*w2)
   sw+=w;sx+=w*gx[d];sy+=w*gy[d]
  }
  ox[c]=sx/sw;oy[c]=sy/sw
 }
 return [ox,oy]
}
// Feature-preserving DEM smoothing (Sun et al. 2007; Stevenson et al. 2010,
// as in WhiteboxTools): smooth the surface normals over a window, mixing in
// only neighbours within `threshold` degrees (weight (nᵢ·nⱼ − cos T)²), then
// move each height towards the planes of its 8 neighbours' smoothed normals,
// `iterations` times, at most `maxChange` metres in total. Returns heights.
function featurePreserving(u,n,spacing,{window,threshold,iterations,maxChange}){
 const N=n*n,r=window>>1,T=Math.cos(threshold*Math.PI/180)
 const [gx,gy]=horn(u,n),nx=new Float32Array(N),ny=new Float32Array(N),nz=new Float32Array(N)
 for(let c=0;c<N;c++){const a=-gx[c]/spacing,b=-gy[c]/spacing,l=Math.hypot(a,b,1);nx[c]=a/l;ny[c]=b/l;nz[c]=1/l}
 const sx=new Float32Array(N),sy=new Float32Array(N),sz=new Float32Array(N).fill(1)
 for(let y=r+1;y<n-r-1;y++)for(let x=r+1;x<n-r-1;x++){
  const c=y*n+x,ax=nx[c],ay=ny[c],az=nz[c];let wx=0,wy=0,wz=0
  for(let j=-r;j<=r;j++)for(let i=-r;i<=r;i++){
   const d=c+j*n+i,dot=ax*nx[d]+ay*ny[d]+az*nz[d]
   if(dot<=T)continue
   const w=(dot-T)**2;wx+=w*nx[d];wy+=w*ny[d];wz+=w*nz[d]
  }
  const l=Math.hypot(wx,wy,wz);sx[c]=wx/l;sy[c]=wy/l;sz[c]=wz/l
 }
 // Height update: neighbour j's plane predicts z at i as z_j + g_j·(i − j).
 const px=new Float32Array(N),py=new Float32Array(N)
 for(let c=0;c<N;c++){px[c]=-sx[c]/sz[c]*spacing;py[c]=-sy[c]/sz[c]*spacing}
 let z=u.slice(),next=u.slice()
 for(let it=0;it<iterations;it++){
  for(let y=r+2;y<n-r-2;y++)for(let x=r+2;x<n-r-2;x++){
   const c=y*n+x;let sum=0,count=0
   for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
    if(!i&&!j)continue
    const d=c+j*n+i
    if(sx[c]*sx[d]+sy[c]*sy[d]+sz[c]*sz[d]<=T)continue
    sum+=z[d]-px[d]*i-py[d]*j;count++
   }
   next[c]=count?Math.max(u[c]-maxChange,Math.min(u[c]+maxChange,sum/count)):z[c]
  }
  ;[z,next]=[next,z]
 }
 return z
}
// Slope from the next coarser elevation tile: heights averaged 2×2, Horn on
// that grid, gradient interpolated bilinearly back to the fine pixels.
function coarserHorn(u,n,h,spacing){
 const m=n>>1,v=new Float32Array(m*m)
 for(let Y=0;Y<m;Y++)for(let X=0;X<m;X++){const c=2*Y*n+2*X;v[Y*m+X]=(u[c]+u[c+1]+u[c+n]+u[c+n+1])/4}
 const [gx,gy]=horn(v,m),out=new Float32Array(65536)
 for(let y=0;y<256;y++){
  const fy=(y+h+.5)/2-.5,Y=Math.floor(fy),ty=fy-Y,s=spacing[y]
  for(let x=0;x<256;x++){
   const fx=(x+h+.5)/2-.5,X=Math.floor(fx),tx=fx-X,c=Y*m+X
   const lerp=g=>(g[c]*(1-tx)+g[c+1]*tx)*(1-ty)+(g[c+m]*(1-tx)+g[c+m+1]*tx)*ty
   out[y*256+x]=Math.atan(Math.hypot(lerp(gx),lerp(gy))/2/s)*DEG
  }
 }
 return out
}
// Vector ROF: min ½|g−g0|² + α·TV(g) over both gradient components (coupled
// isotropic TV), accelerated Chambolle–Pock. α in metres/pixel.
function tvGradient(g0x,g0y,n,alpha,iterations){
 const N=n*n,ux=g0x.slice(),uy=g0y.slice(),bx=ux.slice(),by=uy.slice()
 const p=[new Float32Array(N),new Float32Array(N),new Float32Array(N),new Float32Array(N)]
 let tau=1/Math.sqrt(8),sigma=1/Math.sqrt(8)
 for(let it=0;it<iterations;it++){
  for(let y=0;y<n;y++)for(let x=0;x<n;x++){
   const c=y*n+x,ex=x<n-1?1:0,ey=y<n-1?n:0
   const a=p[0][c]+sigma*(bx[c+ex]-bx[c]),b=p[1][c]+sigma*(bx[c+ey]-bx[c])
   const e=p[2][c]+sigma*(by[c+ex]-by[c]),f=p[3][c]+sigma*(by[c+ey]-by[c])
   const m=Math.max(1,Math.sqrt(a*a+b*b+e*e+f*f)/alpha)
   p[0][c]=a/m;p[1][c]=b/m;p[2][c]=e/m;p[3][c]=f/m
  }
  const theta=1/Math.sqrt(1+2*tau),nt=tau*theta,ns=sigma/theta
  for(let y=0;y<n;y++)for(let x=0;x<n;x++){
   const c=y*n+x
   const dx=(x<n-1?p[0][c]:0)-(x?p[0][c-1]:0)+(y<n-1?p[1][c]:0)-(y?p[1][c-n]:0)
   const dy=(x<n-1?p[2][c]:0)-(x?p[2][c-1]:0)+(y<n-1?p[3][c]:0)-(y?p[3][c-n]:0)
   const nx=(ux[c]+tau*dx+tau*g0x[c])/(1+tau),ny=(uy[c]+tau*dy+tau*g0y[c])/(1+tau)
   bx[c]=nx+theta*(nx-ux[c]);by[c]=ny+theta*(ny-uy[c]);ux[c]=nx;uy[c]=ny
  }
  tau=nt;sigma=ns
 }
 return [ux,uy]
}
// TGV²-L2 denoising of heights, Chambolle–Pock (Bredies et al.); returns the
// gradient field w (piecewise smooth slope).
function tgv2(f,n,alpha1,alpha0,iterations){
 const N=n*n,u=f.slice(),ub=f.slice(),w1=new Float32Array(N),w2=new Float32Array(N),wb1=new Float32Array(N),wb2=new Float32Array(N)
 const p1=new Float32Array(N),p2=new Float32Array(N),q11=new Float32Array(N),q12=new Float32Array(N),q22=new Float32Array(N)
 const tau=1/Math.sqrt(12),sigma=1/Math.sqrt(12)
 for(let it=0;it<iterations;it++){
  for(let y=0;y<n;y++)for(let x=0;x<n;x++){
   const c=y*n+x,hx=x<n-1,hy=y<n-1
   let a=p1[c]+sigma*((hx?ub[c+1]-ub[c]:0)-wb1[c]),b=p2[c]+sigma*((hy?ub[c+n]-ub[c]:0)-wb2[c])
   let m=Math.max(1,Math.hypot(a,b)/alpha1);p1[c]=a/m;p2[c]=b/m
   // Symmetrised gradient of w with backward differences.
   const e11=x?wb1[c]-wb1[c-1]:0,e22=y?wb2[c]-wb2[c-n]:0,e12=((y?wb1[c]-wb1[c-n]:0)+(x?wb2[c]-wb2[c-1]:0))/2
   a=q11[c]+sigma*e11;b=q22[c]+sigma*e22;const d=q12[c]+sigma*e12
   m=Math.max(1,Math.sqrt(a*a+b*b+2*d*d)/alpha0);q11[c]=a/m;q22[c]=b/m;q12[c]=d/m
  }
  for(let y=0;y<n;y++)for(let x=0;x<n;x++){
   const c=y*n+x
   const div=(x<n-1?p1[c]:0)-(x?p1[c-1]:0)+(y<n-1?p2[c]:0)-(y?p2[c-n]:0)
   const un=(u[c]+tau*div+tau*f[c])/(1+tau)
   ub[c]=2*un-u[c];u[c]=un
   // div_h q = −(adjoint of the backward symmetrised gradient): forward
   // differences, with the boundary terms of that adjoint.
   const d1=(x<n-1?q11[c+1]:0)-(x?q11[c]:0)+(y<n-1?q12[c+n]:0)-(y?q12[c]:0)
   const d2=(x<n-1?q12[c+1]:0)-(x?q12[c]:0)+(y<n-1?q22[c+n]:0)-(y?q22[c]:0)
   const n1=w1[c]+tau*(p1[c]+d1),n2=w2[c]+tau*(p2[c]+d2)
   wb1[c]=2*n1-w1[c];wb2[c]=2*n2-w2[c];w1[c]=n1;w2[c]=n2
  }
 }
 return [w1,w2]
}

const methods=[
 {name:'central (current)',halo:1,run:(u,n,h,s)=>slopeOf(...central(u,n),n,h,s)},
 {name:'Horn 3×3',halo:1,run:(u,n,h,s)=>slopeOf(...horn(u,n),n,h,s)},
 {name:'Sobel 5×5',halo:2,run:(u,n,h,s)=>slopeOf(...separable5(u,n,SOBEL5),n,h,s)},
 {name:'Farid 5×5',halo:2,run:(u,n,h,s)=>slopeOf(...separable5(u,n,FARID5),n,h,s)},
 {name:'plane fit 5×5',halo:2,run:(u,n,h,s)=>slopeOf(...fit5(u,n),n,h,s)},
...[.7,1,1.5].map(sigma=>({name:`Gaussian σ=${sigma} + Horn`,halo:Math.ceil(3*sigma)+1,run:(u,n,h,s)=>slopeOf(...horn(gaussian(u,n,sigma),n),n,h,s)})),
 {name:'Gaussian σ=1 + central',halo:4,run:(u,n,h,s)=>slopeOf(...central(gaussian(u,n,1),n),n,h,s)},
 {name:'Gaussian σ=2 + central',halo:7,run:(u,n,h,s)=>slopeOf(...central(gaussian(u,n,2),n),n,h,s)},
 {name:'feature-preserving 11×11, 15°, ×3 + Horn',halo:10,run:(u,n,h,s)=>slopeOf(...horn(featurePreserving(u,n,s[128],{window:11,threshold:15,iterations:3,maxChange:.5}),n),n,h,s)},
 {name:'feature-preserving 5×5, 15°, ×3 + Horn',halo:7,run:(u,n,h,s)=>slopeOf(...horn(featurePreserving(u,n,s[128],{window:5,threshold:15,iterations:3,maxChange:.5}),n),n,h,s)},
 {name:'z13 Horn (2×2 average)',halo:4,run:(u,n,h,s)=>coarserHorn(u,n,h,s)},
 {name:'Horn + bilateral 5×5',halo:3,run:(u,n,h,s)=>slopeOf(...bilateral(...horn(u,n),n,s[128],.1),n,h,s)},
 ...[[.05,10],[.05,25],[.03,10]].map(([a,k])=>({name:`Horn + vector TV α=${a} ×${k}`,halo:16,run:(u,n,h,s)=>slopeOf(...tvGradient(...horn(u,n),n,a*s[128],k),n,h,s)})),
 ...[50,150].map(k=>({name:`TGV² ×${k}`,halo:16,run:(u,n,h,s)=>slopeOf(...tgv2(u,n,.5,1,k),n,h,s)})),
]

// Benchmark tiles: all whose 16-pixel halo lies inside the mosaic.
const tiles=[];for(let ty=1;ty<tilesPerSide-1;ty++)for(let tx=1;tx<tilesPerSide-1;tx++)tiles.push([tx,ty])
const rounds=3,results=[]
{ // padHeights itself (the job's new step), 9 tiles → 258².
 const parts=tiles.map(([tx,ty])=>[-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>padded(tx+dx,ty+dy,0))))
 for(const p of parts)padHeights(p,1)
 const t=performance.now();for(let r=0;r<10;r++)for(const p of parts)padHeights(p,1)
 console.log(`padHeights (halo 1): ${((performance.now()-t)/10/parts.length).toFixed(3)} ms/tile`)
}
const reference=new Map(),only=process.env.METHODS?new RegExp(process.env.METHODS):null
for(const m of methods){
 if(only&&m!==methods[0]&&!only.test(m.name))continue // METHODS=<regex>: the reference plus matches
 const inputs=tiles.map(([tx,ty])=>({u:padded(tx,ty,m.halo),s:spacings(ty),tx,ty}))
 const n=256+2*m.halo
 for(const i of inputs.slice(0,3))m.run(i.u,n,m.halo,i.s) // warm-up
 const times=[];let outputs
 for(let r=0;r<rounds;r++){
  outputs=[];const t=performance.now()
  for(const i of inputs)outputs.push(m.run(i.u,n,m.halo,i.s))
  times.push((performance.now()-t)/inputs.length)
 }
 times.sort((a,b)=>a-b)
 // Quality read: roughness = mean |Δ slope| between 4-neighbours; steep =
 // share of pixels ≥ 30°; band changes vs the current estimator.
 let rough=0,count=0,steep=0,changed=0
 const band=d=>d<15?-1:Math.min(6,Math.floor((d-15)/5))
 outputs.forEach((o,k)=>{
  if(!reference.has(k))reference.set(k,o)
  const ref=reference.get(k)
  for(let y=0;y<255;y++)for(let x=0;x<255;x++){const c=y*256+x;rough+=Math.abs(o[c+1]-o[c])+Math.abs(o[c+256]-o[c]);count+=2}
  for(let c=0;c<65536;c++){if(o[c]>=30)steep++;if(band(o[c])!==band(ref[c]))changed++}
 })
 const px=outputs.length*65536
 results.push({method:m.name,halo:m.halo,msPerTile:+times[1].toFixed(2),roughnessDeg:+(rough/count).toFixed(3),steepShare:+(steep/px).toFixed(4),bandChanged:+(changed/px).toFixed(4)})
 console.log(results.at(-1))
 if(outDir){fs.mkdirSync(outDir,{recursive:true});const k=Math.floor(outputs.length/2)
  fs.writeFileSync(`${outDir}/${m.name.replace(/[^a-z0-9]+/gi,'_')}.f32`,Buffer.from(outputs[k].buffer))}
}
console.table(results)
