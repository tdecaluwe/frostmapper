// Offline prototype. Contract neighboring exact boundary samples into intervals.
#define FROSTMAPPER_COMPACT_NO_MAIN
#include "routing-compact-index.cpp"

namespace {
struct Bound {double raw=INF,excess=INF;};
struct Arc {int to;Bound bound;};

double floorCost(int a,int b,double za,double zb,int n,double elevation){
 const int dx=std::abs(a%n-b%n),dy=std::abs(a/n-b/n),diagonal=std::min(dx,dy);
 return diagonal*DIAG+(std::max(dx,dy)-diagonal)*STEP+elevation*std::abs(za-zb);
}

// Preserve a little slack for floating-point cancellation in reduced costs.
double reduced(double cost,double from,double to=0){
 return std::max(0.0,cost-from+to-1e-12*std::max({cost,std::abs(from),std::abs(to)}));
}

Tile triangle(const Terrain& t,int x,int y,int side,int sign){
 const int n=t.width,pitch=side+1;
 Tile out{x,y,x+side,y+side,{},{},{}};
 const auto position=[&](int u){return (u/n-y)*pitch+u%n-x;};
 for(int j=0;j<=side;j++)for(int i=0;i<=side;i++){
  const int gap=sign*(i-j);
  if(gap<0)continue;
  if(gap<=1||(sign>0?(j==0||i==side):(i==0||j==side)))
   out.portals.push_back((y+j)*n+x+i);
 }
 const size_t boundary=out.portals.size();
 std::vector<int> ids(pitch*pitch,-1),nodes=out.portals;
 for(size_t i=0;i<boundary;i++)ids[position(nodes[i])]=i;
 const bool leaf=side<=4;
 std::vector<Tile> children;
 if(leaf){
  for(int j=0;j<=side;j++)for(int i=0;i<=side;i++){
   auto& id=ids[j*pitch+i];
   if(sign*(i-j)>=0&&id<0){id=nodes.size();nodes.push_back((y+j)*n+x+i);}
  }
 }else{
  const int half=side/2;
  children.push_back(triangle(t,x,y,half,sign));
  children.push_back(triangle(t,x+half,y+half,half,sign));
  const int xx=x+(sign>0?half:0),yy=y+(sign<0?half:0);
  children.push_back(buildTile(t,xx,yy,xx+half,yy+half));
  for(const auto& child:children)for(int u:child.portals){
   auto& id=ids[position(u)];
   if(id<0){id=nodes.size();nodes.push_back(u);}
  }
 }
 const size_t m=nodes.size();
 std::vector<double> matrix(m*m,INF);
 for(size_t i=0;i<m;i++)matrix[i*m+i]=0;
 if(leaf){
  for(size_t i=0;i<m;i++)for(size_t j=i+1;j<m;j++){
   const int a=nodes[i],b=nodes[j],dx=std::abs(a%n-b%n),dy=std::abs(a/n-b/n);
   if(dx<=1&&dy<=1)matrix[i*m+j]=matrix[j*m+i]=t.cost(a,b,dx&&dy?DIAG:STEP);
  }
 }else for(const auto& child:children){
  const auto c=child.portals.size();
  std::vector<int> ix;
  for(int u:child.portals)ix.push_back(ids[position(u)]);
  for(size_t i=0;i<c;i++)for(size_t j=0;j<c;j++){
   auto& edge=matrix[ix[i]*m+ix[j]];
   edge=std::min(edge,child.arcs[i*c+j]);
  }
 }
 for(size_t k=boundary;k<m;k++){
  const auto* via=matrix.data()+k*m;
  for(size_t i=0;i<m;i++){
   if(i==k)continue;
   auto* row=matrix.data()+i*m;
   const double first=row[k];
   if(!std::isfinite(first))continue;
   #pragma omp simd
   for(size_t j=0;j<m;j++)row[j]=std::min(row[j],first+via[j]);
  }
 }
 out.arcs.resize(boundary*boundary);
 for(size_t i=0;i<boundary;i++)std::copy_n(matrix.data()+i*m,boundary,out.arcs.data()+i*boundary);
 return out;
}

struct Intervals {
 const Compact& index;
 const bool triangles;
 std::vector<int> group,node;
 std::vector<double> height;
 std::vector<std::vector<int>> members;
 std::vector<std::vector<Arc>> adjacency;
 std::unordered_map<int,int> diagonal;

 bool splitTile(const Tile& t)const{
  if(!triangles||t.x1-t.x0!=index.side||t.y1-t.y0!=index.side)return false;
  int span=index.side;
  while(span>4&&span%2==0)span/=2;
  return span<=4;
 }
 int portal(int u)const{
  if(const int p=index.portalId(u);p>=0)return p;
  const auto found=diagonal.find(u);
  return found==diagonal.end()?-1:found->second;
 }
 template<class Visit> void diagonalNodes(const Tile& t,Visit visit)const{
  for(int offset=-1;offset<=1;offset++)
   for(int j=t.y0+1;j<t.y1;j++){
    const int x=t.x0+j-t.y0+offset;
    if(x>t.x0&&x<t.x1)visit(j*index.t.width+x,offset);
   }
 }
 Intervals(const Compact& index,int maximum,double threshold,bool triangles,bool maxSeamCost=false)
  :index(index),triangles(triangles),group(index.portalCount,-1),
  node(index.portalCount),height(index.portalCount){
  const int n=index.t.width,side=index.side;
  for(int p=0;p<index.portalCount;p++){
   node[p]=index.portalNode(p);
   height[p]=index.t.elevation(node[p]);
  }
  std::vector<double> penalties;
  const auto alongSeam=[&](int a,int b){
   const auto& metric=index.t.metric;
   const auto penalty=[&](int p){
    if(std::size_t(p)>=penalties.size())penalties.resize(node.size(),-1);
    auto& result=penalties[p];
    if(result>=0)return result;
    const int u=node[p],x=u%n,y=u/n;
    const int xm=std::max(0,x-1),xp=std::min(n-1,x+1),ym=std::max(0,y-1),yp=std::min(n-1,y+1);
    const double dx=(index.t.elevation(y*n+xp)-index.t.elevation(y*n+xm))/((xp-xm)*STEP);
    const double dy=(index.t.elevation(yp*n+x)-index.t.elevation(ym*n+x))/((yp-ym)*STEP);
    return result=Metric::penalty(100*std::hypot(dx,dy),metric.grade);
   };
   const double ground=(penalty(a)+penalty(b))/2;
   const double length=node[a]%n!=node[b]%n&&node[a]/n!=node[b]/n?DIAG:STEP;
   const double dz=std::abs(height[a]-height[b]);
   const double track=std::isfinite(metric.track)?Metric::penalty(100*dz/length,metric.track):0;
   return (length+metric.elevation*dz)*(1+ground)+length*track;
  };
  const auto split=[&](auto&& self,const std::vector<int>& portals,int begin,int end)->void{
   double lo=INF,hi=-INF;
   for(int i=begin;i<end;i++){lo=std::min(lo,height[portals[i]]);hi=std::max(hi,height[portals[i]]);}
   double span=hi-lo;
   if(maxSeamCost){
    span=0;
    for(int i=begin+1;i<end&&span<=threshold;i++)span=roundedAdd(span,alongSeam(portals[i-1],portals[i]),true);
   }
   if(end-begin>1&&(end-begin>maximum||span>threshold)){
    const int mid=(begin+end)/2;
    self(self,portals,begin,mid);
    self(self,portals,mid,end);
    return;
   }
   if(begin==end)return;
   const int id=members.size();
   members.emplace_back(portals.begin()+begin,portals.begin()+end);
   for(int p:members.back()){
    if(group[p]>=0)throw std::runtime_error("Overlapping portal intervals");
    group[p]=id;
   }
  };
  for(int a=0;a<=index.across;a++)for(int b=0;b<=index.across;b++){
   const int x=std::min(a*side,n-1),y=std::min(b*side,n-1);
   const int p=index.portalId(y*n+x);
   group[p]=members.size();members.push_back({p});
   if(a<index.across){
    std::vector<int> row;
    for(int i=x+1;i<std::min(x+side,n-1);i++)row.push_back(index.portalId(y*n+i));
    split(split,row,0,row.size());
   }
   if(b<index.across){
    std::vector<int> column;
    for(int j=y+1;j<std::min(y+side,n-1);j++)column.push_back(index.portalId(j*n+x));
    split(split,column,0,column.size());
   }
  }
  if(triangles)for(size_t i=0;i<index.tiles.size();i++){
   const auto t=index.geometry(i);
   if(!splitTile(t))continue;
   std::array<std::vector<int>,3> lines;
   diagonalNodes(t,[&](int u,int offset){
    const int p=node.size();
    if(!diagonal.emplace(u,p).second)throw std::runtime_error("Duplicate diagonal sample");
    node.push_back(u);height.push_back(index.t.elevation(u));group.push_back(-1);
    lines[offset+1].push_back(p);
   });
   for(const auto& line:lines)split(split,line,0,line.size());
  }
  if(std::find(group.begin(),group.end(),-1)!=group.end())throw std::runtime_error("Missing portal interval");
 }
 template<class Visit>
 void accumulate(const std::vector<int>& points,Visit visit,std::vector<std::tuple<int,int,Bound>>& out)const{
  const int n=index.t.width;
  std::vector<int> intervals;
  for(int p:points)intervals.push_back(group[p]);
  std::sort(intervals.begin(),intervals.end());
  intervals.erase(std::unique(intervals.begin(),intervals.end()),intervals.end());
  const size_t width=intervals.size();
  std::vector<int> local;
  for(int p:points)local.push_back(std::lower_bound(intervals.begin(),intervals.end(),group[p])-intervals.begin());
  std::vector<Bound> matrix(width*width);
  visit([&](size_t i,size_t j,double exact){
   const int a=local[i],b=local[j];
   if(a==b||!std::isfinite(exact))return;
   const auto u=points[i],v=points[j];
   const double floor=floorCost(node[u],node[v],height[u],height[v],n,index.t.metric.elevation);
   auto& bound=matrix[std::min(a,b)*width+std::max(a,b)];
   bound.raw=std::min(bound.raw,reduced(exact,0));
   bound.excess=std::min(bound.excess,reduced(exact,floor));
  });
  for(size_t i=0;i<width;i++)for(size_t j=i+1;j<width;j++){
   const auto bound=matrix[i*width+j];
   if(std::isfinite(bound.raw))out.emplace_back(intervals[i],intervals[j],bound);
  }
 }
 size_t build(Cache& cache,const char* raster){
  const int n=index.t.width;
  using Record=std::tuple<int,int,Bound>;
  std::vector<std::vector<Record>> records(index.tiles.size());
  if(triangles){
   Terrain full(raster,n);
   #pragma omp parallel for schedule(dynamic,2)
   for(size_t id=0;id<index.tiles.size();id++){
    const auto t=index.geometry(id);
    if(!splitTile(t))continue;
    auto& output=records[id];
    for(int sign:{-1,1}){
     const auto local=triangle(full,t.x0,t.y0,index.side,sign);
     std::vector<int> ids;
     for(int u:local.portals)ids.push_back(portal(u));
     accumulate(ids,[&](const auto& offer){
      const auto m=ids.size();
      for(size_t i=0;i<m;i++)for(size_t j=i+1;j<m;j++)offer(i,j,local.arcs[i*m+j]);
     },output);
    }
    // The diagonal separates two 8-connected regions. An opposing diagonal
    // can cross the separator without landing on it, so include those edges.
    for(int j=0;j<index.side;j++){
     const int a=(t.y0+j)*n+t.x0+j+1,b=a+n-1;
     const int u=portal(a),v=portal(b);
     const double cost=full.cost(a,b,DIAG);
     const auto floor=floorCost(a,b,height[u],height[v],n,index.t.metric.elevation);
     output.emplace_back(group[u],group[v],Bound{reduced(cost,0),reduced(cost,floor)});
    }
   }
  }
  for(size_t id=0;id<index.tiles.size();id++){
   if(splitTile(index.geometry(id)))continue;
   const auto& row=cache.get(id);
   accumulate(row.compact,[&](const auto& offer){
    for(size_t i=0;i<row.compact.size();i++)for(size_t e=row.forward[i];e<row.forward[i+1];e++)
     offer(i,row.targets[e],row.costs[e]);
   },records[id]);
  }
  size_t count=0;
  adjacency.resize(members.size());
  for(const auto& tile:records)for(auto [u,v,c]:tile){
   if(u==v)continue;
   adjacency[u].push_back({v,c});
   adjacency[v].push_back({u,c});
   count++;
  }
  return count;
 }

 std::array<double,3> query(int start,int goal)const{
  const auto& t=index.t;
  const int n=t.width,sx=start%n,sy=start/n,gx=goal%n,gy=goal/n;
  const double zs=t.elevation(start),zg=t.elevation(goal);
  const auto potential=[&](int u,double h){return floorCost(u,goal,h,zg,n,t.metric.elevation);};
  const double floor=potential(start,zs);
  std::vector<double> lo(members.size(),INF),hi(members.size(),0),p(node.size());
  for(size_t v=0;v<node.size();v++){
   p[v]=potential(node[v],height[v]);
   lo[group[v]]=std::min(lo[group[v]],p[v]);
   hi[group[v]]=std::max(hi[group[v]],p[v]);
  }
  struct Connector {int from;double cost;};
  std::vector<Connector> startLinks,finishLinks;
  double direct=INF;
  const auto connect=[&](int u,int v,std::vector<Connector>& links,bool checkDirect){
   if(const int p=portal(u);p>=0)links.push_back({p,0});
   for(int id:index.incident(u%n,u/n)){
    if(id<0)continue;
    const auto tile=index.geometry(id);
    const auto search=localSearch(t,tile,u);
    const auto distance=[&](int p){return search.dist[(p/n-tile.y0)*(tile.x1-tile.x0+1)+p%n-tile.x0];};
    for(int point:tile.portals)links.push_back({index.portalId(point),distance(point)});
    if(splitTile(tile))diagonalNodes(tile,[&](int point,int){links.push_back({portal(point),distance(point)});});
    if(checkDirect&&v%n>=tile.x0&&v%n<=tile.x1&&v/n>=tile.y0&&v/n<=tile.y1)direct=std::min(direct,distance(v));
   }
  };
  connect(start,goal,startLinks,true);
  connect(goal,start,finishLinks,false);
  const auto search=[&](bool useFloor){
   std::vector<double> labels(members.size()+1,INF),finish(members.size(),INF);
   Queue queue;
   const int terminal=members.size();
   const auto offer=[&](int v,double cost){if(cost<labels[v])queue.emplace(labels[v]=cost,v);};
   for(auto [u,c]:startLinks)offer(group[u],useFloor?reduced(c,floor,p[u]):reduced(c,0));
   for(auto [u,c]:finishLinks)finish[group[u]]=std::min(finish[group[u]],useFloor?reduced(c,p[u]):reduced(c,0));
   if(std::isfinite(direct))offer(terminal,useFloor?reduced(direct,floor):reduced(direct,0));
   while(!queue.empty()){
    const auto [g,u]=queue.top();queue.pop();
    if(g!=labels[u])continue;
    if(u==terminal)return useFloor?roundedAdd(g,floor*(1-1e-12),false):g;
    offer(terminal,roundedAdd(g,finish[u],false));
    for(auto [v,c]:adjacency[u]){
     const double w=useFloor?std::max(c.excess,reduced(c.raw,hi[u],lo[v])):c.raw;
     offer(v,roundedAdd(g,w,false));
    }
   }
   throw std::runtime_error("Interval search found no route");
  };
  const double plain=std::max(floor*(1-1e-12),search(false));
  return {floor,plain,std::max(plain,search(true))};
 }
};
}

#ifndef FROSTMAPPER_INTERVAL_NO_MAIN
int main(int argc,char** argv){
 try{
  if(argc<7||argc>8||(argc==8&&std::string(argv[7])!="triangle"))
   throw std::runtime_error("usage: intervals terrain.npy width block archive maxSamples reliefMeters [triangle]");
  Terrain terrain(argv[1],std::stoi(argv[2]),true);
  const int side=std::stoi(argv[3]),maximum=std::stoi(argv[5]);
  const double relief=std::stod(argv[6]);
  if(terrain.width<2||side<2||maximum<1||relief<0||std::isnan(relief))
   throw std::runtime_error("Invalid interval parameters");
  Compact index(terrain,side);
  index.load(argv[4]);
  if(!index.cellOwner.empty())throw std::runtime_error("Interval prototype expects regular shortcut subdivisions");
  const auto start=Clock::now();
  Intervals intervals(index,maximum,relief,argc==8);
  Cache cache(index.tiles,argv[4],terrain.width,side,index.across);
  const auto arcs=intervals.build(cache,argv[1]);
  std::cout<<"build_ms="<<milliseconds(start)<<" portals="<<intervals.node.size()
           <<" intervals="<<intervals.members.size()<<" pairs="<<arcs<<std::endl;
  const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},{83,15,15,80},
   {12,12,84,85},{17,81,89,32},{31,42,49,54},{73,27,61,41},{18,75,39,64},
   {56,76,79,85},{27,15,65,34},{78,49,46,74}};
  const int n=terrain.width,m=n-1;
  for(int i=0;i<12;i++){
   const auto& p=pairs[i];
   const auto began=Clock::now();
   const auto [floor,plain,residual]=intervals.query(p[1]*m/100*n+p[0]*m/100,p[3]*m/100*n+p[2]*m/100);
   std::cout<<std::setprecision(14)<<"pair="<<i<<" geometry="<<floor<<" absolute="<<plain
            <<" excess="<<residual<<" query_ms="<<milliseconds(began)<<std::endl;
  }
 }catch(const std::exception& error){std::cerr<<error.what()<<std::endl;return 2;}
}
#endif
