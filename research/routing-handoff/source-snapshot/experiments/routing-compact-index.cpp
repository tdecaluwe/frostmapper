// Exact symmetric tiled routing with witness pruning and lossless storage.
#define FROSTMAPPER_EXTENT_NO_MAIN
#include "routing-extent-index.cpp"
#include <zstd.h>
#include <filesystem>
#include <list>
#include <set>
#include <unordered_map>
#include <sys/resource.h>
#include <sys/mman.h>

using Bytes=std::vector<std::uint8_t>;
using Cuts=std::vector<std::uint32_t>;
size_t cacheLimit(){
 const char* value=std::getenv("FROSTMAPPER_CACHE_MIB");
 return (value?std::stoull(value):24ULL)<<20;
}

template<class T> void append(Bytes& bytes,T value){
 const auto* p=reinterpret_cast<const std::uint8_t*>(&value);
 bytes.insert(bytes.end(),p,p+sizeof(T));
}
template<class T> T read(const Bytes& bytes,size_t offset){
 if(offset+sizeof(T)>bytes.size())throw std::runtime_error("Truncated shortcut record");
 T value;
 std::memcpy(&value,bytes.data()+offset,sizeof(value));
 return value;
}

Bytes compress(const Bytes& plain){
 Bytes output(ZSTD_compressBound(plain.size()));
 const size_t size=ZSTD_compress(output.data(),output.size(),plain.data(),plain.size(),12);
 if(ZSTD_isError(size))throw std::runtime_error(ZSTD_getErrorName(size));
 output.resize(size);
 return output;
}

constexpr std::uint8_t predictedFormat=2;

double asDouble(std::uint64_t key){
 double value;
 std::memcpy(&value,&key,sizeof(value));
 return value;
}

struct CostPrediction {
 std::vector<std::uint64_t> above,current;
 std::uint64_t left=0,topLeft=0;
 explicit CostPrediction(size_t width):above(width),current(width){}
 std::uint64_t at(size_t column)const{
  const auto top=above[column];
  if(left&&top&&topLeft&&(left>>52)==(top>>52)&&(left>>52)==(topLeft>>52)){
   // At a shared exponent, binary64 bit differences count equal-sized steps.
   // Keep the prediction and residual in unsigned arithmetic on every CPU.
   return left+(top-topLeft);
  }
  return top?top:left;
 }
 void record(size_t column,std::uint64_t key){
  current[column]=left=key;
  topLeft=above[column];
 }
 void nextRow(){
  above.swap(current);
  std::fill(current.begin(),current.end(),0);
  left=topLeft=0;
 }
};

template<class Cost>
Bytes packRows(const Cuts& cuts,const std::uint16_t* targets,Cost cost){
 const size_t n=cuts.size()-1;
 Bytes plain{predictedFormat};
 plain.reserve(1+sizeof(std::uint32_t)*cuts.size()+10*size_t(cuts.back()));
 for(const auto cut:cuts)append(plain,cut);
 for(size_t e=0;e<cuts.back();e++)append(plain,targets[e]);
 CostPrediction prediction(n);
 for(size_t i=0;i<n;i++){
  for(size_t e=cuts[i];e<cuts[i+1];e++){
   const auto column=targets[e];
   const auto key=cost(e),difference=key-prediction.at(column);
   append(plain,(difference<<1)^(0-(difference>>63)));
   prediction.record(column,key);
  }
  prediction.nextRow();
 }
 return compress(plain);
}

Bytes pack(const Tile& tile){
 const size_t n=tile.portals.size();
 std::vector<std::uint8_t> remove(n*n);
 for(size_t k=0;k<n;k++)for(size_t i=0;i<n;i++){
  const double a=tile.arcs[i*n+k];
  if(k==i||!std::isfinite(a))continue;
  #pragma omp simd
  for(size_t j=i+1;j<n;j++){
   const double b=tile.arcs[k*n+j],c=tile.arcs[i*n+j];
   const double sum=a+b;
   // FastTwoSum: at equality the error must be nonpositive as well.
   const double error=(std::max(a,b)-sum)+std::min(a,b);
   if(a<c&&b<c&&(sum<c||(sum==c&&error<=0)))remove[i*n+j]=1;
  }
 }
 Cuts cuts{0};
 std::vector<std::uint16_t> targets;
 std::vector<std::uint64_t> keys;
 for(size_t i=0;i<n;i++){
  for(size_t j=i+1;j<n;j++){
   const double c=tile.arcs[i*n+j];
   if(remove[i*n+j]||!std::isfinite(c))continue;
   targets.push_back(j);
   keys.push_back(bits(c));
  }
  cuts.push_back(targets.size());
 }
 return packRows(cuts,targets.data(),[&](size_t e){return keys[e];});
}

// A decoded tile is dropped as a unit. Return its pages to the OS on eviction
// rather than leaving differently sized tile allocations in the general heap.
template<class T> struct TileAllocator {
 using value_type=T;
 TileAllocator()=default;
 template<class U> TileAllocator(const TileAllocator<U>&){}
 T* allocate(size_t n){
  void* memory=mmap(nullptr,n*sizeof(T),PROT_READ|PROT_WRITE,MAP_PRIVATE|MAP_ANONYMOUS,-1,0);
  if(memory==MAP_FAILED)throw std::bad_alloc();
  return static_cast<T*>(memory);
 }
 void deallocate(T* ptr,size_t n){if(n)munmap(ptr,n*sizeof(T));}
 template<class U> bool operator==(const TileAllocator<U>&)const{return true;}
 template<class U> bool operator!=(const TileAllocator<U>&)const{return false;}
};
template<class T> using TileArray=std::vector<T,TileAllocator<T>>;

struct Rows {
 std::vector<int> compact;
 Cuts forward,reverse;
 TileArray<std::uint16_t> targets,from;
 TileArray<std::uint32_t> reverseArc;
 TileArray<double> costs;
 size_t bytes() const {
  return compact.size()*sizeof(int)+(forward.size()+reverse.size())*sizeof(std::uint32_t)
    +(targets.size()+from.size())*sizeof(std::uint16_t)+reverseArc.size()*sizeof(std::uint32_t)
    +costs.size()*sizeof(double);
 }
 template<class Visit> void edges(int portal,Visit visit)const{
  for(size_t e=forward[portal];e<forward[portal+1];e++)visit(compact[targets[e]],costs[e]);
  for(size_t e=reverse[portal];e<reverse[portal+1];e++)visit(compact[from[e]],costs[reverseArc[e]]);
 }
};

Rows unpack(const Bytes& packed,size_t n,Bytes& plain,ZSTD_DCtx* decoder){
 const auto size=ZSTD_getFrameContentSize(packed.data(),packed.size());
 if(size>(96ULL<<20))throw std::runtime_error("Invalid shortcut record size");
 plain.resize(size);
 if(ZSTD_decompressDCtx(decoder,plain.data(),plain.size(),packed.data(),packed.size())!=size)
  throw std::runtime_error("Could not decompress shortcuts");
 const auto format=read<std::uint8_t>(plain,0);
 if(format>predictedFormat)throw std::runtime_error("Unknown shortcut encoding");
 Rows result;
 result.forward.resize(n+1);
 for(size_t i=0;i<=n;i++)result.forward[i]=read<std::uint32_t>(plain,1+4*i);
 const size_t m=result.forward[n],targetBase=1+4*(n+1),weightBase=targetBase+2*m;
 if(weightBase+8*m!=size||result.forward[0]!=0||
    !std::is_sorted(result.forward.begin(),result.forward.end()))
  throw std::runtime_error("Invalid shortcut arrays");
 result.reverse.resize(n+1);
 result.targets.resize(m);
 result.from.resize(m);
 result.costs.resize(m);
 result.reverseArc.resize(m);
 for(size_t i=0;i<n;i++){
  size_t previous=i;
  for(size_t e=result.forward[i];e<result.forward[i+1];e++){
   const auto j=read<std::uint16_t>(plain,targetBase+2*e);
   if(j>=n||j<=previous)throw std::runtime_error("Invalid shortcut target");
   result.targets[e]=j;
   result.reverse[j+1]++;
   previous=j;
  }
 }
 for(size_t i=0;i<n;i++)result.reverse[i+1]+=result.reverse[i];
 auto cursor=result.reverse;
 CostPrediction prediction(n);
 std::uint64_t previous=0;
 for(size_t i=0;i<n;i++){
  for(size_t e=result.forward[i];e<result.forward[i+1];e++){
   const auto column=result.targets[e];
   std::uint64_t key=0;
   if(format==predictedFormat){
    std::uint64_t residual;
    std::memcpy(&residual,plain.data()+weightBase+8*e,sizeof(residual));
    key=prediction.at(column)+((residual>>1)^(0-(residual&1)));
    prediction.record(column,key);
   }else{
    for(int byte=0;byte<8;byte++)key|=std::uint64_t(plain[weightBase+m*byte+e])<<(8*byte);
    if(format==1)key^=previous;
    previous=key;
   }
   result.costs[e]=asDouble(key);
   const auto b=cursor[column]++;
   result.from[b]=i;
   result.reverseArc[b]=e;
  }
  if(format==predictedFormat)prediction.nextRow();
 }
 return result;
}

struct PackedTile {
 Tile geometry;
 Bytes packed;
 std::uint64_t offset=0;
 std::uint32_t length=0;
};

int gridPortalId(int u,int n,int side,int across);

struct Cache {
 using Entry=std::pair<Rows,std::list<int>::iterator>;
 const std::vector<PackedTile>& tiles;
 std::ifstream archive;
 const int width,side,across;
 const std::vector<int>* liveIds=nullptr;
 std::list<int> order;
 std::unordered_map<int,Entry> rows;
 size_t used=0,peak=0,loads=0,limit=cacheLimit();
 Bytes compressed,plain;
 std::function<void(int,Bytes&)> recordSource;
 std::unique_ptr<ZSTD_DCtx,decltype(&ZSTD_freeDCtx)> decoder{ZSTD_createDCtx(),ZSTD_freeDCtx};
 Cache(const std::vector<PackedTile>& all,const char* filename,int n,int step,int count)
  :tiles(all),width(n),side(step),across(count){
  if(filename)archive.open(filename,std::ios::binary);
  if(filename&&!archive)throw std::runtime_error("Cannot open shortcut archive");
  if(!decoder)throw std::runtime_error("Cannot allocate shortcut decoder");
 }
 const Rows& get(int i){
  auto found=rows.find(i);
  if(found!=rows.end()){
   order.splice(order.begin(),order,found->second.second);
   return found->second.first;
  }
  const auto& tile=tiles[i];
  compressed.resize(tile.length);
  if(recordSource)recordSource(i,compressed);
  else {
   archive.seekg(tile.offset);
   archive.read(reinterpret_cast<char*>(compressed.data()),tile.length);
   if(!archive)throw std::runtime_error("Truncated shortcut file");
  }
  const auto& t=tile.geometry;
  auto boundary=rect(t.x0,t.y0,t.x1,t.y1,width);
  auto decoded=unpack(compressed,boundary.portals.size(),plain,decoder.get());
  decoded.compact.reserve(boundary.portals.size());
  for(int v:boundary.portals){
   const int id=gridPortalId(v,width,side,across);
   decoded.compact.push_back(liveIds?liveIds->at(id):id);
  }
  loads++;
  if(loads%5000==0)std::cerr<<"Decoded records so far: "<<loads<<std::endl;
  const size_t bytes=decoded.bytes();
  while(!order.empty()&&used+bytes>limit){
   const int old=order.back();
   order.pop_back();
   used-=rows.at(old).first.bytes();
   rows.erase(old);
  }
  used+=bytes;
  peak=std::max(peak,used);
  order.push_front(i);
  return rows.emplace(i,Entry{std::move(decoded),order.begin()}).first->second.first;
 }
 void forget(int i){
  auto found=rows.find(i);
  if(found==rows.end())return;
  used-=found->second.first.bytes();
  order.erase(found->second.second);
  rows.erase(found);
 }
};

double roundedAdd(double a,double b,bool up){
 const double sum=a+b;
 if(!std::isfinite(sum))return sum;
 const double error=(std::max(a,b)-sum)+std::min(a,b);
 if(up&&error>0)return std::nextafter(sum,INF);
 if(!up&&error<0)return std::nextafter(sum,0.0);
 return sum;
}

std::array<std::uint64_t,3> metricSignature(const Metric& metric){
 return {bits(metric.elevation),bits(metric.grade),bits(metric.track)};
}

size_t checkMetric(std::istream& stream,bool tagged,const Metric& metric){
 if(!tagged){
  if(!metric.original())throw std::runtime_error("Legacy index requires the original cost profile");
  return 3*sizeof(std::uint64_t);
 }
 std::array<std::uint64_t,3> weights{};
 stream.read(reinterpret_cast<char*>(weights.data()),sizeof(weights));
 if(!stream||weights!=metricSignature(metric))throw std::runtime_error("Index cost profile does not match");
 return 3*sizeof(std::uint64_t)+sizeof(weights);
}

struct PortalBounds {
 struct Page {
  std::vector<float> height;
  std::vector<double> lo;
  std::vector<std::uint16_t> delta;
  std::list<size_t>::iterator recent;
  std::vector<double> hi;
 };
 static constexpr size_t pageSize=2048;
 static constexpr size_t pageLimit=32;
 size_t cachedPages=pageLimit;
 int count=0;
 size_t portals=0,headerBytes=3*sizeof(std::uint64_t);
 std::vector<double> lo;
 std::vector<std::uint16_t> delta;
 std::vector<float> heights;
 mutable std::ifstream input;
 mutable std::list<size_t> recent;
 mutable std::unordered_map<size_t,Page> pages;
 mutable size_t pageLoads=0;
 size_t stride=pageSize;
 std::function<void(size_t,Page&)> pageSource;

 const Page& page(size_t index)const{
  auto found=pages.find(index);
  if(found!=pages.end()){
   recent.splice(recent.begin(),recent,found->second.recent);
   return found->second;
  }
  if(pages.size()>=cachedPages){
   pages.erase(recent.back());
   recent.pop_back();
  }
  const size_t first=index*stride*count;
  const size_t length=std::min(stride,portals-index*stride)*count;
  recent.push_front(index);
  Page record{{},{},{},recent.begin(),{}};
  if(pageSource){
   pageSource(index,record);
   pageLoads++;
   return pages.emplace(index,std::move(record)).first->second;
  }
  record.height.resize(length/count);
  input.seekg(headerBytes+(first/count)*sizeof(float));
  input.read(reinterpret_cast<char*>(record.height.data()),record.height.size()*sizeof(float));
  record.lo.resize(length);
  record.delta.resize(length);
  const size_t base=headerBytes+portals*sizeof(float);
  input.seekg(base+first*sizeof(double));
  input.read(reinterpret_cast<char*>(record.lo.data()),length*sizeof(double));
  input.seekg(base+portals*count*sizeof(double)+first*sizeof(std::uint16_t));
  input.read(reinterpret_cast<char*>(record.delta.data()),length*sizeof(std::uint16_t));
  if(!input)throw std::runtime_error("Cannot read portal landmark page");
  pageLoads++;
  return pages.emplace(index,std::move(record)).first->second;
 }
 float height(int v)const{return page(size_t(v)/stride).height[size_t(v)%stride];}
 void get(int v,std::array<std::pair<double,double>,12>& result)const{
  const auto& p=page(size_t(v)/stride);
  size_t i=(size_t(v)%stride)*count;
  for(int l=0;l<count;l++,i++){
   const double lower=p.lo[i];
   if(!p.hi.empty()){result[l]={lower,p.hi[i]};continue;}
   if(p.delta[i]==65535){result[l]={lower,INF};continue;}
   const auto upperBits=bits(lower)+p.delta[i];
   double upper;
   std::memcpy(&upper,&upperBits,sizeof(upper));
   result[l]={lower,upper};
  }
 }
 void save(const char* filename,const Metric& metric)const{
  std::ofstream out(filename,std::ios::binary);
  const std::uint64_t header[]={0x324c54524f504d46ULL,portals,std::uint64_t(count)};
  out.write(reinterpret_cast<const char*>(header),sizeof(header));
  const auto weights=metricSignature(metric);
  out.write(reinterpret_cast<const char*>(weights.data()),sizeof(weights));
  out.write(reinterpret_cast<const char*>(heights.data()),heights.size()*sizeof(float));
  out.write(reinterpret_cast<const char*>(lo.data()),lo.size()*sizeof(double));
  out.write(reinterpret_cast<const char*>(delta.data()),delta.size()*sizeof(std::uint16_t));
  if(!out)throw std::runtime_error("Cannot save portal landmarks");
 }
 void load(const char* filename,size_t expected,const Metric& metric) {
  input.open(filename,std::ios::binary);
  std::uint64_t header[3]{};
  input.read(reinterpret_cast<char*>(header),sizeof(header));
  if((header[0]!=0x314c54524f504d46ULL&&header[0]!=0x324c54524f504d46ULL)||header[1]!=expected||header[2]<1||header[2]>12)
   throw std::runtime_error("Mismatched portal landmark archive");
  headerBytes=checkMetric(input,header[0]==0x324c54524f504d46ULL,metric);
  portals=expected;count=header[2];
  input.seekg(0,std::ios::end);
  const size_t expectedSize=headerBytes+portals*(sizeof(float)+count*(sizeof(double)+sizeof(std::uint16_t)));
  if(!input||size_t(input.tellg())!=expectedSize)throw std::runtime_error("Truncated portal landmark archive");
 }
};

struct QueryLabels {
 struct Label {
  double cost=INF,h=-1;
  int previous=-1,via=-1,id=-1,index=-1;
 };
 static constexpr int stride=256;
 using Page=std::array<Label,stride>;
 std::unordered_map<int,std::unique_ptr<Page>> pages;
 int activePage=-1;
 Page* active=nullptr;
 Label& at(int v) {
  const int p=v/stride;
  if(p!=activePage){
   auto& slot=pages[p];
   if(!slot)slot=std::make_unique<Page>();
   active=slot.get();activePage=p;
  }
  return (*active)[v%stride];
 }
 const Label& read(int v) const {
  return (*pages.at(v/stride))[v%stride];
 }
};

struct PortalHeap {
 using Label=QueryLabels::Label;
 std::vector<Label*> items;
 size_t peak=0;
 double weight=1;
 explicit PortalHeap(double w=1):weight(w){}
 bool before(const Label& a,const Label& b)const{
  const double fa=a.cost+weight*a.h,fb=b.cost+weight*b.h;
  if(fa!=fb)return fa<fb;
  if(a.h!=b.h)return a.h<b.h;
  if(a.cost!=b.cost)return a.cost<b.cost;
  return a.id<b.id;
 }
 bool empty()const{return items.empty();}
 void decrease(Label& entry){
  size_t at=entry.index<0?items.size():size_t(entry.index);
  if(at==items.size())items.push_back(&entry);
  peak=std::max(peak,items.size());
  while(at>0){
   const size_t parent=(at-1)/4;
   if(!before(entry,*items[parent]))break;
   items[at]=items[parent];items[at]->index=at;at=parent;
  }
  items[at]=&entry;entry.index=at;
 }
 Label& pop(){
  auto* result=items.front();
  auto* tail=items.back();items.pop_back();
  if(!items.empty()){
   size_t at=0;
   while(4*at+1<items.size()){
    size_t best=4*at+1;
    for(size_t i=best+1;i<std::min(4*at+5,items.size());i++)
     if(before(*items[i],*items[best]))best=i;
    if(!before(*items[best],*tail))break;
    items[at]=items[best];items[at]->index=at;at=best;
   }
   items[at]=tail;tail->index=at;
  }
  result->index=-1;
  return *result;
 }
};

int gridPortalId(int u,int n,int side,int across){
 const int x=u%n,y=u/n;
 const bool onRow=y%side==0||y==n-1;
 if(!onRow&&x%side&&x!=n-1)return -1;
 const int thickRows=(y+side-1)/side;
 const int base=thickRows*n+(y-thickRows)*(across+1);
 return base+(onRow?x:x==n-1?across:x/side);
}

struct Compact {
 static constexpr std::uint64_t archiveMagic=0x33504d4f43524d46ULL;
 static constexpr std::uint64_t mixedMagic=0x34504d4f43524d46ULL;
 const Terrain& t;
 int side,across;
 std::vector<PackedTile> tiles;
 std::vector<int> cellOwner,liveIds,liveNodes;
 int portalCount=0;

 Compact(const Terrain& terrain,int step)
  :t(terrain),side(step),across((t.width-2+step)/step),tiles(across*across){
  portalCount=portalId(int(t.size()-1))+1;
 }
 int portalId(int u)const{
  const int id=gridPortalId(u,t.width,side,across);
  return id<0||liveIds.empty()?id:liveIds[id];
 }
 int fineNode(int v)const{
  const int n=t.width,k=across+1,span=n+(side-1)*k;
  const int group=std::min(v/span,across-1),y0=group*side;
  int offset=v-group*span;
  if(offset<n)return y0*n+offset;
  offset-=n;
  const int endRows=n-2-y0;
  if(group==across-1&&offset>=endRows*k)return (n-1)*n+offset-endRows*k;
  const int y=y0+offset/k+1,col=offset%k;
  return y*n+(col==across?n-1:col*side);
 }
 int portalNode(int v)const{return liveNodes.empty()?fineNode(v):liveNodes[v];}
 Tile geometry(int i) const{
  if(!cellOwner.empty()){
   const auto& g=tiles[i].geometry;
   return rect(g.x0,g.y0,g.x1,g.y1,t.width);
  }
  const int x=i%across*side,y=i/across*side;
  return rect(x,y,std::min(x+side,t.width-1),std::min(y+side,t.width-1),t.width);
 }
 // The archive header identifies the metric, followed by length-prefixed tile records.
 void writeHeader(std::ostream& stream)const{
  const std::uint64_t header[]={archiveMagic,std::uint64_t(t.width),std::uint64_t(side)};
  stream.write(reinterpret_cast<const char*>(header),sizeof(header));
  const auto weights=metricSignature(t.metric);
  stream.write(reinterpret_cast<const char*>(weights.data()),sizeof(weights));
 }
 void writeRecord(std::ostream& stream,const Bytes& packed)const{
  const auto length=std::uint32_t(packed.size());
  stream.write(reinterpret_cast<const char*>(&length),sizeof(length));
  stream.write(reinterpret_cast<const char*>(packed.data()),length);
  if(!stream)throw std::runtime_error("Archive write failed");
 }
 void build(const char* filename){
  #pragma omp parallel for schedule(dynamic,2)
  for(int i=0;i<int(tiles.size());i++){
   auto bounds=geometry(i);
   auto dense=buildTile(t,bounds.x0,bounds.y0,bounds.x1,bounds.y1);
   tiles[i].packed=pack(dense);
  }
  std::ofstream stream(filename,std::ios::binary);
  writeHeader(stream);
  for(const auto& tile:tiles)writeRecord(stream,tile.packed);
  stream.close();
  if(!stream)throw std::runtime_error("Archive close failed");
 }
 void load(const char* filename){
  std::ifstream stream(filename,std::ios::binary);
  std::uint64_t header[3]{};
  stream.read(reinterpret_cast<char*>(header),sizeof(header));
  const bool mixed=header[0]==mixedMagic;
  if((header[0]!=0x31504d4f43524d46ULL&&header[0]!=0x32504d4f43524d46ULL&&header[0]!=archiveMagic&&!mixed)
     ||header[1]!=std::uint64_t(t.width)||header[2]!=std::uint64_t(side))
   throw std::runtime_error("Mismatched shortcut archive");
  const auto headerBytes=checkMetric(stream,header[0]!=0x31504d4f43524d46ULL,t.metric);
  stream.seekg(0,std::ios::end);
  const auto fileSize=std::uint64_t(stream.tellg());
  stream.seekg(headerBytes);
  if(mixed){
   std::uint32_t count=0;
   stream.read(reinterpret_cast<char*>(&count),sizeof(count));
   if(!stream||!count||count>tiles.size())throw std::runtime_error("Invalid mixed tile count");
   tiles.resize(count);
   cellOwner.assign(across*across,-1);
   liveIds.assign(portalCount,-1);
  }
  for(int i=0;i<int(tiles.size());i++){
   auto& tile=tiles[i];
   int x=i%across*side,y=i/across*side,x1=std::min(x+side,t.width-1),y1=std::min(y+side,t.width-1);
   if(mixed){
    std::uint32_t g[4]{};
    stream.read(reinterpret_cast<char*>(g),sizeof(g));
    if(!stream||g[0]>=g[2]||g[1]>=g[3]||g[2]>=std::uint64_t(t.width)||g[3]>=std::uint64_t(t.width)||
       g[0]%side||g[1]%side||(g[2]%side&&g[2]!=std::uint64_t(t.width-1))||
       (g[3]%side&&g[3]!=std::uint64_t(t.width-1)))
     throw std::runtime_error("Invalid mixed tile geometry");
    x=g[0];y=g[1];x1=g[2];y1=g[3];
    for(int yy=y;yy<y1;yy+=side)for(int xx=x;xx<x1;xx+=side){
     auto& owner=cellOwner[(yy/side)*across+xx/side];
     if(owner>=0)throw std::runtime_error("Overlapping mixed tiles");
     owner=i;
    }
    for(int u:rect(x,y,x1,y1,t.width).portals)liveIds[gridPortalId(u,t.width,side,across)]=0;
   }
   stream.read(reinterpret_cast<char*>(&tile.length),sizeof(tile.length));
   tile.offset=std::uint64_t(stream.tellg());
   if(!stream||tile.length>(16U<<20)||tile.offset+tile.length>fileSize)
    throw std::runtime_error("Invalid tile record size");
   stream.seekg(tile.length,std::ios::cur);
   tile.geometry=Tile{x,y,x1,y1,{}, {}, {}};
  }
  if(!stream||std::uint64_t(stream.tellg())!=fileSize)throw std::runtime_error("Invalid archive size");
  if(mixed){
   if(std::find(cellOwner.begin(),cellOwner.end(),-1)!=cellOwner.end())throw std::runtime_error("Incomplete mixed tile coverage");
   for(int v=0;v<int(liveIds.size());v++)if(liveIds[v]>=0){
    liveIds[v]=liveNodes.size();
    liveNodes.push_back(fineNode(v));
   }
   portalCount=liveNodes.size();
  }
 }
 size_t repackRecords(std::istream& input,std::ostream& stream)const{
  writeHeader(stream);
  Bytes packed,plain;
  std::unique_ptr<ZSTD_DCtx,decltype(&ZSTD_freeDCtx)> decoder{ZSTD_createDCtx(),ZSTD_freeDCtx};
  if(!decoder)throw std::runtime_error("Cannot allocate shortcut decoder");
  size_t total=0;
  for(const auto& tile:tiles){
   packed.resize(tile.length);
   input.seekg(tile.offset);
   input.read(reinterpret_cast<char*>(packed.data()),tile.length);
   if(!input)throw std::runtime_error("Cannot read shortcut archive");
   const auto& g=tile.geometry;
   const size_t n=2*(g.x1-g.x0+g.y1-g.y0);
   const auto rows=unpack(packed,n,plain,decoder.get());
   const auto encoded=packRows(rows.forward,rows.targets.data(),[&](size_t e){return bits(rows.costs[e]);});
   const auto check=unpack(encoded,n,plain,decoder.get());
   if(rows.forward!=check.forward||rows.targets!=check.targets||
      (!rows.costs.empty()&&std::memcmp(rows.costs.data(),check.costs.data(),rows.costs.size()*sizeof(double))))
    throw std::runtime_error("Shortcut round-trip verification failed");
   total+=rows.costs.size();
   writeRecord(stream,encoded);
  }
  return total;
 }
 void repack(const char* filename,const char* output)const{
  if(std::filesystem::exists(output)&&std::filesystem::equivalent(filename,output))
   throw std::runtime_error("Choose a different output archive");
  std::ifstream input(filename,std::ios::binary);
  if(!input)throw std::runtime_error("Cannot read shortcut archive");
  std::string temp=std::string(output)+".XXXXXX";
  const int fd=mkstemp(temp.data());
  if(fd<0)throw std::runtime_error("Cannot create a temporary shortcut archive");
  close(fd);
  size_t total;
  try {
   std::ofstream stream(temp,std::ios::binary);
   total=repackRecords(input,stream);
   stream.close();
   if(!stream)throw std::runtime_error("Archive close failed");
   std::filesystem::rename(temp,output);
  }catch(...){
   unlink(temp.c_str());
   throw;
  }
  std::cout<<"verified_shortcuts="<<total<<std::endl;
 }
 std::array<int,4> incident(int x,int y) const{
  const int cx=std::min(x/side,across-1),cy=std::min(y/side,across-1);
  const bool lx=x>0&&x%side==0&&x/side<across,ly=y>0&&y%side==0&&y/side<across;
  std::array<int,4> result={cy*across+cx,lx?cy*across+cx-1:-1,ly?(cy-1)*across+cx:-1,lx&&ly?(cy-1)*across+cx-1:-1};
  if(!cellOwner.empty())for(size_t i=0;i<result.size();i++)if(result[i]>=0){
   result[i]=cellOwner[result[i]];
   if(std::find(result.begin(),result.begin()+i,result[i])!=result.begin()+i)result[i]=-1;
  }
  return result;
 }

 PortalBounds buildLandmarks(Cache& cache,int count=12,const std::vector<int>& selection={})const{
  PortalBounds result;
  if(selection.empty()&&count!=4&&count!=12)throw std::runtime_error("Build four or twelve landmarks");
  if(!cellOwner.empty()&&(count!=4||!selection.empty()))
   throw std::runtime_error("Choose four corner landmarks for a mixed archive");
  std::vector<int> anchors=selection;
  if(anchors.empty()){
   if(count==4)anchors={0,3,8,11};
   else for(int i=0;i<12;i++)anchors.push_back(i);
  }
  if(anchors.size()>12||std::any_of(anchors.begin(),anchors.end(),[](int i){return i<0||i>=12;})||
     std::set<int>(anchors.begin(),anchors.end()).size()!=anchors.size())
   throw std::runtime_error("Choose distinct landmark indices from 0 through 11");
  count=anchors.size();
  result.portals=portalCount;result.count=count;
  result.lo.resize(result.portals*result.count);
  result.delta.resize(result.lo.size());
  result.heights.reserve(result.portals);
  for(int u=0;u<portalCount;u++)result.heights.push_back(t.elevation(portalNode(u)));
  const int xs[]={0,across/3,2*across/3,across};
  const int ys[]={0,across/2,across};
  const int n=t.width;
  int landmark=0;
  for(int anchor:anchors){
   const int y=ys[anchor/4],x=xs[anchor%4];
   const auto began=Clock::now();
   const int start=portalId(std::min(y*side,n-1)*n+std::min(x*side,n-1));
   std::vector<double> lo(portalCount,INF),hi(portalCount,INF);
   Queue q;
   hi[start]=0;q.emplace(lo[start]=0,start);
   while(!q.empty()){
    const auto [d,u]=q.top();q.pop();
    if(d!=lo[u])continue;
    for(int k:incident(portalNode(u)%n,portalNode(u)/n)){
     if(k<0)continue;
     const auto& tile=tiles[k].geometry;
     const int p=tile.perimeterIndex(portalNode(u)%n,portalNode(u)/n);
     const auto& row=cache.get(k);
     row.edges(p,[&](int v,double cost){
      if(d>=lo[v])return;
      const double next=roundedAdd(d,cost,false);
      if(next<lo[v]){
       hi[v]=roundedAdd(hi[u],cost,true);
       q.emplace(lo[v]=next,v);
      }
     });
    }
   }
   for(size_t v=0;v<portalCount;v++){
    const size_t i=v*result.count+landmark;
    result.lo[i]=lo[v];
    result.delta[i]=std::min<std::uint64_t>(65535,bits(hi[v])-bits(lo[v]));
   }
   std::cout<<"portal_landmark="<<landmark++<<" prep_ms="<<milliseconds(began)<<std::endl;
  }
  return result;
 }

 Results query(int sx,int sy,int gx,int gy,Cache& cache,const PortalBounds* bounds=nullptr,
               std::vector<int>* trace=nullptr,const std::vector<double>* intervalBound=nullptr,
               double weight=1,double witnessFactor=1,
               const std::vector<bool>* exactTiles=nullptr,std::vector<int>* refine=nullptr) const{
  const auto began=Clock::now();
  const int n=t.width,start=sy*n+sx,goal=gy*n+gx,terminal=portalCount;
  if(trace)trace->assign(1,start);
  if(start==goal)return {0,0,milliseconds(began)};
  QueryLabels labels;
  struct Finish {double cost=INF;int tile=-1;};
  std::unordered_map<int,Finish> finish;
  PortalHeap q(weight);
  int visits=0;
  if(portalId(goal)>=0)finish[portalId(goal)]={0,-1};
  else for(int i:incident(gx,gy)){
   if(i<0)continue;
   const auto tile=geometry(i);
   const auto local=localSearch(t,tile,goal);
   visits+=local.expanded;
   const int pitch=tile.x1-tile.x0+1;
   for(int u:tile.portals){
    const int v=portalId(u);
    const double cost=local.dist[(u/n-tile.y0)*pitch+u%n-tile.x0];
    if(cost<finish[v].cost)finish[v]={cost,i};
   }
  }
  struct Connector {int node,tile;double cost;};
  std::vector<Connector> beginnings,ends;
  double direct=INF;
  int directTile=-1;
  if(portalId(start)>=0)beginnings.push_back({portalId(start),-1,0});
  else for(int i:incident(sx,sy)){
   if(i<0)continue;
   const auto tile=geometry(i);
   const auto local=localSearch(t,tile,start);
   visits+=local.expanded;
   const int pitch=tile.x1-tile.x0+1;
   for(int u:tile.portals)beginnings.push_back({portalId(u),i,local.dist[(u/n-tile.y0)*pitch+u%n-tile.x0]});
   if(gx>=tile.x0&&gx<=tile.x1&&gy>=tile.y0&&gy<=tile.y1) {
    const double d=local.dist[(gy-tile.y0)*pitch+gx-tile.x0];
    if(d<direct){direct=d;directTile=i;}
   }
  }
  double startBase=direct;
  for(const auto& c:beginnings)startBase=std::min(startBase,c.cost);
  double finishBase=direct-startBase;
  for(const auto& [v,end]:finish){
   finishBase=std::min(finishBase,end.cost);
   ends.push_back({v,end.tile,end.cost});
  }
  std::cerr<<"Endpoint offsets "<<startBase<<" "<<finishBase<<std::endl;
  for(auto& c:ends)finish[c.node].cost=c.cost-=finishBase;
  for(auto& c:beginnings)c.cost-=startBase;

  struct Group{
   double base;
   std::vector<std::pair<double,double>> limits;
  };
  std::vector<Group> groups;
  std::vector<std::pair<double,double>> classic(bounds?bounds->count:0,{INF,INF});
  if(bounds){
   std::sort(ends.begin(),ends.end(),[](const Connector& a,const Connector& b){return a.cost<b.cost;});
   size_t from=0,span=1;
   while(from<ends.size()){
    const auto to=std::min(from+span,ends.size());
    Group group{ends[from].cost,std::vector<std::pair<double,double>>(bounds->count,{INF,0})};
    for(size_t j=from;j<to;j++){
     std::array<std::pair<double,double>,12> intervals;
     bounds->get(ends[j].node,intervals);
     for(int l=0;l<bounds->count;l++){
      const auto [a,b]=intervals[l];
      auto& envelope=group.limits[l];
      envelope.first=std::min(envelope.first,a);
      envelope.second=std::max(envelope.second,b);
      const double attachment=ends[j].cost+finishBase;
      const double gap=attachment*1e-10;
      classic[l].first=std::min(classic[l].first,roundedAdd(a,std::max(0.0,attachment-gap),false));
      classic[l].second=std::min(classic[l].second,roundedAdd(b,attachment+gap,true));
     }
    }
    groups.push_back(std::move(group));from=to;span*=3;
   }
  }
  const double goalHeight=t.elevation(goal);
  // Even when shortcut costs have been rounded down, an open prefix of
  // the true optimal route has g no larger than its true prefix cost.
  // Adding this original-metric h therefore still bounds its true total.
  const auto lower=[&](int v,QueryLabels::Label& label){
   if(label.h>=0)return label.h;
   const int x=portalNode(v)%n,y=portalNode(v)/n;
   const double interval=intervalBound?(*intervalBound)[v]:0;
   if(!bounds)return label.h=std::max(0.0,std::max(t.geometric(x,y,gx,gy),interval)-finishBase);
   const int dx=std::abs(gx-x),dy=std::abs(gy-y),diag=std::min(dx,dy);
   const double geometry=diag*DIAG+(std::max(dx,dy)-diag)*STEP+t.metric.elevation*std::abs(double(bounds->height(v))-goalHeight);
   double regional=INF;
   std::array<std::pair<double,double>,12> distances;
   bounds->get(v,distances);
   double original=geometry;
   for(int l=0;l<bounds->count;l++){
    const auto [lo,hi]=distances[l];
    const auto [a,b]=classic[l];
    original=std::max(original,std::max(lo-b,a-hi));
   }
   for(const auto& group:groups){
    if(group.base>=regional)continue;
    double h=0;
    for(int l=0;l<bounds->count;l++){
     const auto [lo,hi]=distances[l];
     const auto [a,b]=group.limits[l];
     h=std::max(h,std::max(lo-b,a-hi));
    }
    regional=std::min(regional,roundedAdd(group.base,h,false));
   }
   return label.h=std::max({0.0,original-finishBase,interval-finishBase,regional});
  };
  const auto offer=[&](int v,double cost,int prev,int tile){
   auto& label=labels.at(v);
   if(cost>=label.cost)return;
   label.cost=cost;label.previous=prev;label.via=tile;label.id=v;
   label.h=v==terminal?0:lower(v,label);
   q.decrease(label);
  };
  for(const auto& c:beginnings)offer(c.node,c.cost,-1,c.tile);
  if(std::isfinite(direct))offer(terminal,(direct-startBase)-finishBase,-1,directTile);
  while(!q.empty()){
   const auto& label=q.pop();
   const int v=label.id;
   const double cost=label.cost;
   visits++;
   if(v==terminal)break;
   if(const auto end=finish.find(v);end!=finish.end())offer(terminal,cost+end->second.cost,v,end->second.tile);
   const int x=portalNode(v)%n,y=portalNode(v)/n;
   for(int i:incident(x,y)){
    if(i<0)continue;
    const auto& tile=tiles[i].geometry;
    const int p=tile.perimeterIndex(x,y);
    if(p<0)throw std::runtime_error("Invalid portal");
    const auto& row=cache.get(i);
    row.edges(p,[&](int u,double arc){offer(u,cost+arc,v,i);});
   }
  }
  if(!std::isfinite(labels.at(terminal).cost))throw std::runtime_error("Compact overlay found no route");
  const double optimum=(labels.at(terminal).cost+finishBase)+startBase;
  if(exactTiles&&refine){
   refine->clear();
   // Endpoint attachments already used exact terrain. Only a missing
   // shortcut record can make this winning path an optimistic one.
   int hops=0;
   for(int v=labels.read(terminal).previous;v>=0;){
    if(++hops>portalCount)throw std::runtime_error("Overlay witness cycle");
    const auto& label=labels.read(v);
    if(label.previous>=0&&label.via>=0&&!exactTiles->at(label.via))refine->push_back(label.via);
    v=label.previous;
   }
   if(!refine->empty())return {optimum,visits,milliseconds(began)};
  }
  std::cerr<<"Unpacking route after "<<visits<<" search visits, "<<q.peak<<" queued portals"<<std::endl;
  return verify(start,goal,terminal,visits,optimum,labels,began,trace,exactTiles?1:witnessFactor,weight==1);
 }
 Results verify(int start,int goal,int terminal,int visits,double optimum,
  const QueryLabels& labels,Clock::time_point began,std::vector<int>* trace,double witnessFactor=1,
  bool requireEquality=true) const;
};

Results exactLocal(const Terrain& t,const Tile& tile,int start,int goal,double& sum,std::vector<int>* trace){
 t.prepareTerrain(tile.x0,tile.y0,tile.x1,tile.y1);
 const auto begin=Clock::now();
 const int n=t.width,w=tile.x1-tile.x0+1,h=tile.y1-tile.y0+1,gx=goal%n,gy=goal/n;
 const auto ix=[&](int x,int y){return (y-tile.y0)*w+x-tile.x0;};
 std::vector<double> cost(w*h,INF);
 std::vector<int> prev(w*h,-1);
 std::vector<bool> done(w*h);
 using Event=std::tuple<double,double,int>;
 std::priority_queue<Event,std::vector<Event>,std::greater<>> q;
 q.emplace(t.geometric(start%n,start/n,gx,gy),cost[ix(start%n,start/n)]=0,start);
 int visited=0;
 while(!q.empty()){
  const auto [f,g,u]=q.top();q.pop();
  const int x=u%n,y=u/n,index=ix(x,y);
  if(g!=cost[index]||done[index])continue;
  done[index]=true;
  visited++;
  if(u==goal){
   std::vector<double> steps;
   std::vector<int> nodes;
   for(int a=goal;a!=start;){
    if(trace)nodes.push_back(a);
    const int b=prev[ix(a%n,a/n)];
    if(b<0||steps.size()>cost.size())throw std::runtime_error("Invalid local witness");
    steps.push_back(t.cost(a,b,a%n!=b%n&&a/n!=b/n?DIAG:STEP));
    a=b;
   }
   for(auto it=steps.rbegin();it!=steps.rend();++it)sum+=*it;
   if(trace)trace->insert(trace->end(),nodes.rbegin(),nodes.rend());
   return {g,visited,milliseconds(begin)};
  }
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<tile.x0||xx>tile.x1||yy<tile.y0||yy>tile.y1)continue;
   const int i=ix(xx,yy);
   if(g>=cost[i])continue;
   const int v=yy*n+xx;
   const double next=g+t.cost(u,v,k%4<2?STEP:DIAG);
   if(next>=cost[i])continue;
   if(done[i]){
    if(cost[i]-next>1e-12*cost[i])throw std::runtime_error("Significant local settled-label improvement");
    continue;
   }
   cost[i]=next;prev[i]=u;
   q.emplace(next+t.geometric(xx,yy,gx,gy),next,v);
  }
 }
 throw std::runtime_error("Missing local witness");
}

Results Compact::verify(int start,int goal,int terminal,int visits,double optimum,
 const QueryLabels& labels,Clock::time_point began,std::vector<int>* trace,double witnessFactor,bool requireEquality) const{
 std::vector<std::array<int,3>> legs;
 for(int v=terminal;v>=0;v=labels.read(v).previous){
  const auto& label=labels.read(v);
  const int tile=label.via,p=label.previous;
  if(tile>=0)legs.push_back({p<0?start:portalNode(p),v==terminal?goal:portalNode(v),tile});
  if(legs.size()>portalCount)throw std::runtime_error("Overlay witness cycle");
 }
 double sum=0;
 for(auto it=legs.rbegin();it!=legs.rend();){
  const auto [a,firstEnd,i]=*it++;
  int b=firstEnd;
  while(it!=legs.rend()&&(*it)[2]==i&&(*it)[0]==b)b=(*it++)[1];
  visits+=exactLocal(t,tiles[i].geometry,a,b,sum,trace).expanded;
 }
 if(witnessFactor>1||!requireEquality){
  if(sum>roundedAdd(optimum*witnessFactor,1e-10*optimum,true))
   throw std::runtime_error("Unpacked shortcut exceeded its quantization bound");
  return {sum,visits,milliseconds(began)};
 }
 if(std::abs(sum-optimum)>1e-10*optimum)throw std::runtime_error("Unpacked compact cost disagrees");
 return {optimum,visits,milliseconds(began)};
}

struct Coordinates{
 static constexpr double radius=6378137.0,rad=3.14159265358979323846/180.0;
 double x,y,step;
 int width;
 Coordinates(const char* raster,int size):width(size){
  std::ifstream file(std::string(raster)+".json");
  const std::string meta{std::istreambuf_iterator<char>(file),{}};
  const auto number=[&](const std::string& key){
   const size_t at=meta.find("\""+key+"\"");
   if(at==std::string::npos)throw std::runtime_error("Missing raster metadata field: "+key);
   return std::stod(meta.substr(meta.find(':',at)+1));
  };
  x=radius*number("center_lon")*rad;
  y=radius*std::asinh(std::tan(number("center_lat")*rad));
  step=number("mercator_spacing_m");
  if(!std::isfinite(step)||step<=0)throw std::runtime_error("Invalid raster spacing");
 }
 std::pair<int,int> snap(double lon,double lat)const{
  if(!std::isfinite(lon)||!std::isfinite(lat)||std::abs(lat)>=85)
   throw std::runtime_error("Invalid waypoint coordinates");
  const double px=(radius*lon*rad-x)/step+(width-1)*.5;
  const double py=(y-radius*std::asinh(std::tan(lat*rad)))/step+(width-1)*.5;
  if(px<=-.5||py<=-.5||px>=width-.5||py>=width-.5)
   throw std::runtime_error("Waypoint outside the routing extent");
  return {std::lround(px),std::lround(py)};
 }
 void write(const char* pathname,const Terrain& t,const std::vector<int>& trace)const{
  std::ofstream gpx(pathname);
  gpx<<"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
     <<"<gpx version=\"1.1\" creator=\"Frostmapper routing prototype\" xmlns=\"http://www.topografix.com/GPX/1/1\"><trk><trkseg>\n";
  gpx<<std::fixed<<std::setprecision(8);
  for(int u:trace){
   const int row=u/width,col=u%width;
   const double lon=(x+(col-(width-1)*.5)*step)/(radius*rad);
   const double lat=std::atan(std::sinh((y-(row-(width-1)*.5)*step)/radius))/rad;
   gpx<<"<trkpt lat=\""<<lat<<"\" lon=\""<<lon<<"\"><ele>"<<t.elevation(u)<<"</ele></trkpt>\n";
  }
  gpx<<"</trkseg></trk></gpx>\n";
  if(!gpx)throw std::runtime_error("Cannot write GPX output");
 }
};

#ifndef FROSTMAPPER_COMPACT_NO_MAIN
int run(int argc,char** argv){
 if(argc<6){std::cerr<<"usage: routing-compact raster.npy width side archive build|landmarks|query [count [start]]\n"
                            "       routing-compact raster.npy width side archive route startLon startLat endLon endLat output.gpx\n"
                            "       routing-compact raster.npy width side archive repack output.fmrc\n";return 2;}
 const std::string mode=argv[5];
 if((mode=="route"&&argc!=11)||(mode=="repack"&&argc!=7)||(mode!="route"&&argc>8))return 2;
 const int n=std::stoi(argv[2]),side=std::stoi(argv[3]),count=mode=="query"&&argc>=7?std::stoi(argv[6]):12,start=mode=="query"&&argc==8?std::stoi(argv[7]):0;
 if(n<2||side<2||side>512||count<1||count>12||start<0||start>=count)return 2;
 Terrain t(argv[1],n,mode!="build");
 Compact index(t,side);
 const auto began=Clock::now();
 if(std::string(argv[5])=="build"){
  index.build(argv[4]);
  std::cout<<"build_ms="<<milliseconds(began)<<std::endl;
  return 0;
 }
 index.load(argv[4]);
 std::cout<<"load_ms="<<milliseconds(began)<<" portals="<<index.portalCount<<std::endl;
 if(mode=="repack"){
  if(!index.cellOwner.empty())throw std::runtime_error("Repack expects a regular archive");
  index.repack(argv[4],argv[6]);
  return 0;
 }
 const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},
  {83,15,15,80},{12,12,84,85},{17,81,89,32},{31,42,49,54},{73,27,61,41},
  {18,75,39,64},{56,76,79,85},{27,15,65,34},{78,49,46,74}};
 Cache cache(index.tiles,argv[4],n,side,index.across);
 if(!index.liveIds.empty())cache.liveIds=&index.liveIds;
 const char* landmarkFile=std::getenv("FROSTMAPPER_PORTAL_BOUNDS");
 PortalBounds bounds;
 if(mode=="landmarks"){
  if(!landmarkFile)throw std::runtime_error("Set FROSTMAPPER_PORTAL_BOUNDS to the output filename");
  const char* countSetting=std::getenv("FROSTMAPPER_LANDMARKS");
  const char* requested=std::getenv("FROSTMAPPER_LANDMARK_INDICES");
  std::vector<int> selection;
  if(requested){
   const std::string list=requested;
   if(list.empty()||list.back()==',')throw std::runtime_error("Expected comma-separated landmark indices");
   for(size_t from=0;from<list.size();){
    const size_t to=list.find(',',from);
    const auto field=list.substr(from,to-from);
    size_t used=0;
    const int value=std::stoi(field,&used);
    if(used!=field.size())throw std::runtime_error("Invalid landmark index");
    selection.push_back(value);
    if(to==std::string::npos)break;
    from=to+1;
   }
  }
  bounds=index.buildLandmarks(cache,countSetting?std::stoi(countSetting):index.cellOwner.empty()?12:4,selection);
  bounds.save(landmarkFile,t.metric);
  return 0;
 }
 if(landmarkFile)bounds.load(landmarkFile,index.portalCount,t.metric);
 if(mode=="route"){
  Coordinates coordinates(argv[1],n);
  const auto [sx,sy]=coordinates.snap(std::stod(argv[6]),std::stod(argv[7]));
  const auto [gx,gy]=coordinates.snap(std::stod(argv[8]),std::stod(argv[9]));
  std::vector<int> trace;
  const auto result=index.query(sx,sy,gx,gy,cache,landmarkFile?&bounds:nullptr,&trace);
  coordinates.write(argv[10],t,trace);
  struct rusage stats{};getrusage(RUSAGE_SELF,&stats);
  std::cout<<std::setprecision(12)<<"cost="<<result.cost<<" points="<<trace.size()<<" nodes="<<result.expanded
   <<" query_ms="<<result.ms<<" process_peak_kib="<<stats.ru_maxrss<<" gpx="<<argv[10]<<std::endl;
  return 0;
 }
 if(mode!="query")return 2;
 for(int i=start;i<count;i++){
  const auto& e=pairs[i];
  const int sx=e[0]*(n-1)/100,sy=e[1]*(n-1)/100,gx=e[2]*(n-1)/100,gy=e[3]*(n-1)/100;
  std::cerr<<"Pair "<<i<<": indexed search"<<std::endl;
  const auto loaded=cache.loads;
  const auto result=index.query(sx,sy,gx,gy,cache,landmarkFile?&bounds:nullptr);
   std::cout<<std::setprecision(12)<<"pair="<<i<<" start="<<sx<<","<<sy<<" goal="<<gx<<","<<gy
   <<" index_nodes="<<result.expanded<<" index_ms="<<result.ms
   <<" cost="<<result.cost<<" decoded_tiles="<<cache.loads-loaded<<std::endl;
 }
 struct rusage usage{};
 getrusage(RUSAGE_SELF,&usage);
 std::cout<<"cache_peak_bytes="<<cache.peak<<" portal_page_loads="<<bounds.pageLoads<<" process_peak_kib="<<usage.ru_maxrss<<std::endl;
 return 0;
}

int main(int argc,char** argv){
 try {
  return run(argc,argv);
 }catch(const std::exception& error){
  std::cerr<<error.what()<<std::endl;
  return 2;
 }
}

#endif
