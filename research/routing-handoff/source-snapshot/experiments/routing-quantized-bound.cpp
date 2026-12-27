// C++17. Reads the float32 NumPy raster produced by prepare-routing-terrain.py.
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <functional>
#include <iomanip>
#include <iostream>
#include <limits>
#include <map>
#include <memory>
#include <queue>
#include <stdexcept>
#include <string>
#include <tuple>
#include <utility>
#include <vector>
#include <fcntl.h>
#include <unistd.h>

using Clock = std::chrono::steady_clock;
constexpr double INF = std::numeric_limits<double>::infinity();
constexpr double STEP = 8, DIAG = STEP * 1.4142135623730950488, ELEVATION = 24;
constexpr double GRADE_THRESHOLD = 26.79491924311227; // tan(15 degrees) * 100
constexpr int DX[] = {1, 0, 1, -1, -1, 0, -1, 1};
constexpr int DY[] = {0, 1, 1, 1, 0, -1, -1, -1};

double milliseconds(Clock::time_point time) {
 return std::chrono::duration<double, std::milli>(Clock::now() - time).count();
}

struct Metric {
 double elevation=ELEVATION, grade=GRADE_THRESHOLD, track=INF;
 static Metric fromEnvironment(){
  const char* value=std::getenv("FROSTMAPPER_METRIC");
  if(!value)return {};
  std::string text(value);
  const auto a=text.find(','),b=a==std::string::npos?a:text.find(',',a+1);
  if(a==std::string::npos||b==std::string::npos)
   throw std::runtime_error("FROSTMAPPER_METRIC expects elevation weight, terrain doubling grade, track doubling grade");
  const auto parse=[](const std::string& field){
   size_t used=0;
   const double result=std::stod(field,&used);
   if(used!=field.size()||std::isnan(result))throw std::runtime_error("Invalid metric");
   return result;
  };
  Metric m{parse(text.substr(0,a)),parse(text.substr(a+1,b-a-1)),parse(text.substr(b+1))};
  if(!std::isfinite(m.elevation)||m.elevation<0||m.grade<=0||m.track<=0)
   throw std::runtime_error("Expected nonnegative elevation weight and positive doubling grades");
  return m;
 }
 bool original()const{return elevation==ELEVATION&&grade==GRADE_THRESHOLD&&track==INF;}
 static double penalty(double grade,double threshold){
  const double q=grade/threshold;
  return std::expm1(std::min(650.0,std::log(2.0)*q*q*q*q));
 }
};

struct Terrain {
 int width;
 const Metric metric;
 std::vector<float> height;
 std::vector<double> penalty, lowerPenalty;
 int fd=-1;
 size_t rasterOffset=0;
 struct Window {
  int x0=0,y0=0,x1=-1,y1=-1,pitch=0;
  int left=0,top=0,right=-1,bottom=-1;
  std::vector<float> heights;
  std::vector<double> penalties;
  bool contains(int x,int y)const{return x>=x0&&x<=x1&&y>=y0&&y<=y1;}
  size_t at(int x,int y)const{return size_t(y-y0)*pitch+x-x0;}
 };
 mutable Window window;
 using WindowSource=std::function<void(Window&)>;
 using SampleSource=std::function<float(int)>;
 WindowSource windowSource;
 SampleSource sampleSource;
 Terrain(int n,WindowSource windows,SampleSource samples)
  :width(n),metric(Metric::fromEnvironment()),windowSource(std::move(windows)),sampleSource(std::move(samples)){}
 Terrain(const char* filename,int n,bool light=false)
  :width(n),metric(Metric::fromEnvironment()),height(light?0:size_t(n)*n),
   penalty(height.size()),lowerPenalty(height.size()){
  std::ifstream input(filename, std::ios::binary);
  unsigned char header[10];
  input.read(reinterpret_cast<char*>(header), 10);
  if (!input || header[0] != 0x93 || header[6] != 1) throw std::runtime_error("Expected NumPy v1 raster");
  const int length = header[8] + 256 * header[9];
  std::string description(length, ' ');
  input.read(description.data(), length);
  if (description.find("'<f4'") == std::string::npos ||
      description.find("False") == std::string::npos ||
      description.find(std::to_string(n) + ", " + std::to_string(n)) == std::string::npos)
   throw std::runtime_error("Expected square row-major little-endian float32 raster");
  if(light){
   rasterOffset=static_cast<size_t>(input.tellg());
   input.seekg(0,std::ios::end);
   if(static_cast<size_t>(input.tellg())<rasterOffset+size()*sizeof(float))
    throw std::runtime_error("Truncated terrain");
   fd=open(filename,O_RDONLY);
   if(fd<0)throw std::runtime_error("Cannot open terrain");
   return;
  }
  input.read(reinterpret_cast<char*>(height.data()), height.size() * sizeof(float));
  if (!input) throw std::runtime_error("Truncated raster");
  #pragma omp parallel for
  for (int y=0; y<n; y++) for (int x=0; x<n; x++) {
   const int u = y*n+x;
   const int xm = std::max(0,x-1), xp = std::min(n-1,x+1);
   const int ym = std::max(0,y-1), yp = std::min(n-1,y+1);
   const double dx = (double(height[y*n+xp])-height[y*n+xm]) / ((xp-xm)*STEP);
   const double dy = (double(height[yp*n+x])-height[ym*n+x]) / ((yp-ym)*STEP);
   const double grade = 100*std::hypot(dx,dy);
   penalty[u]=Metric::penalty(grade,metric.grade);
   lowerPenalty[u]=Metric::penalty(2*std::floor(grade/2),metric.grade);
  }
 }
 ~Terrain(){if(fd>=0)close(fd);}
 Terrain(const Terrain&)=delete;
 Terrain& operator=(const Terrain&)=delete;
 size_t size()const{return size_t(width)*width;}
 void readTerrain(int first,float* values,size_t count)const{
  const auto offset=rasterOffset+size_t(first)*sizeof(float);
  const auto wanted=count*sizeof(float);
  if(pread(fd,values,wanted,offset)!=static_cast<ssize_t>(wanted))
   throw std::runtime_error("Could not read terrain");
 }
 void prepareTerrain(int left,int top,int right,int bottom)const{
  if(fd<0&&!windowSource)return;
  const int x0=std::max(0,left-1),y0=std::max(0,top-1);
  const int x1=std::min(width-1,right+1),y1=std::min(width-1,bottom+1);
  auto& w=window;
  if(w.left==left&&w.right==right&&w.top==top&&w.bottom==bottom)return;
  w.left=left;w.right=right;w.top=top;w.bottom=bottom;
  w.x0=x0;w.y0=y0;w.x1=x1;w.y1=y1;w.pitch=x1-x0+1;
  w.heights.resize(size_t(w.pitch)*(y1-y0+1));
  w.penalties.resize(w.heights.size());
  if(windowSource)windowSource(w);
  else for(int y=y0;y<=y1;y++)readTerrain(y*width+x0,w.heights.data()+w.at(x0,y),w.pitch);
  const auto sample=[&](int x,int y){return double(w.heights[w.at(x,y)]);};
  for(int y=top;y<=bottom;y++)for(int x=left;x<=right;x++){
   const int xm=std::max(0,x-1),xp=std::min(width-1,x+1);
   const int ym=std::max(0,y-1),yp=std::min(width-1,y+1);
   const double dx=(sample(xp,y)-sample(xm,y))/((xp-xm)*STEP);
   const double dy=(sample(x,yp)-sample(x,ym))/((yp-ym)*STEP);
   w.penalties[w.at(x,y)]=Metric::penalty(100*std::hypot(dx,dy),metric.grade);
  }
 }
 double elevation(int u)const{
  if(fd<0&&!sampleSource)return height[u];
  const int x=u%width,y=u/width;
  if(window.contains(x,y))return window.heights[window.at(x,y)];
  if(sampleSource)return sampleSource(u);
  float value;
  readTerrain(u,&value,1);
  return value;
 }
 double terrainPenalty(int u)const{
  if(fd<0&&!windowSource)return penalty[u];
  const int x=u%width,y=u/width;
  if(x<window.left||x>window.right||y<window.top||y>window.bottom)
   throw std::runtime_error("Terrain cost queried outside prepared window");
  return window.penalties[window.at(x,y)];
 }
 double base(int u,int v,double length) const {
  return length+metric.elevation*std::abs(elevation(u)-elevation(v));
 }
 double cost(int u,int v,double length) const {
  const double vertical=std::abs(elevation(u)-elevation(v));
  const double ground=(terrainPenalty(u)+terrainPenalty(v))/2;
  const double track=std::isfinite(metric.track)?Metric::penalty(100*vertical/length,metric.track):0;
  return (length+metric.elevation*vertical)*(1+ground)+length*track;
 }
 double quantizedCost(int u,int v,double length) const {
  const double vertical=std::floor(std::abs(double(height[u])-height[v]));
  return std::floor((length+metric.elevation*vertical)*(1+(lowerPenalty[u]+lowerPenalty[v])/2));
 }
 double geometric(int x,int y,int gx,int gy) const {
  const int dx=std::abs(gx-x), dy=std::abs(gy-y), diag=std::min(dx,dy);
  return base(y*width+x,gy*width+gx,diag*DIAG+(std::max(dx,dy)-diag)*STEP);
 }
};

struct Results {double cost; int expanded; double ms;};
using Queue = std::priority_queue<std::pair<double,int>,std::vector<std::pair<double,int>>,std::greater<>>;
struct TriangleBound {
 int side, across, width;
 std::vector<double> residual;
 int region(int x,int y) const {
  return 2*((y/side)*across+x/side)+(x%side < y%side);
 }
 double get(int x,int y) const {return residual[region(x,y)];}
 TriangleBound(const Terrain& t,int gx,int gy,int cell)
  : side(cell), across((t.width+cell-1)/cell), width(t.width), residual(2*across*across,INF) {
  const int n=width;
  std::vector<std::map<int,double>> reverse(residual.size());
  auto insert = [&](int a,int b,double cost) {
   auto& row=reverse[b];
   const auto [it, fresh]=row.try_emplace(a,cost);
   if (!fresh && cost<it->second) it->second=cost;
  };
  for (int y=0; y<n; y++) for (int x=0; x<n; x++) {
   const int a=x%side,b=y%side;
   // All four forward directions stay inside if away from the square
   // boundaries and farther than two nodes from the diagonal.
   if (a>0 && a<side-1 && b<side-1 && std::abs(a-b)>2) continue;
   const int r=region(x,y),u=y*n+x;
   const double pu=t.geometric(x,y,gx,gy);
   for(int k=0;k<4;k++){
    const int xx=x+DX[k], yy=y+DY[k];
    if(xx<0 || yy<0 || xx>=n || yy>=n)continue;
    const int s=region(xx,yy);
    if(r==s)continue;
    const double pv=t.geometric(xx,yy,gx,gy);
    const double lower=t.quantizedCost(u,yy*n+xx,k<2?STEP:DIAG);
    // Subtract a roundoff margin before adding either directed residual.
    insert(r,s,std::max(0.0,lower+pv-pu-1e-7));
    insert(s,r,std::max(0.0,lower+pu-pv-1e-7));
   }
  }
  Queue queue;
  const int finish=region(gx,gy);
  queue.emplace(residual[finish]=0,finish);
  while(!queue.empty()){
   const auto [cost,u]=queue.top(); queue.pop();
   if(cost != residual[u])continue;
   for(const auto& [v,edge]:reverse[u]){
    const double next=cost+edge;
    if(next<residual[v])queue.emplace(residual[v]=next,v);
   }
  }
  for(auto& value:residual)if(!std::isfinite(value))value=0;
 }
};

struct Landmark {
 using Key = std::uint64_t;
 using Entry = std::pair<Key,int>;
 constexpr static Key LIMIT = 1000000000000ULL;
 std::vector<Key> distance;
 Landmark(const Terrain& t,int sx,int sy) : distance(t.height.size(),UINT64_MAX) {
  std::vector<Entry> buckets[65];
  Key last=0;
  size_t pending=0;
  const auto bin=[&](Key key) {const Key x=key^last; return x?64-__builtin_clzll(x):0;};
  const auto push=[&](Key key,int node){buckets[bin(key)].emplace_back(key,node);pending++;};
  const int n=t.width, start=sy*n+sx;
  push(distance[start]=0,start);
  while(pending){
   if(buckets[0].empty()){
    int i=1;
    while(buckets[i].empty())i++;
    last=std::min_element(buckets[i].begin(),buckets[i].end())->first;
    for(const auto& entry:buckets[i])buckets[bin(entry.first)].push_back(entry);
    buckets[i].clear();
   }
   const auto [cost,u]=buckets[0].back(); buckets[0].pop_back(); pending--;
   if(cost!=distance[u])continue;
   const int x=u%n,y=u/n;
   for(int k=0;k<8;k++){
    const int xx=x+DX[k], yy=y+DY[k];
    if(xx<0 || yy<0 || xx>=n || yy>=n)continue;
    const int v=yy*n+xx;
    if(cost>=distance[v])continue;
    const Key step=static_cast<Key>(std::min(double(LIMIT),t.quantizedCost(u,v,k%4<2?STEP:DIAG)));
    if(cost+step<distance[v])push(distance[v]=cost+step,v);
   }
  }
 }
 double get(int u,int target) const {
  const Key a=distance[u], b=distance[target];
  return (a>b?a-b:b-a);
 }
};

// Nonnegative IEEE double keys have the same ordering as their bit patterns.
std::uint64_t bits(double value) {
 std::uint64_t key;
 std::memcpy(&key,&value,sizeof(key));
 return key;
}

struct DestinationBound {
 using Entry=std::pair<double,int>;
 std::vector<double> distance;
 double ms;
 int expanded=0;
 DestinationBound(const Terrain& t,int gx,int gy,bool tighter): distance(t.height.size(),INF) {
  const auto began=Clock::now();
  std::vector<Entry> buckets[65];
  std::uint64_t last=0;
  size_t pending=0;
  const auto bin=[&](double value){
   const auto x=bits(value)^last;
   return x?64-__builtin_clzll(x):0;
  };
  const auto push=[&](double value,int node){buckets[bin(value)].emplace_back(value,node);pending++;};
  const int n=t.width,goal=gy*n+gx;
  push(distance[goal]=0,goal);
  while(pending){
   if(buckets[0].empty()){
    int i=1;
    while(buckets[i].empty())i++;
    last=bits(std::min_element(buckets[i].begin(),buckets[i].end())->first);
    for(const auto& e:buckets[i])buckets[bin(e.first)].push_back(e);
    buckets[i].clear();
   }
   const auto [cost,u]=buckets[0].back(); buckets[0].pop_back(); pending--;
   if(cost!=distance[u])continue;
   expanded++;
   const int x=u%n,y=u/n;
   for(int k=0;k<8;k++){
    const int xx=x+DX[k],yy=y+DY[k];
    if(xx<0 || yy<0 || xx>=n || yy>=n)continue;
    const int v=yy*n+xx;
    if(cost>=distance[v])continue;
    const double edge=t.cost(u,v,k%4<2?STEP:DIAG);
    // The tight mode keeps the edge metric and rounds only sums downward.
    // FastTwoSum finds the sign of the exact rounding error.
    double next;
    if(tighter){
     const double sum=cost+edge;
     const double error=(std::max(cost,edge)-sum)+std::min(cost,edge);
     next=error<0?std::nextafter(sum,0.0):sum;
    }else{
     const double lower=std::nextafter(edge*(1.0-1e-9),0.0);
     next=std::max(cost,std::nextafter(cost+lower,0.0));
    }
    if(next<distance[v])push(distance[v]=next,v);
   }
  }
  ms=milliseconds(began);
 }
};

Results bidirectional(const Terrain& t,int sx,int sy,int gx,int gy) {
 const auto began=Clock::now();
 const int n=t.width,start=sy*n+sx,goal=gy*n+gx;
 if(start==goal)return {0,0,milliseconds(began)};
 std::vector<double> forward(t.height.size(),INF),backward(t.height.size(),INF);
 Queue a,b;
 a.emplace(forward[start]=0,start);
 b.emplace(backward[goal]=0,goal);
 double upper=INF;
 int expanded=0;
 const auto clean=[](Queue& q,const auto& d) {
  while(!q.empty()&&q.top().first!=d[q.top().second])q.pop();
 };
 for(;;){
  clean(a,forward);clean(b,backward);
  if(a.empty()||b.empty()||a.top().first+b.top().first>=upper)break;
  const bool f=a.top().first<=b.top().first;
  auto& q=f?a:b;
  auto& d=f?forward:backward;
  const auto& other=f?backward:forward;
  const auto [cost,u]=q.top(); q.pop(); expanded++;
  const int x=u%n,y=u/n;
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<0||yy<0||xx>=n||yy>=n)continue;
   const int v=yy*n+xx;
   const double next=cost+t.cost(u,v,k%4<2?STEP:DIAG);
   if(next<d[v])q.emplace(d[v]=next,v);
   upper=std::min(upper,next+other[v]);
  }
 }
 return {upper,expanded,milliseconds(began)};
}

Results route(const Terrain& t,int sx,int sy,int gx,int gy,const TriangleBound* bound,const Landmark* landmark=nullptr,const DestinationBound* destination=nullptr,bool noHeuristic=false) {
 const auto started=Clock::now();
 const int n=t.width,start=sy*n+sx,goal=gy*n+gx;
 std::vector<double> costs(t.height.size(),INF);
 const auto estimate=[&](int x,int y){
  if(noHeuristic)return 0.0;
  const double base=t.geometric(x,y,gx,gy)+(bound?bound->get(x,y):0);
  if(destination)return std::max(base,destination->distance[y*n+x]);
  return landmark?std::max(base,landmark->get(y*n+x,goal)):base;
 };
 using Item=std::tuple<double,double,double,int>;
 const double tie=destination?-1:1;
 std::priority_queue<Item,std::vector<Item>,std::greater<>> queue;
 queue.push({estimate(sx,sy),costs[start]=0,0,start});
 int expanded=0;
 while(!queue.empty()){
  const auto [f,tieCost,heuristicTie,u]=queue.top(); queue.pop();
  const double cost=tie*tieCost;
  if(cost!=costs[u])continue;
  expanded++;
  if(u==goal)return {cost,expanded,milliseconds(started)};
  if(destination && size_t(expanded)>2*t.height.size()){
   std::vector<double>().swap(costs);
   decltype(queue)().swap(queue);
   auto exact=route(t,sx,sy,gx,gy,nullptr,nullptr,nullptr,true);
   exact.expanded+=expanded;
   exact.ms=milliseconds(started);
   return exact;
  }
  const int x=u%n,y=u/n;
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<0 || yy<0 || xx>=n || yy>=n)continue;
   const int v=yy*n+xx;
   if(cost>=costs[v])continue;
   const double next=cost+t.cost(u,v,k%4<2?STEP:DIAG);
   if(next<costs[v]){costs[v]=next;const double h=estimate(xx,yy);queue.emplace(next+h,tie*next,destination?h:0,v);}
  }
 }
 throw std::runtime_error("No route");
}

int main(int argc,char** argv) {
 if(argc<3 || argc>4){std::cerr<<"usage: routing-bound raster.npy width [landmark|destination|destination-tight|amortized]\n";return 2;}
 const int n=std::stoi(argv[2]);
 const auto started=Clock::now();
 Terrain terrain(argv[1],n);
 std::cout<<"grid="<<n<<"x"<<n<<" terrain_ms="<<milliseconds(started)<<std::endl;
 if(argc==4 && std::string(argv[3])=="amortized"){
  const int gx=n*9/10,gy=n*2/3;
  DestinationBound destination(terrain,gx,gy,true);
  std::cout<<"destination_prep_nodes="<<destination.expanded
   <<" destination_prep_ms="<<destination.ms<<std::endl;
  constexpr int count=20;
  std::vector<Results> baseline(count),warm(count);
  const auto batch=[&](std::vector<Results>& results,const DestinationBound* bound){
   const auto started=Clock::now();
   #pragma omp parallel for schedule(dynamic,1)
   for(int i=0;i<count;i++){
    const int x=n/10+(i%3-1)*(n/64),y=n/3+(i-9)*(n/96);
    results[i]=route(terrain,x,y,gx,gy,nullptr,nullptr,bound);
   }
   return milliseconds(started);
  };
  const double baselineWall=batch(baseline,nullptr);
  const double warmWall=batch(warm,&destination);
  for(int i=0;i<count;i++){
   const auto& a=baseline[i]; const auto& b=warm[i];
   if(std::abs(a.cost-b.cost)>1e-10*a.cost)
    throw std::runtime_error("Amortized benchmark costs disagree");
   std::cout<<std::setprecision(12)<<"edit="<<i
    <<" start="<<n/10+(i%3-1)*(n/64)<<","<<n/3+(i-9)*(n/96)
    <<" base_nodes="<<a.expanded<<" query_nodes="<<b.expanded
    <<" base_ms="<<a.ms<<" query_ms="<<b.ms
    <<" reference_cost="<<a.cost<<" query_cost="<<b.cost<<std::endl;
  }
  std::cout<<"batch_baseline_wall_ms="<<baselineWall<<" batch_query_wall_ms="<<warmWall
   <<" batch_prep_and_query_wall_ms="<<destination.ms+warmWall<<std::endl;
  return 0;
 }
 const auto landmarkStart=Clock::now();
 const bool useLandmark=argc==4 && std::string(argv[3])=="landmark";
 const bool tighter=argc==4 && std::string(argv[3])=="destination-tight";
 const bool compareDestination=tighter || (argc==4 && std::string(argv[3])=="destination");
 std::unique_ptr<Landmark> landmark;
 if(useLandmark){
  landmark=std::make_unique<Landmark>(terrain,n/8,n/4);
  std::cout<<"landmark_ms="<<milliseconds(landmarkStart)
   <<" landmark_bytes="<<landmark->distance.size()*sizeof(Landmark::Key)<<std::endl;
 }
 const int endpoints[3][4]={{n/10,n/3,n*9/10,n*2/3},{n/3,n/10,n*2/3,n*9/10},
  {n/6,n/2,n*5/6,n/2}};
 for(const auto& e:endpoints){
  const auto before=Clock::now();
  TriangleBound bound(terrain,e[2],e[3],64);
  const double bound_ms=milliseconds(before);
  const auto baseline=route(terrain,e[0],e[1],e[2],e[3],nullptr);
  const auto accelerated=route(terrain,e[0],e[1],e[2],e[3],&bound);
  if(std::abs(baseline.cost-accelerated.cost)>1e-6)
   throw std::runtime_error("Optimal costs disagree");
  std::cout<<std::setprecision(12)<<"cost="<<baseline.cost
   <<" baseline_h="<<terrain.geometric(e[0],e[1],e[2],e[3])
   <<" extra_h="<<bound.get(e[0],e[1])
   <<" baseline_nodes="<<baseline.expanded<<" accelerated_nodes="<<accelerated.expanded
   <<" baseline_ms="<<baseline.ms<<" accelerated_ms="<<accelerated.ms
   <<" bound_ms="<<bound_ms<<std::endl;
  if(compareDestination) {
   if(!tighter){
    const auto bi=bidirectional(terrain,e[0],e[1],e[2],e[3]);
    if(std::abs(baseline.cost-bi.cost)>1e-10*baseline.cost)throw std::runtime_error("Bidirectional costs disagree");
    std::cout<<"bidirectional_nodes="<<bi.expanded<<" bidirectional_ms="<<bi.ms<<std::endl;
   }
   DestinationBound destination(terrain,e[2],e[3],tighter);
   std::cout<<"destination_prep_nodes="<<destination.expanded<<" destination_prep_ms="<<destination.ms<<std::endl;
   for(int offset:{0, -n/32, n/32}) {
    const int x=e[0],y=e[1]+offset;
    const auto reference=offset?route(terrain,x,y,e[2],e[3],nullptr):baseline;
    const auto target=route(terrain,x,y,e[2],e[3],nullptr,nullptr,&destination);
    if(std::abs(reference.cost-target.cost)>1e-10*reference.cost)
     throw std::runtime_error("Destination bounds: optimal costs disagree");
    std::cout<<"destination y_offset="<<offset<<" start="<<x<<","<<y
     <<" base_nodes="<<reference.expanded<<" query_nodes="<<target.expanded
     <<" base_ms="<<reference.ms<<" query_ms="<<target.ms
     <<" reference_cost="<<reference.cost<<" query_cost="<<target.cost<<std::endl;
   }
  }
  if (landmark) {
   const auto guided=route(terrain,e[0],e[1],e[2],e[3],nullptr,landmark.get());
   if(std::abs(baseline.cost-guided.cost)>1e-6)throw std::runtime_error("Landmark: optimal costs disagree");
   std::cout<<"landmark_h="<<landmark->get(e[1]*n+e[0],e[3]*n+e[2])
    <<" landmark_nodes="<<guided.expanded<<" landmark_query_ms="<<guided.ms<<std::endl;
  }
 }
 return 0;
}
