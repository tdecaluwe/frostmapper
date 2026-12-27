// Error-bounded triangular terrain summaries and exact grid routing.
#ifndef FROSTMAPPER_RASTER_TYPES_AVAILABLE
#define main routing_quantized_main
#include "routing-quantized-bound.cpp"
#undef main
#endif
#include <array>
#include <sys/mman.h>
#include <sys/resource.h>
#include <unordered_map>
#include <zstd.h>

namespace {
constexpr int PageSide=32;
constexpr std::uint32_t LeafBit=std::uint32_t(1)<<31;
constexpr std::uint32_t Unassigned=UINT32_MAX;
constexpr std::uint64_t RawMagic=0x314952544d46ULL,Magic=0x324952544d46ULL;
constexpr std::uint64_t TiledMagic=0x334952544d46ULL;
constexpr size_t RecordBytes=1<<20;

struct Raster {
 Terrain file;
 const float* heights;
 void* mapping;
 size_t bytes;
 Raster(const char* filename,int n):file(filename,n,true),heights(nullptr),mapping(nullptr),
  bytes(file.rasterOffset+file.size()*sizeof(float)){
  mapping=mmap(nullptr,bytes,PROT_READ,MAP_PRIVATE,file.fd,0);
  if(mapping==MAP_FAILED)throw std::runtime_error("Cannot map elevation raster");
  heights=reinterpret_cast<const float*>(static_cast<const char*>(mapping)+file.rasterOffset);
 }
 ~Raster(){munmap(mapping,bytes);}
 double grade(int x,int y)const{
  const int n=file.width;
  const int xm=std::max(0,x-1),xp=std::min(n-1,x+1);
  const int ym=std::max(0,y-1),yp=std::min(n-1,y+1);
  const double dx=(double(heights[y*n+xp])-heights[y*n+xm])/((xp-xm)*STEP);
  const double dy=(double(heights[yp*n+x])-heights[ym*n+x])/((yp-ym)*STEP);
  return 100*std::hypot(dx,dy);
 }
};

struct Point {int x,y;};
Point midpoint(Point a,Point b){return {(a.x+b.x)/2,(a.y+b.y)/2};}
struct Triangle {
 Point a,b,c;
 bool contains(int x,int y)const{
  // The same sub-sample offset at every vertex breaks all axis and diagonal
  // ties. Ownership is a partition; the heights still come from grid samples.
  const auto left=[&](Point p,Point q){
   return (q.x-p.x)*(16*(y-p.y)+9)-(q.y-p.y)*(16*(x-p.x)+10)>0;
  };
  return left(a,b)&&left(b,c)&&left(c,a);
 }
 std::array<Triangle,4> children()const{
  const auto ab=midpoint(a,b),bc=midpoint(b,c),ca=midpoint(c,a);
  return {{{a,ab,ca},{ab,b,bc},{ca,bc,c},{ab,bc,ca}}};
 }
};

struct Leaf {
 float lowResidual,highResidual,minGrade,maxGrade;
};
struct Crossing {
 std::uint32_t from,to;
 std::uint16_t lowGrade,highGrade,vertical;
 std::uint16_t reserved=0;
};
static_assert(sizeof(Crossing)==16);
struct Span {std::uint32_t neighbor; double cost;};

template<class T> void write(std::ostream& out,const std::vector<T>& values){
 const auto* data=reinterpret_cast<const char*>(values.data());
 const auto bytes=values.size()*sizeof(T);
 std::vector<char> compressed(ZSTD_compressBound(RecordBytes));
 for(size_t start=0;start<bytes;start+=RecordBytes){
  const auto length=std::min(RecordBytes,bytes-start);
  const auto encoded=ZSTD_compress(compressed.data(),compressed.size(),data+start,length,5);
  if(ZSTD_isError(encoded))throw std::runtime_error("Cannot compress triangle archive");
  const auto size=std::uint32_t(encoded);
  out.write(reinterpret_cast<const char*>(&size),sizeof(size));
  out.write(compressed.data(),size);
 }
}
template<class T> void read(std::istream& in,std::vector<T>& values,size_t count,bool raw){
 values.resize(count);
 auto* data=reinterpret_cast<char*>(values.data());
 const auto bytes=count*sizeof(T);
 if(raw){
  in.read(data,bytes);
  if(!in)throw std::runtime_error("Truncated triangle archive");
  return;
 }
 std::vector<char> compressed(ZSTD_compressBound(RecordBytes));
 for(size_t start=0;start<bytes;start+=RecordBytes){
  std::uint32_t size=0;
  in.read(reinterpret_cast<char*>(&size),sizeof(size));
  if(!in||size>compressed.size())throw std::runtime_error("Invalid triangle record size");
  in.read(compressed.data(),size);
  const auto length=std::min(RecordBytes,bytes-start);
  if(!in||ZSTD_decompress(data+start,length,compressed.data(),size)!=length)
   throw std::runtime_error("Cannot decompress triangle record");
 }
}

struct Mesh {
 int width,side,across;
 double heightTolerance,gradeTolerance;
 std::vector<std::uint32_t> nodes;
 std::vector<Leaf> leaves;
 std::vector<Crossing> crossings;

 Mesh(int n,int side,double heightTolerance,double gradeTolerance)
  :width(n),side(side),across((n+side-1)/side),heightTolerance(heightTolerance),gradeTolerance(gradeTolerance){}
 std::array<Triangle,2> roots(int x,int y)const{
  const Point a{x,y},b{x+side,y},c{x+side,y+side},d{x,y+side};
  return {{{a,b,c},{a,c,d}}};
 }
 template<class Visit> void samples(Triangle t,Visit visit)const{
  const int x0=std::min({t.a.x,t.b.x,t.c.x}),x1=std::min(width,std::max({t.a.x,t.b.x,t.c.x}));
  const int y0=std::min({t.a.y,t.b.y,t.c.y}),y1=std::min(width,std::max({t.a.y,t.b.y,t.c.y}));
  for(int y=y0;y<y1;y++)for(int x=x0;x<x1;x++)if(t.contains(x,y))visit(x,y);
 }
 void subdivide(Triangle t,int size,size_t id,const Raster& raster,const std::vector<float>& grades,
                std::vector<std::uint32_t>& owner){
  const auto at=[&](Point p){return double(raster.heights[std::min(p.y,width-1)*width+std::min(p.x,width-1)]);};
  const double a=at(t.a),ab=at(t.b)-a,ac=at(t.c)-a;
  const double bx=t.b.x-t.a.x,by=t.b.y-t.a.y,cx=t.c.x-t.a.x,cy=t.c.y-t.a.y;
  const double det=bx*cy-by*cx;
  const double px=(ab*cy-ac*by)/det,py=(bx*ac-cx*ab)/det;
  double low=INF,high=-INF,lowGrade=INF,highGrade=-INF;
  samples(t,[&](int x,int y){
   const int u=y*width+x;
   const double error=raster.heights[u]-(a+px*(x-t.a.x)+py*(y-t.a.y));
   low=std::min(low,error);
   high=std::max(high,error);
   lowGrade=std::min(lowGrade,double(grades[u]));
   highGrade=std::max(highGrade,double(grades[u]));
  });
  if(low==INF){nodes[id]=Unassigned;return;}
  // Grade samples have one float rounding. Subtract its outward error from
  // the available split tolerance, and store the bounds outward as well.
  const float lowG=std::nextafter(float(lowGrade),-INFINITY);
  const float highG=std::nextafter(float(highGrade),INFINITY);
  const float lowZ=std::nextafter(float(low),-INFINITY);
  const float highZ=std::nextafter(float(high),INFINITY);
  if(size>1&&(double(highZ)-lowZ>2*heightTolerance||double(highG)-lowG>gradeTolerance)){
   const size_t next=nodes.size();
   nodes[id]=next;
   nodes.resize(next+4);
   const auto children=t.children();
   for(int i=0;i<4;i++)subdivide(children[i],size/2,next+i,raster,grades,owner);
   return;
  }
  const auto leaf=std::uint32_t(leaves.size());
  nodes[id]=LeafBit|leaf;
  leaves.push_back({lowZ,highZ,lowG,highG});
  samples(t,[&](int x,int y){owner[y*width+x]=leaf;});
 }
 std::uint32_t region(int x,int y)const{
  const int bx=x/side,by=y/side;
  const auto root=roots(bx*side,by*side);
  const bool first=root[0].contains(x,y);
  Triangle t=root[first?0:1];
  size_t i=2*(by*across+bx)+!first;
  while(!(nodes[i]&LeafBit)){
   const auto sub=t.children();
   int k=0;
   while(k<3&&!sub[k].contains(x,y))k++;
   i=nodes[i]+k;
   t=sub[k];
  }
  return nodes[i]&~LeafBit;
 }

 void build(const Raster& raster){
  std::vector<float> grades(raster.file.size());
  #pragma omp parallel for schedule(static)
  for(int y=0;y<width;y++)for(int x=0;x<width;x++)grades[y*width+x]=raster.grade(x,y);
  std::vector<std::uint32_t> owner(grades.size(),Unassigned);
  nodes.resize(2*across*across);
  for(int by=0;by<across;by++)for(int bx=0;bx<across;bx++){
   const auto root=roots(bx*side,by*side);
   const int id=2*(by*across+bx);
   for(int k=0;k<2;k++)subdivide(root[k],side,id+k,raster,grades,owner);
  }
  if(std::find(owner.begin(),owner.end(),Unassigned)!=owner.end())
   throw std::runtime_error("Triangle partition missed a raster node");
  struct Features {std::uint16_t low=65535,high=65535,vertical=65535;};
  std::unordered_map<std::uint64_t,Features> arcs;
  arcs.reserve(3*leaves.size());
  const auto floorUnits=[](double value,double scale){
   return std::uint16_t(std::min(65535.0,std::floor(std::max(0.0,value)*scale)));
  };
  for(int y=0;y<width;y++)for(int x=0;x<width;x++){
   const int u=y*width+x;
   const auto a=owner[u];
   for(int k=0;k<4;k++){
    const int xx=x+DX[k],yy=y+DY[k];
    if(xx<0||xx>=width||yy>=width)continue;
    const int v=yy*width+xx;
    const auto b=owner[v];
    if(a==b)continue;
    const auto key=(std::uint64_t(std::min(a,b))<<32)|std::max(a,b);
    auto& arc=arcs[key];
    const float g0=std::nextafter(std::min(grades[u],grades[v]),-INFINITY);
    const float g1=std::nextafter(std::max(grades[u],grades[v]),-INFINITY);
    arc.low=std::min(arc.low,floorUnits(g0,4));
    arc.high=std::min(arc.high,floorUnits(g1,4));
    arc.vertical=std::min(arc.vertical,floorUnits(std::abs(double(raster.heights[u])-raster.heights[v]),16));
   }
  }
  crossings.reserve(arcs.size());
  for(auto [key,f]:arcs)crossings.push_back({std::uint32_t(key>>32),std::uint32_t(key),f.low,f.high,f.vertical});
  std::sort(crossings.begin(),crossings.end(),[](const Crossing& a,const Crossing& b){
   return std::tie(a.from,a.to)<std::tie(b.from,b.to);
  });
 }
 void save(const char* filename)const{
  std::ofstream out(filename,std::ios::binary);
  const std::uint64_t header[]={Magic,std::uint64_t(width),std::uint64_t(side),nodes.size(),leaves.size(),crossings.size()};
  out.write(reinterpret_cast<const char*>(header),sizeof(header));
  write(out,nodes);write(out,leaves);write(out,crossings);
  out.close();
  if(!out)throw std::runtime_error("Cannot write triangle archive");
 }

 template<class Visit> void tileRoots(int tile,int tileSide,Visit visit)const{
  const int count=(width+tileSide-1)/tileSide,span=tileSide/side;
  const int x=(tile%count)*span,y=(tile/count)*span;
  for(int j=y;j<std::min(y+span,across);j++)for(int i=x;i<std::min(x+span,across);i++){
   visit(2*(j*across+i));visit(2*(j*across+i)+1);
  }
 }
 void saveTiled(const char* filename,int tileSide)const{
  if(tileSide<side||tileSide>16384||tileSide%side)
   throw std::runtime_error("Archive tile side must be a multiple of the root side");
  struct Tile {
   std::vector<std::uint8_t> tree;
   std::vector<Leaf> leaves;
   std::vector<Crossing> crossings;
  };
  const int count=(width+tileSide-1)/tileSide;
  std::vector<Tile> tiles(count*count);
  std::vector<std::uint32_t> newId(leaves.size()),first;
  std::uint32_t next=0;
  for(int k=0;k<int(tiles.size());k++){
   first.push_back(next);
   auto& tile=tiles[k];
   const auto record=[&](auto&& self,size_t id)->void{
    const auto value=nodes[id];
    if(value==Unassigned){tile.tree.push_back(0);return;}
    if(value&LeafBit){
     tile.tree.push_back(2);
     const auto old=value&~LeafBit;
     newId[old]=next++;
     tile.leaves.push_back(leaves[old]);
     return;
    }
    tile.tree.push_back(1);
    for(int i=0;i<4;i++)self(self,value+i);
   };
   tileRoots(k,tileSide,[&](size_t id){record(record,id);});
  }
  for(auto e:crossings){
   e.from=newId[e.from];e.to=newId[e.to];
   if(e.from>e.to)std::swap(e.from,e.to);
   const auto k=std::upper_bound(first.begin(),first.end(),e.from)-first.begin()-1;
   tiles[k].crossings.push_back(e);
  }
  std::ofstream out(filename,std::ios::binary);
  const std::uint64_t header[]={TiledMagic,std::uint64_t(width),std::uint64_t(side),
   std::uint64_t(tileSide),nodes.size(),leaves.size(),crossings.size()};
  out.write(reinterpret_cast<const char*>(header),sizeof(header));
  std::vector<std::uint64_t> offsets(tiles.size()+1);
  out.write(reinterpret_cast<const char*>(offsets.data()),offsets.size()*sizeof(offsets[0]));
  for(size_t k=0;k<tiles.size();k++){
   auto& tile=tiles[k];
   offsets[k]=out.tellp();
   const std::uint64_t sizes[]={tile.tree.size(),tile.leaves.size(),tile.crossings.size()};
   out.write(reinterpret_cast<const char*>(sizes),sizeof(sizes));
   std::sort(tile.crossings.begin(),tile.crossings.end(),[](const Crossing& a,const Crossing& b){
    return std::tie(a.from,a.to)<std::tie(b.from,b.to);
   });
   write(out,tile.tree);write(out,tile.leaves);write(out,tile.crossings);
  }
  offsets.back()=out.tellp();
  out.seekp(sizeof(header));
  out.write(reinterpret_cast<const char*>(offsets.data()),offsets.size()*sizeof(offsets[0]));
  out.close();
  if(!out)throw std::runtime_error("Cannot write tiled triangle archive");
 }
 void loadTiled(std::istream& in,std::uint64_t bytes){
  std::uint64_t header[7]{};
  in.read(reinterpret_cast<char*>(header),sizeof(header));
  const auto limit=std::uint64_t(width)*width;
  if(!in||header[1]!=std::uint64_t(width)||header[2]!=std::uint64_t(side)||
     header[3]<std::uint64_t(side)||header[3]>16384||header[3]%side||
     header[4]>4*limit||header[5]>limit||header[6]>4*limit)
   throw std::runtime_error("Mismatched tiled triangle archive");
  const int tileSide=header[3],count=(width+tileSide-1)/tileSide;
  std::vector<std::uint64_t> offsets(count*count+1);
  in.read(reinterpret_cast<char*>(offsets.data()),offsets.size()*sizeof(offsets[0]));
  if(!in||offsets.front()!=std::uint64_t(in.tellg())||offsets.back()!=bytes||
     !std::is_sorted(offsets.begin(),offsets.end()))
   throw std::runtime_error("Invalid triangle tile directory");
  nodes.resize(2*across*across);
  leaves.reserve(header[5]);crossings.reserve(header[6]);
  for(int k=0;k<count*count;k++){
   std::uint64_t sizes[3]{};
   in.read(reinterpret_cast<char*>(sizes),sizeof(sizes));
   if(!in||sizes[0]>header[4]||sizes[1]>header[5]-leaves.size()||sizes[2]>header[6]-crossings.size())
    throw std::runtime_error("Invalid triangle tile sizes");
   std::vector<std::uint8_t> tree;
   std::vector<Leaf> tileLeaves;
   std::vector<Crossing> tileCrossings;
   read(in,tree,sizes[0],false);read(in,tileLeaves,sizes[1],false);read(in,tileCrossings,sizes[2],false);
   if(std::uint64_t(in.tellg())!=offsets[k+1])throw std::runtime_error("Invalid triangle tile length");
   size_t pos=0,leaf=0;
   const auto restore=[&](auto&& self,size_t id,int span)->void{
    if(pos>=tree.size())throw std::runtime_error("Truncated triangle tree");
    const auto kind=tree[pos++];
    if(kind==0){nodes[id]=Unassigned;return;}
    if(kind==2&&leaf<tileLeaves.size()){
     nodes[id]=LeafBit|std::uint32_t(leaves.size());
     leaves.push_back(tileLeaves[leaf++]);return;
    }
    if(kind!=1||span==1||nodes.size()+4>header[4])throw std::runtime_error("Invalid triangle split");
    const size_t first=nodes.size();
    nodes[id]=first;
    nodes.resize(first+4);
    for(int i=0;i<4;i++)self(self,first+i,span/2);
   };
   tileRoots(k,tileSide,[&](size_t id){restore(restore,id,side);});
   if(pos!=tree.size()||leaf!=tileLeaves.size())throw std::runtime_error("Unexpected triangle tree data");
   for(const auto e:tileCrossings)if(e.from>=header[5]||e.to>=header[5])
    throw std::runtime_error("Invalid triangle crossing");
   crossings.insert(crossings.end(),tileCrossings.begin(),tileCrossings.end());
  }
  if(nodes.size()!=header[4]||leaves.size()!=header[5]||crossings.size()!=header[6])
   throw std::runtime_error("Mismatched triangle tile totals");
 }
 void load(const char* filename){
  std::ifstream in(filename,std::ios::binary|std::ios::ate);
  const auto bytes=in.tellg();
  in.seekg(0);
  std::uint64_t encoding=0;
  in.read(reinterpret_cast<char*>(&encoding),sizeof(encoding));
  in.seekg(0);
  if(encoding==TiledMagic){loadTiled(in,bytes);return;}
  std::uint64_t header[6]{};
  in.read(reinterpret_cast<char*>(header),sizeof(header));
  const bool raw=header[0]==RawMagic;
  if(!in||(!raw&&header[0]!=Magic)||header[1]!=std::uint64_t(width)||header[2]!=std::uint64_t(side)||
     header[3]>4ULL*width*width||header[4]>std::uint64_t(width)*width||header[5]>4ULL*width*width||
     (raw&&std::uint64_t(bytes)!=sizeof(header)+4*header[3]+sizeof(Leaf)*header[4]+sizeof(Crossing)*header[5]))
   throw std::runtime_error("Mismatched triangle archive");
  read(in,nodes,header[3],raw);read(in,leaves,header[4],raw);read(in,crossings,header[5],raw);
  if(in.tellg()!=bytes)throw std::runtime_error("Unexpected triangle archive bytes");
 }
};

struct LowerGraph {
 std::vector<std::uint32_t> rows;
 std::vector<Span> adjacent;
 explicit LowerGraph(const Mesh& mesh,const Metric& metric):rows(mesh.leaves.size()+1),adjacent(2*mesh.crossings.size()){
  for(const auto e:mesh.crossings){rows[e.from+1]++;rows[e.to+1]++;}
  for(size_t i=1;i<rows.size();i++)rows[i]+=rows[i-1];
  auto cursor=rows;
  for(const auto e:mesh.crossings){
   const double dz=e.vertical/16.0;
   const double ground=(Metric::penalty(e.lowGrade/4.0,metric.grade)+Metric::penalty(e.highGrade/4.0,metric.grade))/2;
   const double track=std::isfinite(metric.track)?Metric::penalty(100*dz/DIAG,metric.track):0;
   // The exact edge already pays for octile distance and absolute elevation
   // change. Only add its bounded surcharge to the contracted graph.
   const double residual=((STEP+metric.elevation*dz)*ground+STEP*track)*(1-1e-12);
   adjacent[cursor[e.from]++]={e.to,residual};
   adjacent[cursor[e.to]++]={e.from,residual};
  }
 }
 std::vector<double> distances(int finish)const{
  std::vector<double> d(rows.size()-1,INF);
  Queue pending;
  pending.emplace(d[finish]=0,finish);
  while(!pending.empty()){
   const auto [g,u]=pending.top();pending.pop();
   if(g!=d[u])continue;
   for(auto j=rows[u];j<rows[u+1];j++){
    const auto [v,c]=adjacent[j];
    if(g>=d[v])continue;
    const double next=std::max(g,std::nextafter(g+c,0));
    if(next<d[v])pending.emplace(d[v]=next,v);
   }
  }
  return d;
 }
};

struct Page {
 std::array<double,PageSide*PageSide> cost,penalty;
 std::array<std::uint32_t,PageSide*PageSide> regions;
 std::array<std::int8_t,PageSide*PageSide> previous;
 Page(){cost.fill(INF);previous.fill(-1);}
};
struct FineGrid {
 const Mesh& mesh;
 const Raster& raster;
 int across,allocated=0;
 std::vector<std::unique_ptr<Page>> pages;
 FineGrid(const Mesh& mesh,const Raster& raster):mesh(mesh),raster(raster),
  across((mesh.width+PageSide-1)/PageSide),pages(across*across){}
 static int index(int x,int y){return (y%PageSide)*PageSide+x%PageSide;}
 Page& at(int x,int y){
  const int bx=x/PageSide,by=y/PageSide;
  auto& page=pages[by*across+bx];
  if(page)return *page;
  page=std::make_unique<Page>();
  allocated++;
  for(int yy=by*PageSide;yy<std::min(mesh.width,(by+1)*PageSide);yy++)
   for(int xx=bx*PageSide;xx<std::min(mesh.width,(bx+1)*PageSide);xx++){
    const auto i=index(xx,yy);
    page->regions[i]=mesh.region(xx,yy);
    page->penalty[i]=Metric::penalty(raster.grade(xx,yy),raster.file.metric.grade);
   }
  return *page;
 }
};

struct Trial {Results result;double lowerMs;int pages;};
double exactEdge(const Metric& metric,double dz,double length,double a,double b){
 const double track=std::isfinite(metric.track)?Metric::penalty(100*dz/length,metric.track):0;
 return (length+metric.elevation*dz)*(1+(a+b)/2)+length*track;
}
Trial query(const Raster& raster,const Mesh& mesh,const LowerGraph& graph,int sx,int sy,int gx,int gy){
 const auto began=Clock::now();
 const auto h=graph.distances(mesh.region(gx,gy));
 const double lowerMs=milliseconds(began);
 const int n=mesh.width,start=sy*n+sx,goal=gy*n+gx;
 const auto& metric=raster.file.metric;
 FineGrid grid(mesh,raster);
 const double goalHeight=raster.heights[goal];
 const auto potential=[&](int x,int y,double z,int region){
  const int dx=std::abs(gx-x),dy=std::abs(gy-y),diag=std::min(dx,dy);
  return (diag*DIAG+(std::max(dx,dy)-diag)*STEP+metric.elevation*std::abs(z-goalHeight)+h[region])*(1-1e-12);
 };
 using Event=std::tuple<double,double,int>;
 std::priority_queue<Event,std::vector<Event>,std::greater<>> pending;
 auto& first=grid.at(sx,sy);
 const auto firstIndex=grid.index(sx,sy);
 first.cost[firstIndex]=0;
 pending.emplace(potential(sx,sy,raster.heights[start],first.regions[firstIndex]),0,start);
 int expanded=0;
 while(!pending.empty()){
  const auto [f,g,u]=pending.top();pending.pop();
  const int x=u%n,y=u/n,i=grid.index(x,y);
  auto& current=grid.at(x,y);
  if(g!=current.cost[i])continue;
  expanded++;
  if(u==goal){
   std::vector<double> edges;
   for(int v=u;v!=start;){
    const int xx=v%n,yy=v/n,j=grid.index(xx,yy);
    const auto& page=grid.at(xx,yy);
    const int k=page.previous[j];
    if(k<0||edges.size()>=raster.file.size())throw std::runtime_error("Invalid triangle route witness");
    const int px=xx-DX[k],py=yy-DY[k],p=py*n+px;
    edges.push_back(exactEdge(metric,std::abs(double(raster.heights[v])-raster.heights[p]),k%4<2?STEP:DIAG,
     page.penalty[j],grid.at(px,py).penalty[grid.index(px,py)]));
    v=p;
   }
   double sum=0;
   for(auto it=edges.rbegin();it!=edges.rend();it++)sum+=*it;
   if(std::abs(sum-g)>1e-10*g)throw std::runtime_error("Triangle route witness disagrees");
   return {{g,expanded,milliseconds(began)},lowerMs,grid.allocated};
  }
  const double z=raster.heights[u],a=current.penalty[i];
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<0||yy<0||xx>=n||yy>=n)continue;
   const int j=grid.index(xx,yy),v=yy*n+xx;
   auto& page=grid.at(xx,yy);
   if(g>=page.cost[j])continue;
   const double vz=raster.heights[v];
   const double next=g+exactEdge(metric,std::abs(z-vz),k%4<2?STEP:DIAG,a,page.penalty[j]);
   if(next>=page.cost[j])continue;
   page.cost[j]=next;
   page.previous[j]=k;
   pending.emplace(next+potential(xx,yy,vz,page.regions[j]),next,v);
  }
 }
 throw std::runtime_error("Triangle search found no route");
}

struct BidirPages {
 struct Labels {
  std::array<double,PageSide*PageSide> costs;
  std::array<std::int8_t,PageSide*PageSide> parent;
  Labels(){costs.fill(INF);parent.fill(-1);}
 };
 struct TerrainPage {
  int id=-1;
  std::array<float,PageSide*PageSide> height;
  std::array<double,PageSide*PageSide> penalty;
 };
 static constexpr size_t terrainLimit=4096;
 const Raster& raster;
 const int n,across;
 const bool mapped;
 std::array<std::vector<std::unique_ptr<Labels>>,2> labels;
 std::vector<TerrainPage*> lookup;
 std::vector<TerrainPage> terrain;
 size_t nextPage=0;
 int allocated=0;
 explicit BidirPages(const Raster& raster,bool mapped):raster(raster),n(raster.file.width),
  across((n+PageSide-1)/PageSide),mapped(mapped),lookup(across*across),terrain(terrainLimit){
  for(auto& direction:labels)direction.resize(lookup.size());
 }
 int pageId(int x,int y)const{return (y/PageSide)*across+x/PageSide;}
 double cost(int direction,int page,int cell)const{
  const auto& p=labels[direction][page];
  return p?p->costs[cell]:INF;
 }
 void set(int direction,int page,int cell,double cost,int parent){
  auto& p=labels[direction][page];
  if(!p){p=std::make_unique<Labels>();allocated++;}
  p->costs[cell]=cost;
  p->parent[cell]=parent;
 }
 std::pair<double,double> sample(int page,int cell){
  auto* p=lookup[page];
  if(!p){
   p=&terrain[nextPage++%terrainLimit];
   if(p->id>=0)lookup[p->id]=nullptr;
   p->id=page;
   lookup[page]=p;
   const int x=page%across*PageSide,y=page/across*PageSide;
   const int x0=std::max(0,x-1),y0=std::max(0,y-1);
   const int x1=std::min(n,x+PageSide+1),y1=std::min(n,y+PageSide+1);
   constexpr int pitch=PageSide+2;
   std::array<float,pitch*pitch> halo;
   for(int yy=y0;yy<y1;yy++){
    auto* row=halo.data()+(yy-y0)*pitch;
    if(mapped)std::copy_n(raster.heights+yy*n+x0,x1-x0,row);
    else raster.file.readTerrain(yy*n+x0,row,x1-x0);
   }
   const auto value=[&](int xx,int yy){return double(halo[(yy-y0)*pitch+xx-x0]);};
   for(int yy=y;yy<std::min(n,y+PageSide);yy++)
    for(int xx=x;xx<std::min(n,x+PageSide);xx++){
     const auto i=FineGrid::index(xx,yy);
     const int xm=std::max(0,xx-1),xp=std::min(n-1,xx+1);
     const int ym=std::max(0,yy-1),yp=std::min(n-1,yy+1);
     const double dx=(value(xp,yy)-value(xm,yy))/((xp-xm)*STEP);
     const double dy=(value(xx,yp)-value(xx,ym))/((yp-ym)*STEP);
     p->height[i]=value(xx,yy);
     p->penalty[i]=Metric::penalty(100*std::hypot(dx,dy),raster.file.metric.grade);
    }
  }
  return {p->height[cell],p->penalty[cell]};
 }
};

// Dijkstra never inserts a key smaller than the key it just removed.
// Positive binary64 keys sort in the same order as their unsigned bit patterns.
struct FineQueue {
 using Entry=std::pair<std::uint64_t,int>;
 std::array<std::vector<Entry>,65> buckets;
 std::uint64_t last=0;
 size_t size=0;
 size_t bucket(std::uint64_t key)const{
  const auto different=key^last;
  return different?64-__builtin_clzll(different):0;
 }
 bool empty()const{return size==0;}
 void emplace(double cost,int node){
  const auto key=bits(cost);
  buckets[bucket(key)].emplace_back(key,node);
  size++;
 }
 std::pair<double,int> top(){
  if(buckets[0].empty()){
   size_t i=1;
   while(buckets[i].empty())i++;
   last=std::min_element(buckets[i].begin(),buckets[i].end())->first;
   for(const auto& entry:buckets[i])buckets[bucket(entry.first)].push_back(entry);
   buckets[i].clear();
  }
  const auto [key,node]=buckets[0].back();
  double cost;
  std::memcpy(&cost,&key,sizeof(cost));
  return {cost,node};
 }
 void pop(){buckets[0].pop_back();size--;}
};

Trial bidirectional(const Raster& raster,const Mesh* mesh,const LowerGraph* graph,bool mapped,
                    int sx,int sy,int gx,int gy){
 const auto began=Clock::now();
 const int n=raster.file.width,start=sy*n+sx,goal=gy*n+gx;
 if(start==goal)return {{0,0,milliseconds(began)},0,0};
 const auto& metric=raster.file.metric;
 const std::array<int,2> endpoint{start,goal};
 const std::array<double,2> heights{raster.file.elevation(start),raster.file.elevation(goal)};
 std::array<std::vector<double>,2> h;
 if(mesh){
  h[0]=graph->distances(mesh->region(gx,gy));
  h[1]=graph->distances(mesh->region(sx,sy));
 }
 const double lowerMs=milliseconds(began);
 BidirPages grid(raster,mapped);
 std::array<FineQueue,2> pending;
 std::array<int,2> expanded{};
 for(int d=0;d<2;d++){
  const int v=endpoint[d],x=v%n,y=v/n;
  grid.set(d,grid.pageId(x,y),FineGrid::index(x,y),0,-1);
  pending[d].emplace(0,v);
 }
 double best=INF;
 int meet=-1;
 const auto clean=[&](int d){
  auto& q=pending[d];
  while(!q.empty()){
   const auto [g,u]=q.top();
   const int x=u%n,y=u/n;
   if(g==grid.cost(d,grid.pageId(x,y),FineGrid::index(x,y)))break;
   q.pop();
  }
 };
 const auto lower=[&](int d,int x,int y,double z){
  const int target=endpoint[1-d];
  const int dx=std::abs(x-target%n),dy=std::abs(y-target/n),diag=std::min(dx,dy);
  return (diag*DIAG+(std::max(dx,dy)-diag)*STEP+
   metric.elevation*std::abs(z-heights[1-d])+
   (mesh?h[d][mesh->region(x,y)]:0))*(1-1e-12);
 };
 for(;;){
  clean(0);clean(1);
  if(pending[0].empty()||pending[1].empty())break;
  // The two minimum unsettled distances certify the complete witness.
  if(std::isfinite(best)&&static_cast<long double>(pending[0].top().first)+pending[1].top().first>=best)break;
  const int d=expanded[0]<=expanded[1]?0:1;
  auto& q=pending[d];
  const auto [g,u]=q.top();q.pop();
  expanded[d]++;
  const int x=u%n,y=u/n;
  const auto [z,a]=grid.sample(grid.pageId(x,y),FineGrid::index(x,y));
  if(std::isfinite(best)&&g+lower(d,x,y,z)>best*(1+1e-12))continue;
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<0||xx>=n||yy<0||yy>=n)continue;
   const int page=grid.pageId(xx,yy),cell=FineGrid::index(xx,yy),v=yy*n+xx;
   const double old=grid.cost(d,page,cell);
   if(g>=old)continue;
   const auto [vz,b]=grid.sample(page,cell);
   const double next=g+exactEdge(metric,std::abs(z-vz),k%4<2?STEP:DIAG,a,b);
   if(next>=old)continue;
   const double candidate=next+grid.cost(1-d,page,cell);
   if(candidate<best){best=candidate;meet=v;}
   grid.set(d,page,cell,next,k);
   q.emplace(next,v);
  }
 }
 if(meet<0)throw std::runtime_error("Bidirectional search found no route");
 std::array<std::vector<double>,2> edges;
 for(int d=0;d<2;d++)for(int v=meet;v!=endpoint[d];){
  const int x=v%n,y=v/n,cell=FineGrid::index(x,y),page=grid.pageId(x,y);
  const int k=grid.labels[d][page]->parent[cell];
  if(k<0||edges[d].size()>=raster.file.size())throw std::runtime_error("Invalid bidirectional witness");
  const int px=x-DX[k],py=y-DY[k],p=py*n+px;
  const auto [z,a]=grid.sample(page,cell);
  const auto [pz,b]=grid.sample(grid.pageId(px,py),FineGrid::index(px,py));
  edges[d].push_back(exactEdge(metric,std::abs(z-pz),k%4<2?STEP:DIAG,a,b));
  v=p;
 }
 double sum=0;
 for(auto it=edges[0].rbegin();it!=edges[0].rend();it++)sum+=*it;
 for(double edge:edges[1])sum+=edge;
 if(std::abs(sum-best)>1e-10*best)throw std::runtime_error("Bidirectional witness disagrees");
 return {{sum,expanded[0]+expanded[1],milliseconds(began)},lowerMs,grid.allocated};
}

int run(int argc,char** argv){
 if(argc<6)throw std::runtime_error("usage: mesh terrain.npy width rootSide mesh.bin build heightTolerance gradeTolerance"
  " | query|bidir|bidir-mapped [count [first]] | tile output.bin tileSide");
 const auto began=Clock::now();
 const int n=std::stoi(argv[2]),side=std::stoi(argv[3]);
 if(n<2||n>20000||side<2||side>256||(side&(side-1)))throw std::runtime_error("Invalid grid or root size");
 Raster raster(argv[1],n);
 const std::string mode=argv[5];
 if(mode=="build"&&argc==8){
  const double z=std::stod(argv[6]),grade=std::stod(argv[7]);
  if(!std::isfinite(z)||!std::isfinite(grade)||z<=0||grade<=0)throw std::runtime_error("Invalid mesh tolerances");
  Mesh mesh(n,side,z,grade);
  mesh.build(raster);
  mesh.save(argv[4]);
  std::cout<<"build_ms="<<milliseconds(began)<<" triangles="<<mesh.leaves.size()
           <<" tree_nodes="<<mesh.nodes.size()<<" crossings="<<mesh.crossings.size()<<std::endl;
  return 0;
 }
 if(mode=="tile"&&argc==8){
  Mesh mesh(n,side,0,0);
  mesh.load(argv[4]);
  mesh.saveTiled(argv[6],std::stoi(argv[7]));
  std::cout<<"tile_ms="<<milliseconds(began)<<" triangles="<<mesh.leaves.size()<<std::endl;
  return 0;
 }
 if((mode!="query"&&mode!="bidir"&&mode!="bidir-mapped")||argc>8)throw std::runtime_error("Invalid mesh mode");
 Mesh mesh(n,side,0,0);
 std::unique_ptr<LowerGraph> graph;
 if(std::string(argv[4])!="-"){
  mesh.load(argv[4]);
  graph=std::make_unique<LowerGraph>(mesh,raster.file.metric);
 }else if(mode=="query")throw std::runtime_error("One-way query needs a mesh");
 std::vector<Crossing>().swap(mesh.crossings);
 const auto leaves=mesh.leaves.size();
 std::vector<Leaf>().swap(mesh.leaves);
 const auto count=argc>=7?std::stoi(argv[6]):12,first=argc==8?std::stoi(argv[7]):0;
 if(count>12||count<=first||first<0)throw std::runtime_error("Invalid benchmark pair range");
 std::cout<<"load_ms="<<milliseconds(began)<<" triangles="<<leaves<<std::endl;
 const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},{83,15,15,80},
  {12,12,84,85},{17,81,89,32},{31,42,49,54},{73,27,61,41},{18,75,39,64},
  {56,76,79,85},{27,15,65,34},{78,49,46,74}};
 for(int i=first;i<count;i++){
  const auto& p=pairs[i];
  const int sx=p[0]*(n-1)/100,sy=p[1]*(n-1)/100,gx=p[2]*(n-1)/100,gy=p[3]*(n-1)/100;
  const auto trial=mode=="query"?query(raster,mesh,*graph,sx,sy,gx,gy)
   :bidirectional(raster,graph?&mesh:nullptr,graph.get(),mode=="bidir-mapped",sx,sy,gx,gy);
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

#ifndef FROSTMAPPER_ADAPTIVE_TRIANGLES_NO_MAIN
int main(int argc,char** argv){
 try{return run(argc,argv);}
 catch(const std::exception& error){std::cerr<<error.what()<<std::endl;return 2;}
}
#endif
