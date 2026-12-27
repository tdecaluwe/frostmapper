// Coarse proposals and certified lower bounds for the exact 8 m graph.
#define FROSTMAPPER_ADAPTIVE_TRIANGLES_NO_MAIN
#include "routing-adaptive-triangles.cpp"
#include <numeric>

namespace {
constexpr std::uint64_t CoarseMagic=0x31455352414f4346ULL;
struct EdgeFloor {std::uint32_t cost=UINT32_MAX,excess=UINT32_MAX;};
struct CellFloor {
 float low,high,mean;
 std::array<EdgeFloor,4> edges;
};

double unpackFloor(std::uint32_t code){
 const std::uint64_t raw=std::uint64_t(code)<<32;
 double result;
 std::memcpy(&result,&raw,sizeof(result));
 return result;
}
std::uint32_t packFloor(double cost){
 return std::uint32_t(bits(std::max(0.0,cost)*(1-1e-12))>>32);
}
double endpointFloor(int u,int v,int n,double zu,double zv,const Metric& metric){
 const int dx=std::abs(u%n-v%n),dy=std::abs(u/n-v/n),diag=std::min(dx,dy);
 return diag*DIAG+(std::max(dx,dy)-diag)*STEP+metric.elevation*std::abs(zu-zv);
}
std::array<std::uint64_t,3> coarseMetric(const Metric& metric){
 return {bits(metric.elevation),bits(metric.grade),bits(metric.track)};
}

struct Coarse {
 const int n,step,across;
 std::vector<CellFloor> cells;
 Coarse(int width,int stride):n(width),step(stride),across((n+step-1)/step){}
 int cell(int x,int y)const{return (y/step)*across+x/step;}
 int adjacent(int u,int k)const{
  const int x=u%across+DX[k],y=u/across+DY[k];
  return x<0||x>=across||y<0||y>=across?-1:y*across+x;
 }
 int representedEdge(int u,int v)const{
  if(u/across==v/across)return 0;
  if(v%across==u%across)return 1;
  if(v%across>u%across)return 2;
  return 3;
 }
 void build(const Raster& raster,bool withBounds){
  cells.resize(across*across);
  const auto& metric=raster.file.metric;
  #pragma omp parallel for schedule(static)
  for(int id=0;id<int(cells.size());id++){
   auto& out=cells[id];
   const int x0=id%across*step,y0=id/across*step;
   const int x1=std::min(n,x0+step),y1=std::min(n,y0+step);
   double sum=0;
   out.low=INFINITY;out.high=-INFINITY;
   for(int y=y0;y<y1;y++)for(int x=x0;x<x1;x++){
    const float height=raster.heights[y*n+x];
    out.low=std::min(out.low,height);out.high=std::max(out.high,height);
    sum+=height;
   }
   out.mean=sum/((x1-x0)*(y1-y0));
   if(!withBounds)continue;
   const auto visit=[&](int x,int y){
    const int u=y*n+x;
    const double z=raster.heights[u];
    const double a=Metric::penalty(raster.grade(x,y),metric.grade);
    for(int k=0;k<8;k++){
     const int xx=x+DX[k],yy=y+DY[k];
     if(xx<0||xx>=n||yy<0||yy>=n)continue;
     const int to=cell(xx,yy);
     // Each undirected crossing is stored on the region with the smaller ID.
     if(to<=id)continue;
     const double dz=std::abs(z-raster.heights[yy*n+xx]);
     const double b=Metric::penalty(raster.grade(xx,yy),metric.grade);
     const double length=k%4<2?STEP:DIAG;
     const double cost=exactEdge(metric,dz,length,a,b);
     auto& bound=out.edges[representedEdge(id,to)];
     bound.cost=std::min(bound.cost,packFloor(cost));
     bound.excess=std::min(bound.excess,packFloor(std::max(0.0,(cost-(length+metric.elevation*dz))-cost*1e-12)));
    }
   };
   for(int x=x0;x<x1;x++)visit(x,y1-1);
   if(x1-x0>1)for(int y=y0;y<y1-1;y++)visit(x1-1,y);
   for(int y=y0;y<y1-1;y++)visit(x0,y);
  }
 }
 void save(const char* file,const Metric& metric,bool withBounds)const{
  std::ofstream out(file,std::ios::binary);
  const auto m=coarseMetric(metric);
  const std::uint64_t header[]={CoarseMagic,std::uint64_t(n),std::uint64_t(step),
    m[0],m[1],m[2],std::uint64_t(withBounds)};
  out.write(reinterpret_cast<const char*>(header),sizeof(header));
  if(withBounds)write(out,cells);
  else {
   std::vector<float> means;
   for(const auto& c:cells)means.push_back(c.mean);
   write(out,means);
  }
  out.close();
  if(!out)throw std::runtime_error("Could not write coarse data");
 }
 bool load(const char* file,const Metric& metric){
  std::ifstream in(file,std::ios::binary);
  std::uint64_t h[7]{};
  in.read(reinterpret_cast<char*>(h),sizeof(h));
  const auto m=coarseMetric(metric);
  if(!in||h[0]!=CoarseMagic||h[1]!=std::uint64_t(n)||h[2]!=std::uint64_t(step)||h[6]>1||
     (h[6]&&(h[3]!=m[0]||h[4]!=m[1]||h[5]!=m[2])))throw std::runtime_error("Incompatible coarse data");
  const size_t count=size_t(across)*across;
  if(h[6])read(in,cells,count,false);
  else{
   std::vector<float> mean;
   read(in,mean,count,false);
   cells.resize(count);
   for(size_t i=0;i<count;i++)cells[i].mean=mean[i];
  }
  if(in.peek()!=EOF)throw std::runtime_error("Trailing coarse data");
  return h[6];
 }
};

struct CoarseArc {int to;EdgeFloor bound;};
struct Cuts {
 std::vector<int> region,offsets;
 std::vector<CoarseArc> arcs;
 int count()const{return offsets.size()-1;}
 Cuts(const Coarse& grid,std::vector<int> ownership,int regions):region(std::move(ownership)),offsets(regions+1){
  struct Crossing {int from,to;EdgeFloor bound;};
  std::vector<Crossing> cuts;
  for(int u=0;u<int(region.size());u++)for(int k=0;k<4;k++){
   const auto bound=grid.cells[u].edges[k];
   if(bound.cost==UINT32_MAX)continue;
   const int v=grid.adjacent(u,k);
   if(v<0)throw std::runtime_error("Invalid boundary crossing");
   const int a=region[u],b=region[v];
   if(a!=b)cuts.push_back({std::min(a,b),std::max(a,b),bound});
  }
  std::sort(cuts.begin(),cuts.end(),[](const auto& a,const auto& b){
   return std::tie(a.from,a.to)<std::tie(b.from,b.to);
  });
  size_t unique=0;
  for(const auto& c:cuts){
   if(unique&&cuts[unique-1].from==c.from&&cuts[unique-1].to==c.to){
    auto& b=cuts[unique-1].bound;
    b.cost=std::min(b.cost,c.bound.cost);
    b.excess=std::min(b.excess,c.bound.excess);
   }else cuts[unique++]=c;
  }
  cuts.resize(unique);
  for(const auto& c:cuts){offsets[c.from+1]++;offsets[c.to+1]++;}
  std::partial_sum(offsets.begin(),offsets.end(),offsets.begin());
  arcs.resize(offsets.back());
  auto cursor=offsets;
  for(const auto& c:cuts){
   arcs[cursor[c.from]++]={c.to,c.bound};
   arcs[cursor[c.to]++]={c.from,c.bound};
  }
 }
 std::vector<double> distances(int base,bool excess)const{
  std::vector<double> distance(count(),INF);
  FineQueue queue;
  const int start=region[base];
  queue.emplace(distance[start]=0,start);
  while(!queue.empty()){
   const auto [cost,u]=queue.top();queue.pop();
   if(cost!=distance[u])continue;
   for(int e=offsets[u];e<offsets[u+1];e++){
    const auto [v,b]=arcs[e];
    if(cost>=distance[v])continue;
    const auto w=unpackFloor(excess?b.excess:b.cost);
    const double next=std::max(cost,std::nextafter(cost+w,0.0));
    if(next<distance[v])queue.emplace(distance[v]=next,v);
   }
  }
  return distance;
 }
};

Cuts fixedCuts(const Coarse& data,int group){
 const int across=(data.across+group-1)/group;
 std::vector<int> owners(data.cells.size());
 for(int i=0;i<int(owners.size());i++)owners[i]=(i/data.across/group)*across+i%data.across/group;
 return Cuts(data,std::move(owners),across*across);
}
struct Estimates {
 std::array<std::vector<double>,2> cost,residual;
 Estimates(const Cuts& cuts,const std::array<int,2>& endpoint){
  for(int d=0;d<2;d++){
   cost[d]=cuts.distances(endpoint[d],false);
   residual[d]=cuts.distances(endpoint[d],true);
  }
 }
 double through(int r,double globalFloor)const{
  // Absolute and residual bounds sum separately along a path through r.
  return std::max(cost[0][r]+cost[1][r],globalFloor+residual[0][r]+residual[1][r])*(1-1e-12);
 }
};

Cuts adaptiveCuts(const Coarse& data,const Estimates& estimates,int goalRegion,double endpointCost,double upper,bool limited){
 constexpr int Root=8;
 const int across=(data.across+Root-1)/Root;
 const double initial=std::max(estimates.through(goalRegion,endpointCost),1.0);
 const double focus=std::min(upper,2*initial);
 std::vector<int> owners(data.cells.size());
 int regions=0;
 const auto split=[&](auto&& self,int x,int y,int span,double floor)->void{
  if(x>=data.across||y>=data.across)return;
  const int x1=std::min(x+span,data.across),y1=std::min(y+span,data.across);
  if(span>1&&floor<=focus){
   float low=INFINITY,high=-INFINITY;
   for(int yy=y;yy<y1;yy++)for(int xx=x;xx<x1;xx++){
    const auto& cell=data.cells[yy*data.across+xx];
    low=std::min(low,cell.low);high=std::max(high,cell.high);
   }
   if(high-low>24){
    const int half=span/2;
    for(int dy:{0,half})for(int dx:{0,half})self(self,x+dx,y+dy,half,floor);
    return;
   }
  }
  for(int yy=y;yy<y1;yy++)for(int xx=x;xx<x1;xx++)owners[yy*data.across+xx]=regions;
  regions++;
 };
 std::vector<bool> chosen(across*across,!limited);
 if(limited){
  std::vector<std::pair<double,int>> ranked;
  for(int r=0;r<across*across;r++)ranked.emplace_back(estimates.through(r,endpointCost),r);
  const size_t keep=std::min<size_t>(128,ranked.size());
  std::partial_sort(ranked.begin(),ranked.begin()+keep,ranked.end());
  for(size_t i=0;i<keep;i++)chosen[ranked[i].second]=true;
 }
 for(int ry=0;ry<across;ry++)for(int rx=0;rx<across;rx++){
  const int r=ry*across+rx;
  split(split,rx*Root,ry*Root,Root,chosen[r]?estimates.through(r,endpointCost):INF);
 }
 return Cuts(data,std::move(owners),regions);
}

struct Candidate {double cost=INF,length=0;int expanded=0;};
std::vector<int> coarseRoute(const Coarse& coarse,const Metric& metric,int start,int goal,bool astar){
 std::vector<double> g(coarse.cells.size(),INF);
 std::vector<int> parent(coarse.cells.size(),-1);
 const double step=STEP*coarse.step,diagonal=step*std::sqrt(2.0);
 std::vector<double> penalties(coarse.cells.size(),-1);
 const auto penalty=[&](int u){
  if(penalties[u]>=0)return penalties[u];
  const int x=u%coarse.across,y=u/coarse.across;
  const int left=x?u-1:u,right=x+1<coarse.across?u+1:u;
  const int up=y?u-coarse.across:u,down=y+1<coarse.across?u+coarse.across:u;
  const double dx=(coarse.cells[right].mean-coarse.cells[left].mean)/(std::max(1,right-left)*step);
  const double dy=(coarse.cells[down].mean-coarse.cells[up].mean)/(std::max(1,(down-up)/coarse.across)*step);
  return penalties[u]=Metric::penalty(100*std::hypot(dx,dy),metric.grade);
 };
 const auto h=[&](int u){
  const int dx=std::abs(u%coarse.across-goal%coarse.across);
  const int dy=std::abs(u/coarse.across-goal/coarse.across),d=std::min(dx,dy);
  return astar?(d*diagonal+(std::max(dx,dy)-d)*step+
    metric.elevation*std::abs(double(coarse.cells[u].mean)-coarse.cells[goal].mean))*(1-1e-12):0;
 };
 using Item=std::tuple<double,double,int>;
 std::priority_queue<Item,std::vector<Item>,std::greater<>> pending;
 g[start]=0;
 pending.emplace(h(start),0,start);
 while(!pending.empty()){
  const auto [f,tie,u]=pending.top();pending.pop();
  const double d=astar?-tie:tie;
  if(d!=g[u])continue;
  if(u==goal)break;
  for(int i=0;i<8;i++){
   const int v=coarse.adjacent(u,i);
   if(v<0||g[v]<=d)continue;
   const double dz=std::abs(double(coarse.cells[u].mean)-coarse.cells[v].mean);
   const double cost=exactEdge(metric,dz,i%4<2?step:diagonal,penalty(u),penalty(v));
   if(d+cost<g[v]){
    g[v]=d+cost;
    pending.emplace(g[v]+h(v),astar?-g[v]:g[v],v);
    parent[v]=u;
   }
  }
 }
 std::vector<int> path;
 for(int u=goal;u>=0;u=parent[u])path.push_back(u);
 if(path.back()!=start)throw std::runtime_error("No coarse route");
 return path;
}

std::pair<double,double> traceFine(BidirPages& grid,int direction,int node,int endpoint,bool reverse){
 double length=0;
 std::vector<double> costs;
 for(int v=node;v!=endpoint;){
  const int x=v%grid.n,y=v/grid.n,cell=FineGrid::index(x,y),page=grid.pageId(x,y);
  const int k=grid.labels[direction][page]->parent[cell];
  if(k<0||costs.size()>=grid.raster.file.size())throw std::runtime_error("Invalid fine-grid path");
  const int px=x-DX[k],py=y-DY[k];
  const auto [z,a]=grid.sample(page,cell);
  const auto [pz,b]=grid.sample(grid.pageId(px,py),FineGrid::index(px,py));
  const double step=k%4<2?STEP:DIAG;
  length+=step;
  costs.push_back(exactEdge(grid.raster.file.metric,std::abs(z-pz),step,a,b));
  v=py*grid.n+px;
 }
 if(reverse)std::reverse(costs.begin(),costs.end());
 return {std::accumulate(costs.begin(),costs.end(),0.0),length};
}

Candidate corridor(const Raster& raster,const Coarse& guide,int start,int goal,int halo,bool fast){
 const int n=raster.file.width;
 const auto& metric=raster.file.metric;
 const auto path=coarseRoute(guide,metric,guide.cell(start%n,start/n),guide.cell(goal%n,goal/n),fast);
 std::vector<bool> allowed(guide.cells.size());
 for(int p:path)for(int y=std::max(0,p/guide.across-halo);y<std::min(guide.across,p/guide.across+halo+1);y++)
  for(int x=std::max(0,p%guide.across-halo);x<std::min(guide.across,p%guide.across+halo+1);x++)
   allowed[y*guide.across+x]=true;
 BidirPages grid(raster,true);
 grid.set(0,grid.pageId(start%n,start/n),FineGrid::index(start%n,start/n),0,-1);
 const auto heuristic=[&](int u){
  return endpointFloor(u,goal,n,raster.heights[u],raster.heights[goal],metric);
 };
 using Item=std::tuple<double,double,int>;
 std::priority_queue<Item,std::vector<Item>,std::greater<>> q;
 q.emplace(heuristic(start),0,start);
 Candidate result;
 while(!q.empty()&&result.expanded<1000000){
  const auto [f,g,u]=q.top();q.pop();
  const int x=u%n,y=u/n,page=grid.pageId(x,y),cell=FineGrid::index(x,y);
  if(g!=grid.cost(0,page,cell))continue;
  result.expanded++;
  if(u==goal){
   const auto [cost,length]=traceFine(grid,0,goal,start,true);
   if(std::abs(cost-g)>1e-10*g)throw std::runtime_error("Coarse corridor witness disagrees");
   result.cost=cost;result.length=length;
   return result;
  }
  const auto [z,a]=grid.sample(page,cell);
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<0||xx>=n||yy<0||yy>=n||!allowed[guide.cell(xx,yy)])continue;
   const int pp=grid.pageId(xx,yy),cc=FineGrid::index(xx,yy),v=yy*n+xx;
   const double old=grid.cost(0,pp,cc);
   if(g>=old)continue;
   const auto [vz,b]=grid.sample(pp,cc);
   const double next=g+exactEdge(metric,std::abs(z-vz),k%4<2?STEP:DIAG,a,b);
   if(next>=old)continue;
   grid.set(0,pp,cc,next,k);
   q.emplace(next+heuristic(v)*(1-1e-12),next,v);
  }
 }
 return result;
}

struct Certificate {
 double cost,length,firstMs;
 int expanded,pages;
 std::uint64_t rejected=0;
};
Certificate certify(const Raster& raster,const Coarse* base,const Cuts* cuts,const Estimates* estimate,
                    std::array<int,2> endpoint,Candidate seed,Clock::time_point begin,double firstMs){
 if(endpoint[0]==endpoint[1])return {0,0,0,0,0,0};
 const int n=raster.file.width;
 const auto& metric=raster.file.metric;
 const auto room=endpointFloor(endpoint[0],endpoint[1],n,raster.heights[endpoint[0]],raster.heights[endpoint[1]],metric);
 std::vector<double> through;
 if(estimate){
  through.resize(cuts->count());
  for(int i=0;i<int(through.size());i++)through[i]=estimate->through(i,room);
 }
 const auto lower=[&](int d,int u,int r){
  const int v=endpoint[1-d];
  const auto floor=endpointFloor(u,v,n,raster.heights[u],raster.heights[v],metric);
  if(!estimate)return floor*(1-1e-12);
  return std::max(estimate->cost[1-d][r],floor+estimate->residual[1-d][r])*(1-1e-12);
 };
 BidirPages grid(raster,true);
 std::array<FineQueue,2> pending;
 std::array<int,2> expanded{};
 for(int d=0;d<2;d++){
  const int v=endpoint[d],x=v%n,y=v/n;
  grid.set(d,grid.pageId(x,y),FineGrid::index(x,y),0,-1);
  pending[d].emplace(0,v);
 }
 double best=seed.cost;
 int meet=-1;
 std::uint64_t rejected=0;
 for(;;){
  for(int d=0;d<2;d++){
   auto& q=pending[d];
   while(!q.empty()){
    const auto [g,u]=q.top();
    const int x=u%n,y=u/n;
    if(g==grid.cost(d,grid.pageId(x,y),FineGrid::index(x,y)))break;
    q.pop();
   }
  }
  if(pending[0].empty()||pending[1].empty())break;
  // A path that improves the incumbent could not have had a prefix pruned.
  if(std::isfinite(best)&&static_cast<long double>(pending[0].top().first)+pending[1].top().first>=best)break;
  const int d=expanded[0]<=expanded[1]?0:1;
  auto& q=pending[d];
  const auto [g,u]=q.top();q.pop();
  expanded[d]++;
  const int x=u%n,y=u/n,r=cuts?cuts->region[base->cell(x,y)]:0;
  const double limit=best*(1+1e-12);
  if(std::isfinite(best)&&((estimate&&through[r]>limit)||g+lower(d,u,r)>limit)){rejected++;continue;}
  const auto [z,a]=grid.sample(grid.pageId(x,y),FineGrid::index(x,y));
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<0||xx>=n||yy<0||yy>=n)continue;
   const int page=grid.pageId(xx,yy),cell=FineGrid::index(xx,yy),v=yy*n+xx;
   const auto old=grid.cost(d,page,cell);
   if(g>=old)continue;
   const int rr=cuts?cuts->region[base->cell(xx,yy)]:0;
   if(estimate&&through[rr]>best*(1+1e-12)){rejected++;continue;}
   const auto [vz,b]=grid.sample(page,cell);
   const double next=g+exactEdge(metric,std::abs(z-vz),k%4<2?STEP:DIAG,a,b);
   if(next>=old)continue;
   const double candidate=next+grid.cost(1-d,page,cell);
   if(candidate<best){
    if(!std::isfinite(best))firstMs=milliseconds(begin);
    best=candidate;meet=v;
   }
   if(std::isfinite(best)&&next+lower(d,v,rr)>best*(1+1e-12)&&meet!=v){rejected++;continue;}
   grid.set(d,page,cell,next,k);
   q.emplace(next,v);
  }
 }
 if(meet<0){
  if(!std::isfinite(seed.cost))throw std::runtime_error("No verified route");
  return {seed.cost,seed.length,firstMs,expanded[0]+expanded[1],grid.allocated,rejected};
 }
 const auto [f,firstLength]=traceFine(grid,0,meet,endpoint[0],true);
 const auto [b,secondLength]=traceFine(grid,1,meet,endpoint[1],false);
 const double cost=f+b;
 if(std::abs(cost-best)>1e-10*best)throw std::runtime_error("Fine path witness disagrees");
 return {cost,firstLength+secondLength,firstMs,expanded[0]+expanded[1],grid.allocated,rejected};
}

Certificate certifyAStar(const Raster& raster,const Coarse& base,const Cuts& cuts,const Estimates& estimates,
                         int start,int goal,Candidate seed,Clock::time_point begin,double firstMs){
 const int n=raster.file.width;
 const auto& metric=raster.file.metric;
 const auto potential=[&](int u){
  const int r=cuts.region[base.cell(u%n,u/n)];
  const auto floor=endpointFloor(u,goal,n,raster.heights[u],raster.heights[goal],metric);
  return std::max(estimates.cost[1][r],floor+estimates.residual[1][r])*(1-1e-12);
 };
 BidirPages grid(raster,true);
 using Item=std::tuple<double,double,int>;
 std::priority_queue<Item,std::vector<Item>,std::greater<>> q;
 grid.set(0,grid.pageId(start%n,start/n),FineGrid::index(start%n,start/n),0,-1);
 q.emplace(potential(start),0,start);
 int expanded=0;
 std::uint64_t pruned=0;
 while(!q.empty()){
  const auto [f,tie,u]=q.top();q.pop();
  const double g=-tie;
  if(f>seed.cost*(1+1e-12))break;
  const int x=u%n,y=u/n,page=grid.pageId(x,y),cell=FineGrid::index(x,y);
  if(g!=grid.cost(0,page,cell))continue;
  expanded++;
  if(u==goal){
   const auto [cost,length]=traceFine(grid,0,u,start,true);
   if(std::abs(cost-g)>1e-10*g)throw std::runtime_error("A* route witness disagrees");
   if(seed.cost<cost)return {seed.cost,seed.length,firstMs,expanded,grid.allocated,pruned};
   return {cost,length,seed.cost<INF?firstMs:milliseconds(begin),expanded,grid.allocated,pruned};
  }
  const auto [z,a]=grid.sample(page,cell);
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<0||xx>=n||yy<0||yy>=n)continue;
   const int pp=grid.pageId(xx,yy),cc=FineGrid::index(xx,yy),v=yy*n+xx;
   const double old=grid.cost(0,pp,cc);
   if(g>=old)continue;
   const auto [vz,b]=grid.sample(pp,cc);
   const double next=g+exactEdge(metric,std::abs(z-vz),k%4<2?STEP:DIAG,a,b);
   if(next>=old)continue;
   const double priority=next+potential(v);
   if(priority>seed.cost*(1+1e-12)){pruned++;continue;}
   grid.set(0,pp,cc,next,k);
   q.emplace(priority,-next,v);
  }
 }
 if(!std::isfinite(seed.cost))throw std::runtime_error("A* found no fine route");
 return {seed.cost,seed.length,firstMs,expanded,grid.allocated,pruned};
}

int coarseMain(int argc,char** argv){
 if(argc<6)throw std::runtime_error(
  "usage: coarse terrain.npy width stride data build-guide|build-cuts | mode guide count first guideStride");
 const int n=std::stoi(argv[2]),step=std::stoi(argv[3]);
 if(n<2||n>20000||step<2||step>64)throw std::runtime_error("Invalid raster size or spacing");
 const std::string mode=argv[5];
 const auto begin=Clock::now();
 Raster raster(argv[1],n);
 Coarse base(n,step);
 if(mode=="build-cuts"||mode=="build-guide"){
  if(argc!=6)throw std::runtime_error("Unexpected build arguments");
  const bool cuts=mode=="build-cuts";
  base.build(raster,cuts);
  base.save(argv[4],raster.file.metric,cuts);
  struct rusage stats{};getrusage(RUSAGE_SELF,&stats);
  std::cout<<"build_ms="<<milliseconds(begin)<<" cells="<<base.cells.size()<<" process_peak_kib="<<stats.ru_maxrss<<std::endl;
  return 0;
 }
 if(argc!=10)throw std::runtime_error("Expected guide file, count, first, and guide stride");
 const bool astar=mode=="guided"||mode=="guided-adaptive"||mode=="guided-combined";
 const bool fast=mode=="corridor-astar"||mode=="combined-fast";
 const bool limited=mode=="adaptive-limited"||mode=="combined-fast";
 const bool proposal=fast||mode=="corridor"||mode=="combined"||mode=="combined-fixed"||mode=="guided-combined"||mode=="guided-adaptive";
 const bool adapt=limited||mode=="adaptive"||mode=="combined"||mode=="guided-adaptive";
 const bool bounds=adapt||astar||mode=="fixed"||mode=="combined-fixed";
 if(!bounds&&!proposal&&mode!="control")throw std::runtime_error("Unknown query mode");
 std::unique_ptr<Cuts> fixed;
 if(bounds){
  if(!base.load(argv[4],raster.file.metric))throw std::runtime_error("Expected stored crossing bounds");
  fixed=std::make_unique<Cuts>(fixedCuts(base,adapt?8:1));
 }
 const int guideStride=std::stoi(argv[9]);
 if(guideStride<2||guideStride>64)throw std::runtime_error("Invalid guide spacing");
 Coarse guide(n,guideStride);
 if(proposal)guide.load(argv[6],raster.file.metric);
 const int last=std::stoi(argv[7]),first=std::stoi(argv[8]);
 const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},{83,15,15,80},
  {12,12,84,85},{17,81,89,32},{31,42,49,54},{73,27,61,41},{18,75,39,64},
  {56,76,79,85},{27,15,65,34},{78,49,46,74}};
 if(first<0||last<=first||last>12)throw std::runtime_error("Invalid route range");
 std::cout<<"load_ms="<<milliseconds(begin)<<" mode="<<mode<<" base_stride="<<step<<std::endl;
 for(int i=first;i<last;i++){
  const auto started=Clock::now();
  const auto& p=pairs[i];
  const int sx=p[0]*(n-1)/100,sy=p[1]*(n-1)/100,gx=p[2]*(n-1)/100,gy=p[3]*(n-1)/100;
  const int start=sy*n+sx,goal=gy*n+gx;
  Candidate seed;
  if(proposal)seed=corridor(raster,guide,start,goal,2,fast);
  const double seedMs=proposal?milliseconds(started):0;
  std::unique_ptr<Estimates> estimates;
  std::unique_ptr<Cuts> adaptive;
  const Cuts* active=fixed.get();
  if(bounds){
   const std::array<int,2> endpoints{base.cell(sx,sy),base.cell(gx,gy)};
   estimates=std::make_unique<Estimates>(*active,endpoints);
   if(adapt){
    const double floor=endpointFloor(start,goal,n,raster.heights[start],raster.heights[goal],raster.file.metric);
    adaptive=std::make_unique<Cuts>(adaptiveCuts(base,*estimates,active->region[endpoints[1]],floor,seed.cost,limited));
    active=adaptive.get();
    estimates=std::make_unique<Estimates>(*active,endpoints);
   }
  }
  const double lowerMs=milliseconds(started)-seedMs;
  const auto solved=astar?certifyAStar(raster,base,*active,*estimates,start,goal,seed,started,seedMs):
   certify(raster,bounds?&base:nullptr,active,estimates.get(),{start,goal},seed,started,seedMs);
  std::cout<<std::setprecision(15)<<"pair="<<i<<" start="<<sx<<","<<sy<<" goal="<<gx<<","<<gy
   <<" cost="<<solved.cost<<" track_km="<<solved.length/1000<<" index_ms="<<milliseconds(started)
   <<" first_ms="<<solved.firstMs<<" proposal_ms="<<seedMs<<" proposal_cost="<<seed.cost
   <<" proposal_nodes="<<seed.expanded<<" lower_ms="<<lowerMs
   <<" lower_start="<<(active?estimates->through(active->region[base.cell(sx,sy)],
       endpointFloor(start,goal,n,raster.heights[start],raster.heights[goal],raster.file.metric)):0)
   <<" regions="<<(active?active->count():0)<<" index_nodes="<<solved.expanded
   <<" fine_pages="<<solved.pages<<" pruned="<<solved.rejected<<std::endl;
 }
 struct rusage stats{};getrusage(RUSAGE_SELF,&stats);
 std::cout<<"process_peak_kib="<<stats.ru_maxrss<<std::endl;
 return 0;
}
}

int main(int argc,char** argv){
 try{return coarseMain(argc,argv);}
 catch(const std::exception& error){std::cerr<<error.what()<<std::endl;return 2;}
}
