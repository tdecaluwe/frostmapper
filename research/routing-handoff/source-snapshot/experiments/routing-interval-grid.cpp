// Route on the exact grid using only the interval archive and elevation raster.
#define FROSTMAPPER_INTERVAL_SEARCH_NO_MAIN
#include "routing-interval-search.cpp"
#define FROSTMAPPER_RASTER_TYPES_AVAILABLE
#define FROSTMAPPER_ADAPTIVE_TRIANGLES_NO_MAIN
#include "routing-adaptive-triangles.cpp"
#include <climits>

namespace {
struct Gate {
 int x0=INT_MAX,y0=INT_MAX,x1=0,y1=0;
 double z0=INF,z1=-INF,residual=INF,end=INF;

 void include(int x,int y,double z,double h,double remaining){
  x0=std::min(x0,x); y0=std::min(y0,y);
  x1=std::max(x1,x); y1=std::max(y1,y);
  z0=std::min(z0,z); z1=std::max(z1,z);
  end=std::min(end,h);
  residual=remaining;
 }
};
struct TileGates {
 std::vector<int> intervals;
 double residual=INF;
 bool hasGoal=false;
};

Trial intervalGrid(const Raster& raster,const Compact& index,const IntervalBounds& bounds,
                   int sx,int sy,int gx,int gy,bool bounded,size_t arcBudget){
 const auto began=Clock::now();
 const int n=index.t.width,start=sy*n+sx,goal=gy*n+gx;
 const auto& metric=index.t.metric;
 const double gz=raster.heights[goal];
 std::vector<double> remaining;
 const auto h=bounds.toGoal(index,gx,gy,&remaining,arcBudget);
 std::vector<Gate> gates(remaining.size());
 for(int p=0;p<index.portalCount;p++){
  const int u=index.portalNode(p),group=bounds.positions[p];
  gates[group].include(u%n,u/n,bounds.heights[p],h[p],remaining[group]);
 }
 std::vector<TileGates> tiles(index.tiles.size());
 for(size_t i=0;i<tiles.size();i++){
  const auto tile=index.geometry(i);
  auto& out=tiles[i];
  out.hasGoal=tile.x0<=gx&&gx<=tile.x1&&tile.y0<=gy&&gy<=tile.y1;
  for(int u:tile.portals)out.intervals.push_back(bounds.positions[index.portalId(u)]);
  std::sort(out.intervals.begin(),out.intervals.end());
  out.intervals.erase(std::unique(out.intervals.begin(),out.intervals.end()),out.intervals.end());
  for(int g:out.intervals)out.residual=std::min(out.residual,gates[g].residual);
 }
 const double lowerMs=milliseconds(began);
 const int pageCount=(n+PageSide-1)/PageSide;
 std::vector<double> pageBound(pageCount*pageCount,-1);
 const auto potential=[&](int u,int x,int y,int page){
  if(const int p=index.portalId(u);p>=0)return h[p];
  const double floor=floorCost(u,goal,raster.heights[u],gz,n,metric.elevation)*(1-1e-12);
  const auto& tile=tiles[std::min(y/index.side,index.across-1)*index.across+
                         std::min(x/index.side,index.across-1)];
  // A path from another tile must first reach one of its boundary portals.
  // Any within-tile segment has nonnegative reduced cost, so the residual
  // bound at that exit also bounds the residual from the interior.
  if(tile.hasGoal)return floor;
  double& absolute=pageBound[page];
  if(absolute<0){
   const int x0=x/PageSide*PageSide,y0=y/PageSide*PageSide;
   const int x1=std::min(n-1,x0+PageSide-1),y1=std::min(n-1,y0+PageSide-1);
   double z0=INF,z1=-INF;
   for(int yy=y0;yy<=y1;yy++)for(int xx=x0;xx<=x1;xx++){
    const double z=raster.heights[yy*n+xx];
    z0=std::min(z0,z); z1=std::max(z1,z);
   }
   absolute=INF;
   for(int id:tile.intervals){
    const auto& g=gates[id];
    const int dx=std::max({0,g.x0-x1,x0-g.x1}),dy=std::max({0,g.y0-y1,y0-g.y1});
    const int diagonal=std::min(dx,dy);
    const double dz=std::max({0.0,g.z0-z1,z0-g.z1});
    const double cost=diagonal*DIAG+(std::max(dx,dy)-diagonal)*STEP+metric.elevation*dz;
    // The page and gate bounding boxes give an endpoint floor even if the
    // minimum remaining cost occurs at a different sample in the gate.
    absolute=std::min(absolute,roundedAdd(cost*(1-1e-12),g.end,false));
   }
  }
  const double residual=std::isfinite(tile.residual)?tile.residual:0;
  return std::max(absolute,roundedAdd(floor,residual,false));
 };
 const auto search=[&](double weight,double upper){
  BidirPages grid(raster,true);
  using Event=std::tuple<double,double,int>;
  std::priority_queue<Event,std::vector<Event>,std::greater<>> pending;
  const bool candidate=weight>1;
  std::vector<bool> closed(candidate?index.t.size():0);
  const int first=grid.pageId(sx,sy);
  grid.set(0,first,FineGrid::index(sx,sy),0,-1);
  pending.emplace(weight*potential(start,sx,sy,first),0,start);
  int expanded=0;
  while(!pending.empty()){
   const auto [f,g,u]=pending.top();pending.pop();
   const int x=u%n,y=u/n,i=FineGrid::index(x,y),page=grid.pageId(x,y);
   if(g!=grid.cost(0,page,i)||(candidate&&closed[u]))continue;
   if(candidate)closed[u]=true;
   expanded++;
   if(u==goal){
    std::vector<double> edges;
    for(int v=u;v!=start;){
     const int xx=v%n,yy=v/n,j=FineGrid::index(xx,yy),p=grid.pageId(xx,yy);
     const int k=grid.labels[0][p]->parent[j];
     if(k<0||edges.size()>=index.t.size())throw std::runtime_error("Invalid grid route witness");
     const int px=xx-DX[k],py=yy-DY[k];
     const auto [a,ap]=grid.sample(p,j);
     const auto [b,bp]=grid.sample(grid.pageId(px,py),FineGrid::index(px,py));
     edges.push_back(exactEdge(metric,std::abs(a-b),k%4<2?STEP:DIAG,ap,bp));
     v=py*n+px;
    }
    double cost=0;
    for(auto it=edges.rbegin();it!=edges.rend();it++)cost+=*it;
    if(std::abs(cost-g)>1e-10*g)throw std::runtime_error("Grid route witness disagrees");
    return Trial{{g,expanded,milliseconds(began)},lowerMs,grid.allocated};
   }
   const auto [z,penalty]=grid.sample(page,i);
   for(int k=0;k<8;k++){
    const int xx=x+DX[k],yy=y+DY[k];
    if(xx<0||yy<0||xx>=n||yy>=n)continue;
    const int j=FineGrid::index(xx,yy),nextPage=grid.pageId(xx,yy),v=yy*n+xx;
    if(candidate&&closed[v])continue;
    const double previous=grid.cost(0,nextPage,j);
    if(g>=previous)continue;
    const auto [vz,vp]=grid.sample(nextPage,j);
    const double next=g+exactEdge(metric,std::abs(z-vz),k%4<2?STEP:DIAG,penalty,vp);
    if(next>=previous)continue;
    const double h=potential(v,xx,yy,nextPage);
    if(next+h>upper)continue;
    grid.set(0,nextPage,j,next,k);
    pending.emplace(weight==0?next:next+weight*h,next,v);
   }
  }
  return Trial{{INF,expanded,milliseconds(began)},lowerMs,grid.allocated};
 };
 if(bounded){
  const auto candidate=search(2,INF);
  if(!std::isfinite(candidate.result.cost))throw std::runtime_error("No candidate route");
  // Use the verified route as an upper bound and settle the remaining fine
  // nodes in cost order. A lower bound is only used to discard a prefix
  // when its best possible completion already exceeds the candidate cost.
  auto exact=search(0,candidate.result.cost*(1+1e-12));
  if(!std::isfinite(exact.result.cost))throw std::runtime_error("Bounds excluded the candidate route");
  exact.result.expanded+=candidate.result.expanded;
  exact.pages=std::max(exact.pages,candidate.pages);
  return exact;
 }
 const auto exact=search(1,INF);
 if(!std::isfinite(exact.result.cost))throw std::runtime_error("Interval-guided grid search found no route");
 return exact;
}

int runIntervalGrid(int argc,char** argv){
 if(argc<5||argc>8)throw std::runtime_error("usage: interval-grid terrain.npy width tileSide intervals [count [first [bounded]]]");
 const int n=std::stoi(argv[2]),side=std::stoi(argv[3]);
 if(n<2||n>46340||side<=0||side%PageSide)
  throw std::runtime_error("Tile sides must align with search pages");
 const auto began=Clock::now();
 Raster raster(argv[1],n);
 Compact index(raster.file,side);
 IntervalBounds bounds;
 bounds.load(argv[4],index);
 if(!bounds.diagonalNodes.empty())throw std::runtime_error("Interval grid expects square intervals");
 const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},{83,15,15,80},
  {12,12,84,85},{17,81,89,32},{31,42,49,54},{73,27,61,41},{18,75,39,64},
  {56,76,79,85},{27,15,65,34},{78,49,46,74}};
 const int count=argc>=6?std::stoi(argv[5]):12,first=argc>=7?std::stoi(argv[6]):0;
 if(count>12||count<=first||first<0)throw std::runtime_error("Invalid benchmark pair range");
 const bool bounded=argc==8;
 if(bounded&&std::string(argv[7])!="bounded")throw std::runtime_error("Invalid query mode");
 const char* requestedBudget=std::getenv("FROSTMAPPER_INTERVAL_ARCS");
 const size_t arcBudget=requestedBudget?std::stoull(requestedBudget):std::numeric_limits<size_t>::max();
 std::cout<<"load_ms="<<milliseconds(began)<<" intervals="<<bounds.rows.size()-1<<std::endl;
 for(int i=first;i<count;i++){
  const auto& p=pairs[i];
  const int sx=p[0]*(n-1)/100,sy=p[1]*(n-1)/100,gx=p[2]*(n-1)/100,gy=p[3]*(n-1)/100;
  const auto trial=intervalGrid(raster,index,bounds,sx,sy,gx,gy,bounded,arcBudget);
  std::cout<<std::setprecision(12)<<"pair="<<i<<" start="<<sx<<","<<sy<<" goal="<<gx<<","<<gy
   <<" index_nodes="<<trial.result.expanded<<" index_ms="<<trial.result.ms<<" cost="<<trial.result.cost
   <<" lower_ms="<<trial.lowerMs<<" fine_pages="<<trial.pages<<std::endl;
 }
 struct rusage usage{};
 getrusage(RUSAGE_SELF,&usage);
 std::cout<<"process_peak_kib="<<usage.ru_maxrss<<std::endl;
 return 0;
}
}

int main(int argc,char** argv){
 try{return runIntervalGrid(argc,argv);}
 catch(const std::exception& error){std::cerr<<error.what()<<std::endl;return 2;}
}
