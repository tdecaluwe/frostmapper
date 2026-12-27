// Retained-tile frontier using conservative quotients of the exact portal graph.
#define FROSTMAPPER_COMPACT_NO_MAIN
#include "routing-compact-index.cpp"
#include <cerrno>
#include <filesystem>
#include <sstream>
#include <sys/wait.h>

namespace {
const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},{83,15,15,80},
 {12,12,84,85},{17,81,89,32},{31,42,49,54},{73,27,61,41},{18,75,39,64},
 {56,76,79,85},{27,15,65,34},{78,49,46,74}};

struct Waypoints {int sx,sy,gx,gy,start,goal;};
Waypoints waypoints(int i,int n){
 const auto p=pairs[i];
 Waypoints w{p[0]*(n-1)/100,p[1]*(n-1)/100,p[2]*(n-1)/100,p[3]*(n-1)/100,0,0};
 w.start=w.sy*n+w.sx;w.goal=w.gy*n+w.gx;
 return w;
}

struct RouteControl {double upper=0;std::vector<int> touched;};
using Controls=std::array<RouteControl,12>;
Controls loadControls(const char* file,size_t tileCount){
 std::ifstream in(file);
 Controls result;
 for(size_t i=0;i<result.size();i++){
  int id=0;size_t count=0;double cost=0;
  if(!(in>>id>>cost>>count)||id!=int(i)||!std::isfinite(cost)||cost<=0||count>tileCount)
   throw std::runtime_error("Invalid reference route");
  result[i].upper=cost;
  for(size_t j=0;j<count;j++){
   int tile=0;
   if(!(in>>tile)||tile<0||size_t(tile)>=tileCount)throw std::runtime_error("Invalid reference tile");
   result[i].touched.push_back(tile);
  }
 }
 return result;
}
void buildControls(Compact& index,const char* archive,const char* landmarks,int first,int count){
 Cache cache(index.tiles,archive,index.t.width,index.side,index.across);
 PortalBounds bounds;
 bounds.load(landmarks,index.portalCount,index.t.metric);
 const int n=index.t.width;
 for(int i=first;i<count;i++){
  const auto w=waypoints(i,n);
  std::vector<int> route;
  const auto answer=index.query(w.sx,w.sy,w.gx,w.gy,cache,&bounds,&route);
  std::set<int> tiles;
  for(int u:route)for(int tile:index.incident(u%n,u/n))if(tile>=0)tiles.insert(tile);
  std::cout<<i<<" "<<std::setprecision(17)<<answer.cost<<" "<<tiles.size();
  for(int tile:tiles)std::cout<<" "<<tile;
  std::cout<<std::endl;
 }
}

std::vector<std::uint32_t> fineTileBytes(const char* file,int expected){
 std::ifstream in(file,std::ios::binary);
 std::uint64_t header[11]{};
 in.read(reinterpret_cast<char*>(header),sizeof(header));
 if(!in||header[0]!=0x314d5254534d46ULL||header[3]!=std::uint64_t(expected)||!header[6])
  throw std::runtime_error("Unexpected fine terrain directory");
 const auto pages=(header[4]+header[6]-1)/header[6];
 in.seekg((header[3]+pages)*sizeof(std::uint32_t),std::ios::cur);
 std::vector<std::uint32_t> bytes(expected);
 in.read(reinterpret_cast<char*>(bytes.data()),bytes.size()*sizeof(bytes[0]));
 if(!in)throw std::runtime_error("Truncated fine terrain directory");
 return bytes;
}

double octile(int dx,int dy){
 const int diagonal=std::min(dx,dy);
 return diagonal*DIAG+(std::max(dx,dy)-diagonal)*STEP;
}
double floorCost(int from,int to,int n,double a,double b,double weight){
 return octile(std::abs(from%n-to%n),std::abs(from/n-to/n))+weight*std::abs(a-b);
}
double safe(double bound){return bound*(1-1e-12);}
double rangeDistance(double z,double low,double high){return std::max({0.0,low-z,z-high});}

struct Patch {
 int x0,y0,x1,y1;
 float low,high;
};

struct Coverage {
 std::vector<bool> known;
 size_t retained=0;
 Coverage(const Compact& index,int percent,const std::string& pattern):known(index.tiles.size()){
  if(percent<0||percent>100||(pattern!="spread"&&pattern!="cluster"))
   throw std::runtime_error("Expected a coverage percentage and spread or cluster");
  retained=(known.size()*percent+50)/100;
  if(retained==known.size()){std::fill(known.begin(),known.end(),true);return;}
  std::vector<std::pair<std::uint64_t,size_t>> rank;
  for(size_t id=0;id<known.size();id++){
   const auto& tile=index.tiles[id].geometry;
   const int x=tile.x0+tile.x1-index.t.width+1;
   const int y=tile.y0+tile.y1-index.t.width+1;
   std::uint64_t key=std::uint64_t(id)+0x9e3779b97f4a7c15ULL;
   key=(key^(key>>30))*0xbf58476d1ce4e5b9ULL;
   key=(key^(key>>27))*0x94d049bb133111ebULL;
   key^=key>>31;
   rank.emplace_back(pattern=="cluster"?std::int64_t(x)*x+std::int64_t(y)*y:key,id);
  }
  std::sort(rank.begin(),rank.end());
  for(size_t i=0;i<retained;i++)known[rank[i].second]=true;
 }
};

struct Topography {
 std::vector<std::vector<Patch>> patches;
 size_t bytes=0;
 Topography(const Compact& index,int subdivisions,const Coverage& coverage){
  const auto& terrain=index.t;
  patches.resize(index.tiles.size());
  for(size_t i=0;i<patches.size();i++){
   const auto& tile=index.tiles[i].geometry;
   if(!subdivisions||!coverage.known[i]){
    patches[i].push_back({tile.x0,tile.y0,tile.x1,tile.y1,-INFINITY,INFINITY});
    continue;
   }
   const int w=tile.x1-tile.x0+1,h=tile.y1-tile.y0+1;
   std::vector<float> heights(size_t(w)*h);
   for(int y=0;y<h;y++)terrain.readTerrain((tile.y0+y)*terrain.width+tile.x0,heights.data()+size_t(y)*w,w);
   const int nx=std::min(w,subdivisions),ny=std::min(h,subdivisions);
   for(int y=0;y<ny;y++)for(int x=0;x<nx;x++){
    Patch p{tile.x0+x*w/nx,tile.y0+y*h/ny,tile.x0+(x+1)*w/nx-1,tile.y0+(y+1)*h/ny-1,
      INFINITY,-INFINITY};
    for(int yy=p.y0;yy<=p.y1;yy++)for(int xx=p.x0;xx<=p.x1;xx++){
     const float z=heights[size_t(yy-tile.y0)*w+xx-tile.x0];
     p.low=std::min(p.low,z);p.high=std::max(p.high,z);
    }
    patches[i].push_back(p);bytes+=2*sizeof(float);
   }
  }
 }
 double through(int tile,const Waypoints& w,double zs,double zg,double weight,double direct)const{
  double best=INF;
  for(const auto& p:patches[tile]){
   const auto horizontal=[&](int x,int y){
    return octile(std::max({0,p.x0-x,x-p.x1}),std::max({0,p.y0-y,y-p.y1}));
   };
   const double length=horizontal(w.sx,w.sy)+horizontal(w.gx,w.gy);
   const double vertical=rangeDistance(zs,p.low,p.high)+rangeDistance(zg,p.low,p.high);
   best=std::min(best,length+weight*vertical);
  }
  return std::max(direct,safe(best));
 }
};

// Shared seams use the same contiguous portal intervals in both incident
// tiles. Corners are singleton states, including the outer frame corners.
struct Groups {
 struct Extent {
  int x0,y0,x1,y1;
 };
 std::vector<int> ids;
 std::vector<Extent> extents;
 int count=0;
 Groups(const Compact& index,int nominal):ids(index.portalCount,-1){
  const int n=index.t.width,s=index.side;
  const int along=nominal/4-1;
  const auto assign=[&](int x,int y,int group){
   ids[index.portalId(y*n+x)]=group;
   if(size_t(group)==extents.size())extents.push_back({x,y,x,y});
   else{extents[group].x1=x;extents[group].y1=y;}
  };
  for(int iy=0;iy<=index.across;iy++)for(int ix=0;ix<=index.across;ix++){
   const int x=std::min(ix*s,n-1),y=std::min(iy*s,n-1);
   assign(x,y,count++);
   const int horizontal=ix<index.across?std::min(x+s,n-1)-x-1:0;
   const int vertical=iy<index.across?std::min(y+s,n-1)-y-1:0;
   const auto add=[&](int size,int dx,int dy){
    const int chunks=std::min(along,size);
    for(int i=0;i<chunks;i++){
     for(int j=i*size/chunks;j<(i+1)*size/chunks;j++)assign(x+(j+1)*dx,y+(j+1)*dy,count);
     count++;
    }
   };
   add(horizontal,1,0);add(vertical,0,1);
  }
  if(std::find(ids.begin(),ids.end(),-1)!=ids.end())throw std::runtime_error("Missing boundary group");
 }
};

struct Arc {int to;double cost;};
using Graph=std::vector<std::vector<Arc>>;

struct Radix {
 struct Label {std::uint64_t key;int node;};
 std::array<std::vector<Label>,65> buckets;
 std::uint64_t last=0;
 size_t length=0;
 size_t bucket(std::uint64_t key)const{
  const auto diff=key^last;
  return diff?64-__builtin_clzll(diff):0;
 }
 void push(double value,int node){
  const auto key=bits(value);
  buckets[bucket(key)].push_back({key,node});length++;
 }
 Label pop(){
  if(buckets[0].empty()){
   size_t i=1;
   while(buckets[i].empty())i++;
   auto& b=buckets[i];
   last=std::min_element(b.begin(),b.end(),[](const auto& a,const auto& c){return a.key<c.key;})->key;
   for(const auto& a:b)buckets[bucket(a.key)].push_back(a);
   b.clear();
  }
  const auto a=buckets.front().back();
  buckets.front().pop_back();length--;
  return a;
 }
};

using Seeds=std::vector<std::pair<int,double>>;
struct Attachments {
 std::array<std::array<Seeds,2>,12> absolute,residual;
 std::array<std::array<double,2>,12> endpointHeights;
 explicit Attachments(const Compact& index){
  const int n=index.t.width;
  for(int i=0;i<12;i++){
   const auto w=waypoints(i,n);
   const std::array<int,2> endpoints{w.start,w.goal};
   for(int d=0;d<2;d++){
    const int node=endpoints[d];
    const double z=endpointHeights[i][d]=index.t.elevation(node);
    auto& a=absolute[i][d];
    auto& r=residual[i][d];
    if(const int p=index.portalId(node);p>=0){a.emplace_back(p,0);r.emplace_back(p,0);continue;}
    for(int tile:index.incident(node%n,node/n)){
     if(tile<0)continue;
     const auto shape=index.geometry(tile);
     const auto result=localSearch(index.t,shape,node);
     const int pitch=shape.x1-shape.x0+1;
     for(int u:shape.portals){
      const double cost=result.dist[(u/n-shape.y0)*pitch+u%n-shape.x0];
      const int p=index.portalId(u);
      a.emplace_back(p,safe(cost));
      const double base=floorCost(node,u,n,z,index.t.elevation(u),index.t.metric.elevation);
      r.emplace_back(p,std::max(0.0,safe(cost)-base));
     }
    }
   }
  }
 }
};

struct Distances {
 std::vector<double> values;
 size_t visited=0;
};
Distances distances(const Graph& graph,const Groups& groups,const Seeds& seeds,double cutoff){
 Distances result{std::vector<double>(graph.size(),cutoff)};
 Radix queue;
 const auto offer=[&](int v,double cost){
  if(cost<result.values[v]){
   result.values[v]=cost;queue.push(cost,v);
  }
 };
 for(const auto [p,c]:seeds)offer(groups.ids[p],c);
 while(queue.length){
  const auto [key,v]=queue.pop();
  const double cost=asDouble(key);
  if(cost!=result.values[v])continue;
  result.visited++;
  for(const auto arc:graph[v]){
   if(cost<result.values[arc.to])offer(arc.to,roundedAdd(cost,arc.cost,false));
  }
 }
 return result;
}

class Compression {
 std::unique_ptr<ZSTD_CCtx,decltype(&ZSTD_freeCCtx)> context{ZSTD_createCCtx(),ZSTD_freeCCtx};
 Bytes output;
 public:
 size_t bytes(const Bytes& in){
  output.resize(ZSTD_compressBound(in.size()));
  const auto size=ZSTD_compressCCtx(context.get(),output.data(),output.size(),in.data(),in.size(),3);
  if(ZSTD_isError(size))throw std::runtime_error(ZSTD_getErrorName(size));
  return size;
 }
};

struct PortalSummary {
 Graph absolute,residual;
 std::vector<std::vector<int>> boundaries;
 size_t raw=0,compressed=0,edges=0;
 PortalSummary(const Compact& index,Cache& cache,const Groups& groups,int codeBytes,bool both,
               const Coverage& coverage,bool horizontalFallback)
  :absolute(groups.count),boundaries(index.tiles.size()){
  if(both)residual.resize(groups.count);
  Compression compressor;
  const int n=index.t.width;
  const double weight=index.t.metric.elevation;
  const int shift=64-codeBytes*8;
  for(size_t tile=0;tile<boundaries.size();tile++){
   auto& border=boundaries[tile];
   const Rows* row=nullptr;
   if(coverage.known[tile]){
    row=&cache.get(tile);
    for(int p:row->compact)border.push_back(groups.ids[p]);
   }else{
    for(int point:index.geometry(tile).portals)border.push_back(groups.ids[index.portalId(point)]);
   }
   std::sort(border.begin(),border.end());
   border.erase(std::unique(border.begin(),border.end()),border.end());
   const size_t count=border.size();
   if(!row){
    // Open terrain stays traversable using only the horizontal floor between intervals.
    // Unknown excess is zero, represented by one hub instead of a second clique.
    const auto addZeroHub=[&](Graph& graph){
     const int hub=graph.size();
     graph.emplace_back();
     for(int v:border){graph[v].push_back({hub,0});graph[hub].push_back({v,0});}
     edges+=2*count;
    };
    if(horizontalFallback){
     const auto gap=[](int a0,int a1,int b0,int b1){return std::max({0,a0-b1,b0-a1});};
     for(size_t i=0;i<count;i++)for(size_t j=i+1;j<count;j++){
      const int u=border[i],v=border[j];
      const auto& a=groups.extents[u];
      const auto& b=groups.extents[v];
      const double cost=safe(octile(gap(a.x0,a.x1,b.x0,b.x1),gap(a.y0,a.y1,b.y0,b.y1)));
      absolute[u].push_back({v,cost});
      absolute[v].push_back({u,cost});
     }
     edges+=count*(count-1);
    }else{
     addZeroHub(absolute);
    }
    if(both)addZeroHub(residual);
    continue;
   }
   std::vector<size_t> local;
   std::vector<int> nodes;
   std::vector<double> heights;
   for(int p:row->compact){
    local.push_back(std::lower_bound(border.begin(),border.end(),groups.ids[p])-border.begin());
    if(both){nodes.push_back(index.portalNode(p));heights.push_back(index.t.elevation(nodes.back()));}
   }
   std::vector<double> a(count*count,INF),r(both?count*count:0,INF);
   for(size_t i=0;i<local.size();i++)for(size_t e=row->forward[i];e<row->forward[i+1];e++){
    const size_t j=row->targets[e],u=local[i],v=local[j];
    if(u==v)continue;
    const size_t at=std::min(u,v)*count+std::max(u,v);
    const double weightEdge=row->costs[e];
    a[at]=std::min(a[at],weightEdge);
    if(both){
     const double base=floorCost(nodes[i],nodes[j],n,heights[i],heights[j],weight);
     r[at]=std::min(r[at],std::max(0.0,safe(weightEdge)-base));
    }
   }
   Bytes data;
   data.reserve(count*(count-1)/2*codeBytes*(both?2:1));
   const auto add=[&](const std::vector<double>& matrix,Graph& graph){
    for(size_t i=0;i<count;i++)for(size_t j=i+1;j<count;j++){
     const auto code=bits(matrix[i*count+j])>>shift;
     const double cost=asDouble(code<<shift);
     for(int b=0;b<codeBytes;b++)data.push_back(std::uint8_t(code>>(8*b)));
     if(!std::isfinite(cost))continue;
     graph[border[i]].push_back({border[j],cost});
     graph[border[j]].push_back({border[i],cost});
     edges+=2;
    }
   };
   add(a,absolute);
   if(both)add(r,residual);
   raw+=data.size();
   compressed+=std::min(data.size(),compressor.bytes(data));
  }
 }
};

struct Certificate {
 size_t count=0,bytes=0,unknownBytes=0;
};
void evaluate(const Compact& index,const Controls& controls,const std::vector<std::uint32_t>& fine,
              const Topography& geo,const PortalSummary* summary,const Groups* groups,const Attachments* attach,
              const Coverage& coverage){
 constexpr std::array<double,3> slack{0,.05,.10};
 const int n=index.t.width;
 const double weight=index.t.metric.elevation;
 const auto began=Clock::now();
 for(int p=0;p<12;p++){
  const auto w=waypoints(p,n);
  const double zs=attach?attach->endpointHeights[p][0]:index.t.elevation(w.start);
  const double zg=attach?attach->endpointHeights[p][1]:index.t.elevation(w.goal);
  const double physical=safe(floorCost(w.start,w.goal,n,zs,zg,weight));
  const double upper=controls[p].upper;
  const double cutoff=upper*1.1000001;
  std::array<Distances,2> from,to;
  size_t visited=0;
  double global=physical;
  if(summary){
   from[0]=distances(summary->absolute,*groups,attach->absolute[p][0],cutoff);
   to[0]=distances(summary->absolute,*groups,attach->absolute[p][1],cutoff);
   visited=from[0].visited+to[0].visited;
   if(!summary->residual.empty()){
    from[1]=distances(summary->residual,*groups,attach->residual[p][0],cutoff);
    to[1]=distances(summary->residual,*groups,attach->residual[p][1],cutoff);
    visited+=from[1].visited+to[1].visited;
   }
   const auto endpointLower=[&](const auto& d,const Seeds& seeds){
    double best=INF;
    for(const auto [q,c]:seeds)best=std::min(best,roundedAdd(d.values[groups->ids[q]],c,false));
    return best;
   };
   bool sameTile=false;
   for(int start:index.incident(w.sx,w.sy))if(start>=0)
    for(int goal:index.incident(w.gx,w.gy))if(goal==start)sameTile=true;
   if(!sameTile){
    global=std::max(global,endpointLower(from[0],attach->absolute[p][1]));
    if(!summary->residual.empty())global=std::max(global,roundedAdd(physical,endpointLower(from[1],attach->residual[p][1]),false));
   }
  }
  if(global>upper*(1+1e-10))throw std::runtime_error("Global bound exceeded exact reference");
  std::array<Certificate,slack.size()> certified{};
  for(size_t tile=0;tile<index.tiles.size();tile++){
   const auto& shape=index.tiles[tile].geometry;
   const auto inside=[&](int x,int y){return shape.x0<=x&&x<=shape.x1&&shape.y0<=y&&y<=shape.y1;};
   const double floor=geo.through(tile,w,zs,zg,weight,physical);
   double lower=floor;
   if(summary&&!inside(w.sx,w.sy)&&!inside(w.gx,w.gy)){
    double a=INF,r=INF;
    for(int v:summary->boundaries[tile]){
     a=std::min(a,roundedAdd(from[0].values[v],to[0].values[v],false));
     if(!summary->residual.empty())r=std::min(r,roundedAdd(from[1].values[v],to[1].values[v],false));
    }
    lower=std::max(lower,a);
    if(!summary->residual.empty())lower=std::max(lower,roundedAdd(floor,r,false));
   }
   if(lower>upper*(1+1e-10)&&std::binary_search(controls[p].touched.begin(),controls[p].touched.end(),tile))
    throw std::runtime_error("Pruned a tile touched by the exact witness");
   for(size_t j=0;j<slack.size();j++)if(lower>upper*(1+slack[j]+1e-10)){
    certified[j].count++;certified[j].bytes+=fine[tile];
    if(!coverage.known[tile])certified[j].unknownBytes+=fine[tile];
   }
  }
  std::cout<<std::setprecision(15)<<"pair="<<p<<" lower_ratio="<<global/upper<<" nodes="<<visited;
  for(size_t j=0;j<slack.size();j++){
   std::cout<<" tiles"<<j<<"="<<certified[j].count<<" bytes"<<j<<"="<<certified[j].bytes;
   if(coverage.retained<fine.size())std::cout<<" unknown_bytes"<<j<<"="<<certified[j].unknownBytes;
  }
  std::cout<<std::endl;
 }
 std::cout<<"query_wall_ms="<<milliseconds(began)<<std::endl;
}

struct Configuration {
 std::string name;
 int states,codeBytes;
 std::string model;
 int patches;
 int coveragePercent=100;
 std::string pattern="spread";
 std::string fallback="horizontal";
 bool both()const{return model=="both";}
 void validate(int side)const{
  if((states&&(states<8||states>4*side||states%4||
      !(codeBytes==2||codeBytes==3||codeBytes==4||codeBytes==8)))||
      (model!="abs"&&model!="both")||patches<0||patches>64||coveragePercent<0||
      coveragePercent>100||(pattern!="spread"&&pattern!="cluster")||
      (fallback!="horizontal"&&fallback!="hub"))
   throw std::runtime_error("Invalid summary parameters");
 }
};

void measure(const Compact& index,const char* archive,const Controls& controls,
             const std::vector<std::uint32_t>& fine,const Configuration& config,
             const Attachments* shared=nullptr){
 config.validate(index.side);
 const auto began=Clock::now();
 const Coverage coverage(index,config.coveragePercent,config.pattern);
 const Topography geo(index,config.patches,coverage);
 std::unique_ptr<Groups> groups;
 std::unique_ptr<PortalSummary> summary;
 std::unique_ptr<Attachments> local;
 if(config.states){
  groups=std::make_unique<Groups>(index,config.states);
  {
   Cache cache(index.tiles,archive,index.t.width,index.side,index.across);
   summary=std::make_unique<PortalSummary>(index,cache,*groups,config.codeBytes,config.both(),
                                           coverage,config.fallback=="horizontal");
  }
  if(!shared)local=std::make_unique<Attachments>(index);
 }
 const auto rawBytes=geo.bytes+(summary?summary->raw:0);
 const auto packedBytes=geo.bytes+(summary?summary->compressed:0);
 std::cout<<"tiles="<<fine.size()<<" fine_bytes="<<std::accumulate(fine.begin(),fine.end(),uint64_t(0))
  <<" states="<<config.states<<" width="<<config.codeBytes<<" both="<<config.both()<<" patches="<<config.patches
  <<" raw_bytes="<<rawBytes<<" packed_bytes="<<packedBytes<<" edges="<<(summary?summary->edges:0)
  <<" build_wall_ms="<<milliseconds(began);
 if(coverage.retained<fine.size()){
  size_t unknownBytes=0;
  for(size_t i=0;i<fine.size();i++)if(!coverage.known[i])unknownBytes+=fine[i];
  std::cout<<" retained_tiles="<<coverage.retained<<" unknown_fine_bytes="<<unknownBytes;
 }
 std::cout<<std::endl;
 evaluate(index,controls,fine,geo,summary.get(),groups.get(),summary?(shared?shared:local.get()):nullptr,coverage);
 struct rusage usage{};getrusage(RUSAGE_SELF,&usage);
 std::cout<<"peak_kib="<<usage.ru_maxrss<<" cpu_ms="<<(usage.ru_utime.tv_sec+usage.ru_stime.tv_sec)*1000
  +(usage.ru_utime.tv_usec+usage.ru_stime.tv_usec)*.001<<std::endl;
}

void batch(const Compact& index,const char* archive,const Controls& controls,
           const std::vector<std::uint32_t>& fine,int workers,const char* manifest,const char* output){
 if(workers<1)throw std::runtime_error("Expected at least one worker");
 std::ifstream input(manifest);
 std::vector<Configuration> configs;
 std::set<std::string> names;
 for(std::string row;std::getline(input,row);){
  std::istringstream fields(row);
  Configuration config{};
  if(!(fields>>config.name>>config.states>>config.codeBytes>>config.model>>config.patches)||
      config.name.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-")!=std::string::npos||
      !names.insert(config.name).second)throw std::runtime_error("Invalid or duplicate configuration row");
  fields>>std::ws;
  if(!fields.eof()){
   std::string extra;
   if(!(fields>>config.coveragePercent>>config.pattern))
    throw std::runtime_error("Expected optional coverage percentage and layout");
   fields>>std::ws;
   if(!fields.eof()&&(!(fields>>config.fallback)||(fields>>extra)))
    throw std::runtime_error("Expected optional fallback name");
  }
  config.validate(index.side);
  configs.push_back(config);
 }
 if(configs.empty())throw std::runtime_error("Expected a nonempty configuration manifest");
 std::filesystem::create_directories(output);
 const auto began=Clock::now();
 std::unique_ptr<Attachments> shared;
 if(std::any_of(configs.begin(),configs.end(),[](const auto& config){return config.states>0;}))
  shared=std::make_unique<Attachments>(index);
 std::cout<<"attachment_wall_ms="<<milliseconds(began)<<std::endl;
 size_t next=0;
 int running=0;
 bool failed=false;
 while(next<configs.size()||running){
  while(!failed&&next<configs.size()&&running<workers){
   const auto& config=configs[next++];
   const auto pid=fork();
   if(pid<0){failed=true;break;}
   if(pid==0){
    auto* original=std::cout.rdbuf();
    try{
     const auto path=std::filesystem::path(output)/(config.name+".log");
     std::ofstream stream(path);
     if(!stream)throw std::runtime_error("Cannot write "+path.string());
     std::cout.rdbuf(stream.rdbuf());
     measure(index,archive,controls,fine,config,shared.get());
     std::cout.flush();
     std::cout.rdbuf(original);
     _exit(stream?0:2);
    }catch(const std::exception& error){
     std::cout.rdbuf(original);
     std::cerr<<config.name<<": "<<error.what()<<std::endl;
     _exit(2);
    }
   }
   running++;
  }
  if(!running)break;
  int status=0;
  pid_t finished;
  do{finished=wait(&status);}while(finished<0&&errno==EINTR);
  if(finished<0)throw std::runtime_error("Could not wait for benchmark worker");
  running--;
  failed=failed||!WIFEXITED(status)||WEXITSTATUS(status)!=0;
 }
 if(failed)throw std::runtime_error("A benchmark worker failed");
 std::cout<<"configurations="<<configs.size()<<" batch_wall_ms="<<milliseconds(began)<<std::endl;
}
}

#ifndef FROSTMAPPER_RETENTION_NO_MAIN
int main(int argc,char** argv){
 try{
  if(argc<7)throw std::runtime_error("Insufficient arguments");
  const std::string mode=argv[1];
  const int n=std::stoi(argv[3]),side=std::stoi(argv[4]);
  Terrain terrain(argv[2],n,true);
  Compact index(terrain,side);
  index.load(argv[5]);
  if(!index.cellOwner.empty())throw std::runtime_error("Expected regular tiles");
  if(mode=="references"&&argc==9){
   const int first=std::stoi(argv[7]),count=std::stoi(argv[8]);
   if(first<0||count>12||first>=count)throw std::runtime_error("Invalid reference range");
   buildControls(index,argv[5],argv[6],first,count);
   return 0;
  }
  if((mode!="measure"||argc!=12)&&(mode!="batch"||argc!=11))throw std::runtime_error(
    "usage: retention references raster n side shortcuts landmarks first end | measure raster n side shortcuts references finepack states codeBytes abs|both patches | batch raster n side shortcuts references finepack workers manifest output");
  const auto controls=loadControls(argv[6],index.tiles.size());
  const auto fine=fineTileBytes(argv[7],index.tiles.size());
  if(mode=="batch")batch(index,argv[5],controls,fine,std::stoi(argv[8]),argv[9],argv[10]);
  else measure(index,argv[5],controls,fine,{"",std::stoi(argv[8]),std::stoi(argv[9]),argv[10],std::stoi(argv[11])});
 }catch(const std::exception& error){std::cerr<<error.what()<<std::endl;return 2;}
}
#endif
