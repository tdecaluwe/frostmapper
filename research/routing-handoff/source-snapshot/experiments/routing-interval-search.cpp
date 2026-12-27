// Use an interval excess-cost graph as a heuristic for the exact point overlay.
#define FROSTMAPPER_INTERVAL_NO_MAIN
#include "routing-interval-portals.cpp"

namespace {
constexpr std::uint64_t Signature=0x314853494d46ULL;
constexpr std::uint64_t TriangleSignature=0x324853494d46ULL;
constexpr size_t Chunk=1<<20;
struct StoredArc {std::uint32_t to,absolute,excess;};

template<class T>
void writeArray(std::ostream& out,const std::vector<T>& values){
 const auto* bytes=reinterpret_cast<const std::uint8_t*>(values.data());
 const size_t size=values.size()*sizeof(T);
 Bytes encoded(ZSTD_compressBound(Chunk));
 for(size_t offset=0;offset<size;offset+=Chunk){
  const auto count=std::min(Chunk,size-offset);
  const auto result=ZSTD_compress(encoded.data(),encoded.size(),bytes+offset,count,5);
  if(ZSTD_isError(result))throw std::runtime_error("Cannot compress interval archive");
  const auto length=std::uint32_t(result);
  out.write(reinterpret_cast<const char*>(&length),sizeof(length));
  out.write(reinterpret_cast<const char*>(encoded.data()),length);
 }
}
template<class T>
void readArray(std::istream& in,std::vector<T>& values,size_t count){
 values.resize(count);
 auto* bytes=reinterpret_cast<std::uint8_t*>(values.data());
 const size_t size=values.size()*sizeof(T);
 Bytes encoded(ZSTD_compressBound(Chunk));
 for(size_t offset=0;offset<size;offset+=Chunk){
  std::uint32_t length=0;
  in.read(reinterpret_cast<char*>(&length),sizeof(length));
  if(!in||length>encoded.size())throw std::runtime_error("Invalid interval archive record");
  in.read(reinterpret_cast<char*>(encoded.data()),length);
  const auto count=std::min(Chunk,size-offset);
  if(!in||ZSTD_decompress(bytes+offset,count,encoded.data(),length)!=count)
   throw std::runtime_error("Cannot decompress interval archive");
 }
}
double unpackBound(std::uint32_t value){return asDouble(std::uint64_t(value)<<32);}

struct IntervalBounds {
 std::vector<std::uint32_t> positions,rows;
 std::vector<float> heights;
 std::vector<StoredArc> arcs;
 std::vector<int> diagonalNodes;
 std::unordered_map<int,int> diagonal;
 void save(const char* filename,const Compact& index,const Intervals& intervals)const{
  std::ofstream out(filename,std::ios::binary);
  std::vector<std::uint32_t> offsets{0};
  for(const auto& arc:intervals.adjacency)offsets.push_back(offsets.back()+arc.size());
  const std::uint64_t header[]={intervals.triangles?TriangleSignature:Signature,
   std::uint64_t(index.t.width),std::uint64_t(index.side),intervals.node.size(),
   std::uint64_t(intervals.members.size()),offsets.back()};
  out.write(reinterpret_cast<const char*>(header),sizeof(header));
  const auto metric=metricSignature(index.t.metric);
  out.write(reinterpret_cast<const char*>(metric.data()),sizeof(metric));
  writeArray(out,intervals.group);
  const std::vector<float> height(intervals.height.begin(),intervals.height.end());
  writeArray(out,height);
  if(intervals.triangles){
   const std::vector<int> diagonal(intervals.node.begin()+index.portalCount,intervals.node.end());
   writeArray(out,diagonal);
  }
  writeArray(out,offsets);
  std::vector<StoredArc> edges;
  edges.reserve(offsets.back());
  for(const auto& arcs:intervals.adjacency)for(auto [to,b]:arcs)
   edges.push_back({std::uint32_t(to),std::uint32_t(bits(b.raw)>>32),std::uint32_t(bits(b.excess)>>32)});
  writeArray(out,edges);
  out.close();
  if(!out)throw std::runtime_error("Cannot write interval archive");
 }
 void load(const char* filename,const Compact& index){
  std::ifstream in(filename,std::ios::binary);
  std::uint64_t header[6]{};
  in.read(reinterpret_cast<char*>(header),sizeof(header));
  std::array<std::uint64_t,3> metric{};
  in.read(reinterpret_cast<char*>(metric.data()),sizeof(metric));
  const bool triangles=header[0]==TriangleSignature;
  if(!in||(header[0]!=Signature&&!triangles)||header[1]!=std::uint64_t(index.t.width)||header[2]!=std::uint64_t(index.side)||
     header[3]<std::uint64_t(index.portalCount)||header[3]>index.t.size()||
     (!triangles&&header[3]!=std::uint64_t(index.portalCount))||!header[4]||header[4]>header[3]||header[5]>(1ULL<<30)||
     metric!=metricSignature(index.t.metric))
   throw std::runtime_error("Mismatched interval archive");
  readArray(in,positions,header[3]);
  readArray(in,heights,header[3]);
  if(triangles){
   readArray(in,diagonalNodes,header[3]-index.portalCount);
   for(size_t i=0;i<diagonalNodes.size();i++){
    const int u=diagonalNodes[i];
    if(u<0||std::size_t(u)>=index.t.size()||!diagonal.emplace(u,index.portalCount+i).second)
     throw std::runtime_error("Invalid diagonal interval sample");
   }
  }
  readArray(in,rows,header[4]+1);
  readArray(in,arcs,header[5]);
  if(in.peek()!=EOF||rows[0]!=0||rows.back()!=arcs.size()||!std::is_sorted(rows.begin(),rows.end())||
     std::any_of(positions.begin(),positions.end(),[&](auto p){return p>=header[4];})||
     std::any_of(arcs.begin(),arcs.end(),[&](const auto& a){return a.to>=header[4];}))
   throw std::runtime_error("Invalid interval archive arrays");
 }
 std::vector<double> toGoal(const Compact& index,int gx,int gy,std::vector<double>* remaining=nullptr,
                            size_t arcBudget=std::numeric_limits<size_t>::max())const{
  const int n=index.t.width,goal=gy*n+gx;
  const double gz=index.t.elevation(goal);
  const size_t count=rows.size()-1;
  std::vector<double> low(count,INF),high(count,0),potential(positions.size()),distance(count,INF);
  for(size_t p=0;p<positions.size();p++){
   const auto i=positions[p];
   const int node=p<std::size_t(index.portalCount)?index.portalNode(p):diagonalNodes[p-index.portalCount];
   const double h=floorCost(node,goal,heights[p],gz,n,index.t.metric.elevation);
   potential[p]=h;
   low[i]=std::min(low[i],h);
   high[i]=std::max(high[i],h);
  }
  Queue q;
  const auto offer=[&](int i,double d){if(d<distance[i])q.emplace(distance[i]=d,i);};
  if(const int p=index.portalId(goal);p>=0)offer(positions[p],0);
  else for(int i:index.incident(gx,gy)){
   if(i<0)continue;
   const auto tile=index.geometry(i);
   const auto search=localSearch(index.t,tile,goal);
   const int pitch=tile.x1-tile.x0+1;
   const auto connect=[&](int u,int p){
    offer(positions[p],reduced(search.dist[(u/n-tile.y0)*pitch+u%n-tile.x0],potential[p]));
   };
   for(int u:tile.portals)connect(u,index.portalId(u));
   if(!diagonal.empty()){
    for(int y=tile.y0+1;y<tile.y1;y++)for(int delta=-1;delta<=1;delta++){
     const int x=tile.x0+y-tile.y0+delta;
     if(x<=tile.x0||x>=tile.x1)continue;
     const int u=y*n+x;
     if(const auto found=diagonal.find(u);found!=diagonal.end())connect(u,found->second);
    }
   }
  }
  size_t scanned=0;
  while(!q.empty()){
   const auto [g,v]=q.top();q.pop();
   if(g!=distance[v])continue;
   // The next unsettled Dijkstra key is a lower bound for every distance
   // that has yet to settle. This limits heuristic work on short queries.
   if(scanned>=arcBudget){
    for(auto& d:distance)d=std::min(d,g);
    break;
   }
   scanned+=rows[v+1]-rows[v];
   for(size_t e=rows[v];e<rows[v+1];e++){
    const auto a=arcs[e];
    const auto u=a.to;
    const double w=std::max(unpackBound(a.excess),reduced(unpackBound(a.absolute),high[u],low[v]));
    if(g<distance[u])offer(u,roundedAdd(g,w,false));
   }
  }
  for(size_t p=0;p<positions.size();p++){
   if(std::isfinite(distance[positions[p]]))
    potential[p]=roundedAdd(potential[p]*(1-1e-12),distance[positions[p]],false);
  }
  potential.resize(index.portalCount);
  if(remaining)*remaining=std::move(distance);
  return potential;
 }
};
}

#ifndef FROSTMAPPER_INTERVAL_SEARCH_NO_MAIN
int main(int argc,char** argv){
 try {
  if(argc<8||argc>11)
   throw std::runtime_error("usage: interval-search terrain.npy width side shortcuts archive build maxSamples threshold [triangle] [seam] | query count");
  const int n=std::stoi(argv[2]),side=std::stoi(argv[3]);
  Terrain terrain(argv[1],n,true);
  Compact index(terrain,side);
  index.load(argv[4]);
  if(!index.cellOwner.empty())throw std::runtime_error("Interval search expects regular shortcut subdivisions");
  Cache cache(index.tiles,argv[4],n,side,index.across);
  const std::string mode=argv[6];
  const auto began=Clock::now();
  IntervalBounds bounds;
  if(mode=="build"){
   if(argc<9)throw std::runtime_error("Expected interval length and threshold");
   const int max=std::stoi(argv[7]);
   const double threshold=std::stod(argv[8]);
   if(max<1||threshold<0||std::isnan(threshold))throw std::runtime_error("Invalid interval settings");
   bool triangles=false,seam=false;
   for(int i=9;i<argc;i++){
    const std::string option=argv[i];
    if(option=="triangle")triangles=true;
    else if(option=="seam")seam=true;
    else throw std::runtime_error("Unknown interval subdivision option");
   }
   Intervals intervals(index,max,threshold,triangles,seam);
   const auto arcs=intervals.build(cache,argv[1]);
   bounds.save(argv[5],index,intervals);
   std::cout<<"build_ms="<<milliseconds(began)<<" intervals="<<intervals.members.size()<<" pairs="<<arcs<<std::endl;
   return 0;
  }
  if(mode!="query"||argc!=8)throw std::runtime_error("Expected query and a route count");
  bounds.load(argv[5],index);
  PortalBounds landmarks;
  const char* landmarkFile=std::getenv("FROSTMAPPER_PORTAL_BOUNDS");
  if(landmarkFile)landmarks.load(landmarkFile,index.portalCount,terrain.metric);
  const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},{83,15,15,80},
   {12,12,84,85},{17,81,89,32},{31,42,49,54},{73,27,61,41},{18,75,39,64},
   {56,76,79,85},{27,15,65,34},{78,49,46,74}};
  const int count=std::stoi(argv[7]);
  if(count<1||count>12)throw std::runtime_error("Invalid route count");
  std::cout<<"load_ms="<<milliseconds(began)<<" intervals="<<bounds.rows.size()-1<<std::endl;
  for(int i=0;i<count;i++){
   const auto t=pairs[i];
   const int sx=t[0]*(n-1)/100,sy=t[1]*(n-1)/100,gx=t[2]*(n-1)/100,gy=t[3]*(n-1)/100;
   const auto start=Clock::now();
   const auto h=bounds.toGoal(index,gx,gy);
   const double intervalMs=milliseconds(start);
   const auto loaded=cache.loads;
   const auto result=index.query(sx,sy,gx,gy,cache,landmarkFile?&landmarks:nullptr,nullptr,&h);
   std::cout<<std::setprecision(12)<<"pair="<<i<<" start="<<sx<<","<<sy<<" goal="<<gx<<","<<gy
    <<" index_nodes="<<result.expanded<<" index_ms="<<milliseconds(start)<<" cost="<<result.cost
    <<" decoded_tiles="<<cache.loads-loaded<<" interval_ms="<<intervalMs<<std::endl;
  }
  struct rusage use{};getrusage(RUSAGE_SELF,&use);
  std::cout<<"process_peak_kib="<<use.ru_maxrss<<" cache_peak_bytes="<<cache.peak<<std::endl;
 }catch(const std::exception& error){std::cerr<<error.what()<<std::endl;return 2;}
}
#endif
