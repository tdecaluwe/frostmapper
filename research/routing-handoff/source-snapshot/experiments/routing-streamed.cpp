// Exact portal search over addressable shortcut, landmark and elevation records.
#define FROSTMAPPER_COMPACT_NO_MAIN
#include "routing-compact-index.cpp"
#include <sstream>
#include <thread>

namespace {
constexpr std::uint64_t Magic=0x314d5254534d46ULL;
struct Header {
 std::uint64_t magic=Magic,width=0,side=0,tiles=0,portals=0,landmarks=0,stride=0,quantBytes=0;
 std::array<std::uint64_t,3> metric{};
 int landmarkBytes()const{return quantBytes&255;}
 int shortcutBits()const{return (quantBytes>>8)&255;}
 std::uint64_t mapIdentity()const{return quantBytes>>16;}
};
enum Layer {Shortcut,Landmark,Elevation};
struct Range {
 std::uint64_t offset;
 std::uint32_t len;
};
std::array<int,3> rangeSpans(){
 std::array<int,3> spans{1,1,1};
 const char* setting=std::getenv("FROSTMAPPER_RANGE_SPANS");
 if(!setting)return spans;
 std::istringstream input(setting);
 char comma1=0,comma2=0;
 if(!(input>>spans[0]>>comma1>>spans[1]>>comma2>>spans[2])||comma1!=','||comma2!=','||
    std::any_of(spans.begin(),spans.end(),[](int span){return span<1||span>65536;}))
  throw std::runtime_error("Expected three positive range spans");
 return spans;
}
double linkSetting(const char* name){
 const char* value=std::getenv(name);
 if(!value)return 0;
 const auto result=std::stod(value);
 if(result<0||!std::isfinite(result))throw std::runtime_error("Invalid simulated link setting");
 return result;
}
void writeCode(Bytes& out,std::uint32_t code,int width){
 for(int k=0;k<width;k++)out.push_back(std::uint8_t(code>>(k*8)));
}
std::uint32_t readCode(const Bytes& data,size_t& at,int width){
 if(at+width>data.size())throw std::runtime_error("Truncated landmark code");
 std::uint32_t code=0;
 for(int k=0;k<width;k++)code|=std::uint32_t(data[at++])<<(k*8);
 return code;
}
Bytes packPayload(const Bytes& in,int level){
 Bytes out(ZSTD_compressBound(in.size()));
 const auto count=ZSTD_compress(out.data(),out.size(),in.data(),in.size(),level);
 if(ZSTD_isError(count))throw std::runtime_error(ZSTD_getErrorName(count));
 out.resize(count);
 return out;
}
Bytes unpackPayload(const Bytes& in){
 const auto size=ZSTD_getFrameContentSize(in.data(),in.size());
 if(size==ZSTD_CONTENTSIZE_UNKNOWN||size==ZSTD_CONTENTSIZE_ERROR||size>(32ULL<<20))
  throw std::runtime_error("Bad compressed range");
 Bytes out(size);
 const auto got=ZSTD_decompress(out.data(),out.size(),in.data(),in.size());
 if(ZSTD_isError(got)||got!=out.size())throw std::runtime_error("Cannot decompress range");
 return out;
}
std::uint64_t sourceIdentity(const char* raster,const char* shortcuts){
 std::uint64_t value=14695981039346656037ULL;
 Bytes block(256*1024);
 for(const char* path:{raster,shortcuts}){
  std::ifstream in(path,std::ios::binary);
  if(!in)throw std::runtime_error("Could not open pack source");
  for(;;){
   in.read(reinterpret_cast<char*>(block.data()),block.size());
   for(std::streamsize i=0;i<in.gcount();i++)value=(value^block[i])*1099511628211ULL;
   if(in.eof())break;
   if(!in)throw std::runtime_error("Pack source read failed");
  }
 }
 const auto result=value&((1ULL<<48)-1);
 return result?result:1;
}
struct Pack {
 Header h;
 std::ifstream file;
 std::vector<Range> records;
 std::unordered_map<int,Bytes> downloaded;
 std::array<size_t,3> bytes{},requests{};
 const std::array<int,3> spans=rangeSpans();
 const double rateMiB=linkSetting("FROSTMAPPER_RANGE_RATE_MIB"),rttMs=linkSetting("FROSTMAPPER_RANGE_RTT_MS");
 std::vector<int> accessOrder;
 size_t indexBytes=0;
 size_t landPages()const{return (h.portals+h.stride-1)/h.stride;}
 int first(Layer layer)const{return layer==Shortcut?0:layer==Landmark?h.tiles:h.tiles+landPages();}
 int last(Layer layer)const{return layer==Elevation?records.size():first(Layer(layer+1));}
 int layerOf(int id)const{return id<first(Landmark)?Shortcut:id<first(Elevation)?Landmark:Elevation;}
 explicit Pack(const char* path):file(path,std::ios::binary){
  file.read(reinterpret_cast<char*>(&h),sizeof(h));
  if(!file||h.magic!=Magic||h.width<2||h.width>40000||h.side<2||h.side>512||!h.stride||
     h.stride>16384||h.landmarks<1||h.landmarks>12||!((h.landmarkBytes()>=2&&h.landmarkBytes()<=4)||h.landmarkBytes()==8)||
     (h.shortcutBits()!=0&&(h.shortcutBits()<16||h.shortcutBits()>24))||
     h.metric!=metricSignature(Metric::fromEnvironment()))
   throw std::runtime_error("Invalid routing pack header");
  const auto across=(h.width-2+h.side)/h.side;
  if(h.tiles!=across*across||h.portals!=h.width*h.width-(h.width-across-1)*(h.width-across-1))
   throw std::runtime_error("Routing pack geometry mismatch");
  records.resize(h.tiles*2+landPages());
  indexBytes=sizeof(h)+records.size()*sizeof(std::uint32_t);
  size_t offset=indexBytes;
  for(auto& r:records){
   file.read(reinterpret_cast<char*>(&r.len),sizeof(r.len));
   if(!file||!r.len||r.len>(32U<<20))throw std::runtime_error("Bad range length");
   r.offset=offset;
   offset+=r.len;
  }
  file.seekg(0,std::ios::end);
  if(!file||std::uint64_t(file.tellg())!=offset)throw std::runtime_error("Incomplete routing pack");
  pace(indexBytes);
 }
 void pace(size_t transferred)const{
  const double seconds=rttMs/1000+(rateMiB?transferred/(rateMiB*(1<<20)):0);
  if(seconds>0)std::this_thread::sleep_for(std::chrono::duration<double>(seconds));
 }
 const Bytes& get(Layer layer,int local){
  const int id=first(layer)+local;
  if(local<0||size_t(id)>=records.size()||layerOf(id)!=layer)throw std::runtime_error("Range index out of bounds");
  if(auto found=downloaded.find(id);found!=downloaded.end())return found->second;
  const int start=first(layer)+(local/spans[layer])*spans[layer];
  const int end=std::min(last(layer),start+spans[layer]);
  const auto from=records[start].offset,to=records[end-1].offset+records[end-1].len;
  Bytes data(to-from);
  file.seekg(from);
  file.read(reinterpret_cast<char*>(data.data()),data.size());
  if(!file)throw std::runtime_error("Could not read requested range");
  pace(data.size());
  bytes[layer]+=data.size();requests[layer]++;
  accessOrder.push_back(id);
  if(end-start==1)return downloaded.emplace(id,std::move(data)).first->second;
  for(int i=start;i<end;i++){
   const auto& r=records[i];
   downloaded.emplace(i,Bytes(data.begin()+(r.offset-from),data.begin()+(r.offset-from+r.len)));
  }
  return downloaded.at(id);
 }
};

Bytes encodeLandmarks(const PortalBounds& bounds,int first,int length,int count,int usedBytes){
 Bytes raw;
 std::uint32_t priorHeight=0;
 std::array<std::pair<double,double>,12> range;
 const int shift=64-8*usedBytes;
 std::vector<std::array<std::uint64_t,12>> lowers(length),uppers(length);
 for(int j=0;j<length;j++){
  const auto h=bounds.height(first+j);
  std::uint32_t height;
  std::memcpy(&height,&h,sizeof(height));
  append(raw,height-priorHeight); priorHeight=height;
  bounds.get(first+j,range);
  for(int l=0;l<count;l++){
   const int anchor=count>1?l*(bounds.count-1)/(count-1):0;
   const auto lo=bits(range[anchor].first),hi=bits(range[anchor].second);
   lowers[j][l]=lo>>shift;
   uppers[j][l]=(hi>>shift)+bool(hi&((1ULL<<shift)-1));
  }
 }
 for(int l=0;l<count;l++){
  std::uint64_t prior=0;
  for(int j=0;j<length;j++){
   const auto lo=lowers[j][l],hi=uppers[j][l],delta=hi-lo;
   if(usedBytes==8){
    const auto difference=lo-prior;
    append(raw,(difference<<1)^(0-(difference>>63)));
    append(raw,std::uint16_t(std::min<std::uint64_t>(delta,65535)));
    if(delta>=65535)append(raw,hi);
   }else{
    writeCode(raw,lo-prior,usedBytes);
    raw.push_back(std::min<std::uint64_t>(delta,255));
    if(delta>=255)writeCode(raw,hi,usedBytes);
   }
   prior=lo;
  }
 }
 return packPayload(raw,7);
}
void decodeLandmarks(Pack& pack,size_t index,PortalBounds::Page& page){
 const auto n=std::min(pack.h.stride,pack.h.portals-index*pack.h.stride);
 const int count=pack.h.landmarks, usedBytes=pack.h.landmarkBytes(),shift=64-8*usedBytes;
 const auto raw=unpackPayload(pack.get(Landmark,index));
 page.height.resize(n);
 page.lo.resize(n*count);page.hi.resize(n*count);
 size_t at=0;
 std::uint32_t height=0;
 for(auto& h:page.height){
  height+=read<std::uint32_t>(raw,at);at+=sizeof(height);
  std::memcpy(&h,&height,sizeof(h));
 }
 const auto mask=usedBytes==8?UINT64_MAX:(1ULL<<(8*usedBytes))-1ULL;
 for(int l=0;l<count;l++){
  std::uint64_t prior=0;
  for(size_t j=0;j<n;j++){
   std::uint64_t lo,hi;
   if(usedBytes==8){
    const auto encoded=read<std::uint64_t>(raw,at);at+=8;
    lo=prior+((encoded>>1)^(0-(encoded&1)));
    const auto delta=read<std::uint16_t>(raw,at);at+=2;
    if(delta==65535){hi=read<std::uint64_t>(raw,at);at+=8;}
    else hi=lo+delta;
   }else{
    lo=(prior+readCode(raw,at,usedBytes))&mask;
    if(at>=raw.size())throw std::runtime_error("Truncated landmark interval");
    const auto delta=raw[at++];
    hi=delta==255?readCode(raw,at,usedBytes):lo+delta;
   }
   prior=lo;
   if(hi<lo)throw std::runtime_error("Invalid landmark interval");
   page.lo[j*count+l]=asDouble(std::uint64_t(lo)<<shift);
   page.hi[j*count+l]=asDouble(std::uint64_t(hi)<<shift);
  }
 }
 if(at!=raw.size())throw std::runtime_error("Trailing landmark data");
}
std::array<int,4> tileWindow(int id,int n,int side,int across){
 const int x=id%across*side,y=id/across*side;
 return {std::max(0,x-1),std::max(0,y-1),std::min(n-1,x+side+1),std::min(n-1,y+side+1)};
}
Bytes encodeFine(const Terrain& terrain,int id,int side,int across){
 const auto [x,y,x1,y1]=tileWindow(id,terrain.width,side,across);
 const size_t width=x1-x+1,count=width*(y1-y+1);
 Bytes raw(count*sizeof(float)),spatial(1+count*sizeof(float));
 spatial[0]=1;
 std::vector<float> row(width);
 std::vector<std::uint32_t> above(width);
 for(int yy=y;yy<=y1;yy++){
  terrain.readTerrain(yy*terrain.width+x,row.data(),width);
  std::uint32_t prev=0,abovePrev=0;
  for(size_t j=0;j<width;j++){
   std::uint32_t v;
   std::memcpy(&v,&row[j],sizeof(v));
   const auto delta=v-prev;
   const auto difference=delta+abovePrev-above[j];
   const auto folded=(difference<<1)^(0-(difference>>31));
   prev=v;
   abovePrev=above[j];above[j]=v;
   const size_t at=(yy-y)*width+j;
   for(int b=0;b<4;b++){
    raw[b*count+at]=delta>>(8*b);
    spatial[1+b*count+at]=folded>>(8*b);
   }
  }
 }
 auto simple=packPayload(raw,7);
 auto predicted=packPayload(spatial,7);
 return predicted.size()<simple.size()?std::move(predicted):std::move(simple);
}
struct FineSource {
 Pack& pack;
 int n,side,across,loaded=-1;
 std::array<int,4> window{};
 std::vector<float> heights;
 explicit FineSource(Pack& source):pack(source),n(pack.h.width),side(pack.h.side),across((n-2+side)/side){}
 void load(int id){
  if(id==loaded)return;
  window=tileWindow(id,n,side,across);
  const auto raw=unpackPayload(pack.get(Elevation,id));
  const auto [x,y,x1,y1]=window;
  const int width=x1-x+1,count=width*(y1-y+1);
  const bool spatial=raw.size()==1+size_t(count)*4&&raw[0]==1;
  if(!spatial&&raw.size()!=size_t(count)*4)throw std::runtime_error("Elevation range size mismatch");
  heights.resize(count);
  std::vector<std::uint32_t> above(spatial?width:0);
  for(int i=0;i<count;){
   std::uint32_t previous=0,abovePrev=0;
   for(int j=0;j<width;j++,i++){
    std::uint32_t delta=0;
    for(int b=0;b<4;b++)delta|=std::uint32_t(raw[spatial+b*count+i])<<(8*b);
    if(spatial)delta=(delta>>1)^(0-(delta&1));
    previous+=delta;
    if(spatial){
     previous+=above[j]-abovePrev;
     abovePrev=above[j];above[j]=previous;
    }
    std::memcpy(&heights[i],&previous,4);
   }
  }
  loaded=id;
 }
 void fill(Terrain::Window& target){
  const int id=(target.top/side)*across+target.left/side;
  load(id);
  if(window!=std::array<int,4>{target.x0,target.y0,target.x1,target.y1})
   throw std::runtime_error("Unexpected elevation window geometry");
  std::copy(heights.begin(),heights.end(),target.heights.begin());
 }
 float sample(int node){
  const int x=node%n,y=node/n;
  if(loaded<0||x<window[0]||y<window[1]||x>window[2]||y>window[3]){
   const int id=std::min(y/side,across-1)*across+std::min(x/side,across-1);
   load(id);
  }
  return heights[(y-window[1])*(window[2]-window[0]+1)+x-window[0]];
 }
};
void build(const char* raster,int n,int side,const char* shortcut,const char* landmark,const char* path,
           int stride,int precision,int count,int shortcutBits){
 Terrain t(raster,n,true);
 Compact index(t,side);
 index.load(shortcut);
 if(!index.cellOwner.empty())throw std::runtime_error("Stream pack requires a regular tiled shortcut archive");
 PortalBounds landmarks;
 landmarks.load(landmark,index.portalCount,t.metric);
 if(stride<16||stride>16384||!((precision>=2&&precision<=4)||precision==8)||count<1||count>landmarks.count||
    (shortcutBits!=0&&(shortcutBits<16||shortcutBits>24)))
  throw std::runtime_error("Invalid landmark precision, count or stride");
 const size_t total=index.tiles.size();
 const size_t landmarkPages=(index.portalCount+stride-1)/stride;
 const auto identity=sourceIdentity(raster,shortcut);
 Header header{Magic,std::uint64_t(n),std::uint64_t(side),total,std::uint64_t(index.portalCount),
  std::uint64_t(count),std::uint64_t(stride),(identity<<16)|std::uint64_t(precision|(shortcutBits<<8)),
  metricSignature(t.metric)};
 std::vector<std::uint32_t> lengths(total*2+landmarkPages);
 std::ofstream out(path,std::ios::binary);
 out.write(reinterpret_cast<const char*>(&header),sizeof(header));
 out.write(reinterpret_cast<const char*>(lengths.data()),lengths.size()*sizeof(lengths[0]));
 std::array<size_t,3> bytes{};
 size_t id=0;
 const auto add=[&](const Bytes& data,Layer layer){
  bytes[layer]+=data.size();lengths[id++]=data.size();
  out.write(reinterpret_cast<const char*>(data.data()),data.size());
  if(!out)throw std::runtime_error("Routing pack write failed");
 };
 std::ifstream source(shortcut,std::ios::binary);
 Bytes data;
 std::vector<Bytes> quantized(shortcutBits?index.tiles.size():0);
 if(shortcutBits){
  #pragma omp parallel for schedule(dynamic)
  for(size_t i=0;i<index.tiles.size();i++){
   const auto& tile=index.tiles[i];
   std::ifstream input(shortcut,std::ios::binary);
   Bytes compressed(tile.length),plain;
   input.seekg(tile.offset);
   input.read(reinterpret_cast<char*>(compressed.data()),compressed.size());
   if(!input)std::terminate();
   std::unique_ptr<ZSTD_DCtx,decltype(&ZSTD_freeDCtx)> decoder{ZSTD_createDCtx(),ZSTD_freeDCtx};
   const auto& t=tile.geometry;
   const auto row=unpack(compressed,2*(t.x1-t.x0+t.y1-t.y0),plain,decoder.get());
   const Cuts forward(row.forward.begin(),row.forward.end());
   const auto mask=UINT64_MAX<<(64-shortcutBits);
   quantized[i]=packRows(forward,row.targets.data(),[&](size_t j){return bits(row.costs[j])&mask;});
  }
 }
 for(size_t i=0;i<index.tiles.size();i++){
  if(shortcutBits){add(quantized[i],Shortcut);continue;}
  const auto& tile=index.tiles[i];
  data.resize(tile.length);
  source.seekg(tile.offset);
  source.read(reinterpret_cast<char*>(data.data()),data.size());
  if(!source)throw std::runtime_error("Exact shortcut read failed");
  add(data,Shortcut);
 }
 for(size_t p=0;p<landmarkPages;p++){
  const int first=p*stride,length=std::min(stride,index.portalCount-first);
  add(encodeLandmarks(landmarks,first,length,count,precision),Landmark);
 }
 for(size_t i=0;i<total;i++)add(encodeFine(t,i,side,index.across),Elevation);
 out.seekp(sizeof(header));
 out.write(reinterpret_cast<const char*>(lengths.data()),lengths.size()*sizeof(lengths[0]));
 out.close();
 if(!out)throw std::runtime_error("Routing pack directory write failed");
 std::cout<<"shortcut_bytes="<<bytes[Shortcut]<<" landmark_bytes="<<bytes[Landmark]
          <<" elevation_bytes="<<bytes[Elevation]<<" directory_bytes="<<sizeof(header)+lengths.size()*4<<std::endl;
}
const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},{83,15,15,80},
 {12,12,84,85},{17,81,89,32},{31,42,49,54},{73,27,61,41},{18,75,39,64},
 {56,76,79,85},{27,15,65,34},{78,49,46,74}};

void query(const char* path,int pair,double weight,const char* tracePath,const std::array<int,4>* coordinates=nullptr,
           bool acceptQuantized=false,const char* exactPath=nullptr,int maxRefinements=0){
 const auto began=Clock::now();
 Pack pack(path);
 std::unique_ptr<Pack> precise;
 if(exactPath){
  precise=std::make_unique<Pack>(exactPath);
  if(!pack.h.shortcutBits()||precise->h.shortcutBits()||pack.h.width!=precise->h.width||
     pack.h.side!=precise->h.side||pack.h.metric!=precise->h.metric||!pack.h.mapIdentity()||
     pack.h.mapIdentity()!=precise->h.mapIdentity())
   throw std::runtime_error("Lazy certification requires matching lower and exact packs");
 }
 if(pack.h.shortcutBits()&&!acceptQuantized&&!precise)
  throw std::runtime_error("Quantized shortcut packs require an explicit bounded query");
 const double witnessFactor=pack.h.shortcutBits()?1+std::ldexp(1.0,12-pack.h.shortcutBits()):1;
 FineSource fine(pack);
 Terrain terrain(pack.h.width,
  [&](Terrain::Window& w){fine.fill(w);},[&](int node){return fine.sample(node);});
 const int n=pack.h.width,side=pack.h.side;
 Compact index(terrain,side);
 for(size_t i=0;i<index.tiles.size();i++){
  auto& record=index.tiles[i];
  record.geometry=index.geometry(i);
  record.length=pack.records[i].len;
 }
 Cache cache(index.tiles,nullptr,n,side,index.across);
 std::vector<bool> resolved(pack.h.tiles);
 bool forceExact=false;
 cache.recordSource=[&](int i,Bytes& out){
  out=(precise&&(forceExact||resolved[i])?*precise:pack).get(Shortcut,i);
 };
 PortalBounds bounds;
 bounds.portals=index.portalCount;bounds.count=pack.h.landmarks;bounds.stride=pack.h.stride;
 bounds.cachedPages=std::max<size_t>(PortalBounds::pageLimit,PortalBounds::pageLimit*PortalBounds::pageSize/bounds.stride);
 bounds.pageSource=[&](size_t i,PortalBounds::Page& page){decodeLandmarks(pack,i,page);};
 const auto asSamples=[&]{
  const auto& p=pairs[pair];
  return std::array<int,4>{p[0]*(n-1)/100,p[1]*(n-1)/100,p[2]*(n-1)/100,p[3]*(n-1)/100};
 };
 const auto points=coordinates?*coordinates:asSamples();
 if(std::any_of(points.begin(),points.end(),[&](int v){return v<0||v>=n;}))
  throw std::runtime_error("Waypoint outside the raster");
 const auto [sx,sy,gx,gy]=points;
 std::vector<int> route;
 int rounds=0,totalVisits=0;
 std::vector<int> refine;
 Results result;
 for(;;){
  result=index.query(sx,sy,gx,gy,cache,&bounds,&route,nullptr,weight,forceExact?1:witnessFactor,
    precise&&!forceExact?&resolved:nullptr,&refine);
  totalVisits+=result.expanded;
  rounds++;
  if(!precise||forceExact||refine.empty())break;
  if(rounds>maxRefinements){
   forceExact=true;
   for(const auto& [id,entry]:cache.rows){
    if(!resolved[id])refine.push_back(id);
   }
   for(int id:refine)if(!resolved[id])cache.forget(id);
  }else{
   for(int id:refine){resolved[id]=true;cache.forget(id);}
  }
 }
 double distance=0;
 for(size_t i=1;i<route.size();i++){
  const int a=route[i-1],b=route[i];
  distance+=a%n!=b%n&&a/n!=b/n?DIAG:STEP;
 }
 struct rusage use{};getrusage(RUSAGE_SELF,&use);
 const auto preciseBytes=precise?precise->bytes[Shortcut]:0;
 const auto preciseRequests=precise?precise->requests[Shortcut]:0;
 std::cout<<std::setprecision(16)<<"pair="<<pair<<" weight="<<weight<<" bound="<<(precise?1:weight*witnessFactor)<<" cost="<<result.cost
  <<" wall_ms="<<milliseconds(began)<<" cpu_ms="<<(use.ru_utime.tv_sec+use.ru_stime.tv_sec)*1000
  +(use.ru_utime.tv_usec+use.ru_stime.tv_usec)*0.001
  <<" visits="<<totalVisits<<" track_km="<<distance/1000<<" peak_kib="<<use.ru_maxrss
  <<" directory_bytes="<<pack.indexBytes+(precise?precise->indexBytes:0)
  <<" shortcut_bytes="<<pack.bytes[Shortcut]+preciseBytes
  <<" landmark_bytes="<<pack.bytes[Landmark]<<" fine_bytes="<<pack.bytes[Elevation]
  <<" shortcut_ranges="<<pack.requests[Shortcut]+preciseRequests<<" landmark_ranges="<<pack.requests[Landmark]
          <<" fine_ranges="<<pack.requests[Elevation]<<" decoded_tiles="<<cache.loads
          <<" spans="<<pack.spans[0]<<","<<pack.spans[1]<<","<<pack.spans[2]
  <<" rtt_ms="<<pack.rttMs<<" rate_mib="<<pack.rateMiB<<" rounds="<<rounds
  <<" precise_bytes="<<preciseBytes<<" precise_ranges="<<preciseRequests<<" fallback="<<forceExact<<std::endl;
 if(tracePath){
  std::ofstream trace(tracePath);
  trace<<"layer,record,offset,length\n";
  for(int i:pack.accessOrder){
   const auto range=pack.records[i];
   const auto layer=Layer(pack.layerOf(i));
   trace<<layer<<','<<i-pack.first(layer)<<','<<range.offset<<','<<range.len<<'\n';
  }
 }
}
}
int main(int argc,char** argv){
 try{
  if((argc==11||argc==12)&&std::string(argv[1])=="build"){
   build(argv[2],std::stoi(argv[3]),std::stoi(argv[4]),argv[5],argv[6],argv[7],
         std::stoi(argv[8]),std::stoi(argv[9]),std::stoi(argv[10]),argc==12?std::stoi(argv[11]):0);
  }else if((argc==5||argc==6)&&(std::string(argv[1])=="query"||std::string(argv[1])=="bounded-query")){
   const int pair=std::stoi(argv[3]);const double weight=std::stod(argv[4]);
   if(pair<0||pair>=12||!std::isfinite(weight)||weight<1||weight>2)
    throw std::runtime_error("Invalid waypoint pair or heuristic weight");
   query(argv[2],pair,weight,argc==6?argv[5]:nullptr,nullptr,std::string(argv[1])=="bounded-query");
  }else if(argc==6&&std::string(argv[1])=="lazy"){
   const int pair=std::stoi(argv[4]),rounds=std::stoi(argv[5]);
   if(pair<0||pair>=12||rounds<1||rounds>16)throw std::runtime_error("Invalid lazy query settings");
   query(argv[2],pair,1,nullptr,nullptr,false,argv[3],rounds);
  }else if((argc==8||argc==9)&&std::string(argv[1])=="route"){
   const std::array<int,4> coordinates{std::stoi(argv[3]),std::stoi(argv[4]),std::stoi(argv[5]),std::stoi(argv[6])};
   const double weight=std::stod(argv[7]);
   if(!std::isfinite(weight)||weight<1||weight>2)throw std::runtime_error("Invalid heuristic weight");
   query(argv[2],-1,weight,argc==9?argv[8]:nullptr,&coordinates);
 }else throw std::runtime_error("usage: streamed build raster.npy n side shortcuts landmarks out stride precisionBytes landmarkCount [shortcutBits] | query pack pair weight [ranges.csv] | bounded-query pack pair weight [ranges.csv] | lazy lowerPack exactPack pair maxRefinements | route pack sx sy gx gy weight [ranges.csv]");
 }catch(const std::exception& error){std::cerr<<error.what()<<std::endl;return 2;}
}
