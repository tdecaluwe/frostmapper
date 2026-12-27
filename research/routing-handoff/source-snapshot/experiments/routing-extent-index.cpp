// Exact, waypoint-independent tiled overlay for the Tafjordfjella benchmark.
#define main routing_bound_main
#include "routing-quantized-bound.cpp"
#undef main
#include <array>
#include <numeric>

struct Tile {
 int x0,y0,x1,y1;
 std::vector<int> portals, compact;
 std::vector<double> arcs;
 int perimeterIndex(int x,int y) const {
  const int w=x1-x0,h=y1-y0;
  if(y==y0)return x-x0;
  if(x==x1)return w+y-y0;
  if(y==y1)return w+h+x1-x;
  if(x==x0)return 2*w+h+y1-y;
  return -1;
 }
};

Tile rect(int x0,int y0,int x1,int y1,int width) {
 Tile t{x0,y0,x1,y1,{},{},{}};
 for(int x=x0;x<=x1;x++)t.portals.push_back(y0*width+x);
 for(int y=y0+1;y<=y1;y++)t.portals.push_back(y*width+x1);
 for(int x=x1-1;x>=x0;x--)t.portals.push_back(y1*width+x);
 for(int y=y1-1;y>y0;y--)t.portals.push_back(y*width+x0);
 return t;
}

Tile buildTile(const Terrain& terrain,int x0,int y0,int x1,int y1) {
 const int n=terrain.width,w=x1-x0,h=y1-y0,pitch=w+1;
 Tile out=rect(x0,y0,x1,y1,n);
 const size_t boundary=out.portals.size();
 if(w<=2&&h<=2){
  std::vector<int> nodes=out.portals;
  for(int y=y0+1;y<y1;y++)for(int x=x0+1;x<x1;x++)nodes.push_back(y*n+x);
  const size_t m=nodes.size();
  std::vector<double> matrix(m*m,INF);
  for(size_t i=0;i<m;i++)for(size_t j=0;j<m;j++){
   const int dx=std::abs(nodes[i]%n-nodes[j]%n),dy=std::abs(nodes[i]/n-nodes[j]/n);
   if(i==j)matrix[i*m+j]=0;
   else if(dx<=1&&dy<=1)matrix[i*m+j]=terrain.cost(nodes[i],nodes[j],dx&&dy?DIAG:STEP);
  }
  for(size_t k=boundary;k<m;k++)for(size_t i=0;i<m;i++)for(size_t j=0;j<m;j++)
   matrix[i*m+j]=std::min(matrix[i*m+j],matrix[i*m+k]+matrix[k*m+j]);
  out.arcs.resize(boundary*boundary);
  for(size_t i=0;i<boundary;i++)std::copy_n(matrix.data()+i*m,boundary,out.arcs.data()+i*boundary);
  return out;
 }
 std::vector<Tile> children;
 const int xm=(x0+x1)/2,ym=(y0+y1)/2;
 if(w>=h&&w>2){
  children.push_back(buildTile(terrain,x0,y0,xm,y1));
  children.push_back(buildTile(terrain,xm,y0,x1,y1));
 }else{
  children.push_back(buildTile(terrain,x0,y0,x1,ym));
  children.push_back(buildTile(terrain,x0,ym,x1,y1));
 }
 std::vector<int> position(pitch*(h+1),-1);
 const auto slot=[&](int u){return (u/n-y0)*pitch+u%n-x0;};
 int size=0;
 for(int u:out.portals)position[slot(u)]=size++;
 for(const auto& child:children)for(int u:child.portals){
  int& i=position[slot(u)];
  if(i<0)i=size++;
 }
 const size_t m=size;
 std::vector<double> matrix(m*m,INF);
 for(size_t i=0;i<m;i++)matrix[i*m+i]=0;
 for(const auto& child:children){
  const size_t c=child.portals.size();
  std::vector<int> ix;
  ix.reserve(c);
  for(int u:child.portals)ix.push_back(position[slot(u)]);
  for(size_t i=0;i<c;i++)for(size_t j=0;j<c;j++){
   double& edge=matrix[ix[i]*m+ix[j]];
   edge=std::min(edge,child.arcs[i*c+j]);
  }
 }
 // Eliminate the interior separator. Outer portals remain explicit vertices.
 for(size_t k=boundary;k<m;k++){
  const double* via=matrix.data()+k*m;
  for(size_t i=0;i<m;i++){
   if(i==k)continue;
   double* row=matrix.data()+i*m;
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

struct Local {
 std::vector<double> dist;
 std::vector<int> prev;
 int expanded=0;
};

Local localSearch(const Terrain& t,const Tile& tile,int start,int goal=-1) {
 t.prepareTerrain(tile.x0,tile.y0,tile.x1,tile.y1);
 const int n=t.width,w=tile.x1-tile.x0+1,h=tile.y1-tile.y0+1;
 const auto index=[&](int x,int y){return (y-tile.y0)*w+x-tile.x0;};
 Local result{std::vector<double>(w*h,INF),std::vector<int>(w*h,-1)};
 Queue q;
 q.emplace(result.dist[index(start%n,start/n)]=0,start);
 while(!q.empty()){
  const auto [cost,u]=q.top();q.pop();
  const int x=u%n,y=u/n,here=index(x,y);
  if(cost!=result.dist[here])continue;
  result.expanded++;
  if(u==goal)break;
  for(int k=0;k<8;k++){
   const int xx=x+DX[k], yy=y+DY[k];
   if(xx<tile.x0||xx>tile.x1||yy<tile.y0||yy>tile.y1)continue;
   const int i=index(xx,yy),v=yy*n+xx;
   if(cost>=result.dist[i])continue;
   const double next=cost+t.cost(u,v,k%4<2?STEP:DIAG);
   if(next<result.dist[i]){result.prev[i]=u;q.emplace(result.dist[i]=next,v);}
  }
 }
 return result;
}

Results reference(const Terrain& t,int sx,int sy,int gx,int gy) {
 const auto began=Clock::now();
 const int n=t.width,start=sy*n+sx,goal=gy*n+gx;
 std::vector<double> costs(t.height.size(),INF);
 std::vector<bool> settled(t.height.size());
 using Event=std::tuple<double,double,int>;
 std::priority_queue<Event,std::vector<Event>,std::greater<>> q;
 q.emplace(t.geometric(sx,sy,gx,gy),costs[start]=0,start);
 int expanded=0;
 while(!q.empty()){
  const auto [priority,cost,u]=q.top();q.pop();
  if(cost!=costs[u]||settled[u])continue;
  settled[u]=true;
  expanded++;
  if(u==goal)return {cost,expanded,milliseconds(began)};
  const int x=u%n,y=u/n;
  for(int k=0;k<8;k++){
   const int xx=x+DX[k],yy=y+DY[k];
   if(xx<0||yy<0||xx>=n||yy>=n)continue;
   const int v=yy*n+xx;
   if(cost>=costs[v])continue;
   const double next=cost+t.cost(u,v,k%4<2?STEP:DIAG);
   if(next>=costs[v])continue;
   if(settled[v]){
    if(costs[v]-next>1e-12*costs[v])
     throw std::runtime_error("Reference A* found a significant improvement to a settled vertex");
    continue;
   }
   costs[v]=next;
   q.emplace(next+t.geometric(xx,yy,gx,gy),next,v);
  }
 }
 throw std::runtime_error("Reference found no route");
}

struct Overlay {
 const Terrain& t;
 int side,across;
 std::vector<Tile> tiles;
 std::vector<int> id, node;
 size_t stored=0;

 Overlay(const Terrain& terrain,int step)
  :t(terrain),side(step),across((t.width-2+step)/step),tiles(across*across),id(t.height.size(),-1){
  #pragma omp parallel for schedule(dynamic,8)
  for(int i=0;i<int(tiles.size());i++){
   const int x=(i%across)*side,y=(i/across)*side;
   tiles[i]=buildTile(t,x,y,std::min(x+side,t.width-1),std::min(y+side,t.width-1));
  }
  for(auto& tile:tiles){
   stored+=sizeof(double)*tile.arcs.size();
   for(int u:tile.portals){
    if(id[u]<0){id[u]=node.size();node.push_back(u);}
    tile.compact.push_back(id[u]);
   }
  }
 }

 std::array<int,4> incident(int x,int y) const {
  const int cx=std::min(x/side,across-1),cy=std::min(y/side,across-1);
  const bool lx=x>0&&x%side==0&&x/side<across,ly=y>0&&y%side==0&&y/side<across;
  return {cy*across+cx,lx?cy*across+cx-1:-1,ly?(cy-1)*across+cx:-1,lx&&ly?(cy-1)*across+cx-1:-1};
 }

 Results search(int sx,int sy,int gx,int gy,bool reconstruct, bool astar=true) const {
  const auto began=Clock::now();
  const int n=t.width,start=sy*n+sx,goal=gy*n+gx;
  if(start==goal)return {0,0,milliseconds(began)};
  const auto startTiles=incident(sx,sy),goalTiles=incident(gx,gy);
  const int count=node.size();
  std::vector<double> cost(count+1,INF), finish(count,INF);
  std::vector<int> previous(count+1,-1), fromTile(count+1,-1), finishTile(count,-1);
  const int terminal=count;
  using Event=std::tuple<double,double,int>;
  std::priority_queue<Event,std::vector<Event>,std::greater<>> q;
  int visits=0;
  const auto estimate=[&](int u){return astar?t.geometric(u%n,u/n,gx,gy):0;};
  const auto offer=[&](int v,double next,int prev,int tile){
   if(next>=cost[v])return;
   cost[v]=next;previous[v]=prev;fromTile[v]=tile;
   q.emplace(next+(v==terminal?0:estimate(node[v])),next,v);
  };
  if(id[start]>=0)offer(id[start],0,-1,-1);
  else for(int i:startTiles){
   if(i<0)continue;
   const auto& tile=tiles[i];
   const auto local=localSearch(t,tile,start);
   visits+=local.expanded;
   const int pitch=tile.x1-tile.x0+1;
   for(int u:tile.portals)offer(id[u],local.dist[(u/n-tile.y0)*pitch+u%n-tile.x0],-1,i);
   if(gx>=tile.x0&&gx<=tile.x1&&gy>=tile.y0&&gy<=tile.y1)
    offer(terminal,local.dist[(gy-tile.y0)*pitch+gx-tile.x0],-1,i);
  }
  if(id[goal]>=0)finish[id[goal]]=0;
  else for(int i:goalTiles){
   if(i<0)continue;
   const auto& tile=tiles[i];
   const auto local=localSearch(t,tile,goal);
   visits+=local.expanded;
   const int pitch=tile.x1-tile.x0+1;
   for(int u:tile.portals){
    const double next=local.dist[(u/n-tile.y0)*pitch+u%n-tile.x0];
    if(next<finish[id[u]]){finish[id[u]]=next;finishTile[id[u]]=i;}
   }
  }
  while(!q.empty()){
   const auto [priority,queuedCost,p]=q.top();q.pop();
   if(queuedCost!=cost[p])continue;
   visits++;
   if(p==terminal)break;
   if(astar&&visits>count+count/4){
    auto result=search(sx,sy,gx,gy,reconstruct,false);
    result.expanded+=visits;
    result.ms=milliseconds(began);
    return result;
   }
   const int u=node[p],x=u%n,y=u/n;
   const double base=cost[p];
   if(std::isfinite(finish[p]))offer(terminal,base+finish[p],p,finishTile[p]);
   for(int i:incident(x,y)){
    if(i<0)continue;
    const auto& tile=tiles[i];
    const size_t m=tile.portals.size();
    const int j=tile.perimeterIndex(x,y);
    if(j<0)throw std::runtime_error("Invalid portal");
    const double* row=tile.arcs.data()+j*m;
    for(size_t k=0;k<m;k++){
     const int v=tile.compact[k];
     if(base>=cost[v])continue;
     offer(v,base+row[k],p,i);
    }
   }
  }
  if(!std::isfinite(cost[terminal]))throw std::runtime_error("Overlay found no path");
  if(reconstruct){
   std::vector<std::array<int,3>> legs;
   for(int v=terminal;v>=0;v=previous[v]){
    const int p=previous[v],i=fromTile[v];
    if(i>=0)legs.push_back({p<0?start:node[p],v==terminal?goal:node[v],i});
    if(legs.size()>size_t(count))throw std::runtime_error("Overlay path witness cycle");
   }
   double measured=0;
   for(auto it=legs.rbegin();it!=legs.rend();++it){
    const auto [a,b,i]=*it;
    const auto& tile=tiles[i];
    const auto local=localSearch(t,tile,a,b);
    visits+=local.expanded;
    const int pitch=tile.x1-tile.x0+1;
    std::vector<int> reverse{b};
    for(int u=b;u!=a;){
     u=local.prev[(u/n-tile.y0)*pitch+u%n-tile.x0];
     if(u<0||reverse.size()>local.prev.size())throw std::runtime_error("Could not unpack shortcut");
     reverse.push_back(u);
    }
    for(size_t j=reverse.size();j>1;j--){
     const int u=reverse[j-1],v=reverse[j-2];
     measured+=t.cost(u,v,u%n!=v%n&&u/n!=v/n?DIAG:STEP);
    }
   }
   if(std::abs(measured-cost[terminal])>1e-10*cost[terminal])
    throw std::runtime_error("Reconstructed route cost disagrees with overlay");
  }
  return {cost[terminal],visits,milliseconds(began)};
 }
};

#ifndef FROSTMAPPER_EXTENT_NO_MAIN
int main(int argc,char** argv){
 if(argc<4||argc>5){std::cerr<<"usage: route-extent raster.npy width tile-side [test-count|check]\n";return 2;}
 const bool check=argc==5&&std::string(argv[4])=="check";
 const int n=std::stoi(argv[2]),side=std::stoi(argv[3]),count=argc==5&&!check?std::stoi(argv[4]):12;
 if(n<2||side<2||count<1||count>12)return 2;
 Terrain t(argv[1],n);
 const auto started=Clock::now();
 const Overlay index(t,side);
 std::cout<<"grid="<<n<<" side="<<side<<" portals="<<index.node.size()
  <<" shortcut_bytes="<<index.stored<<" prep_ms="<<milliseconds(started)<<std::endl;
 if(check){
  const auto verify=[&](int sx,int sy,int gx,int gy){
   const auto a=reference(t,sx,sy,gx,gy),b=index.search(sx,sy,gx,gy,true);
   if(std::abs(a.cost-b.cost)>1e-10*std::max(1.0,a.cost))
    throw std::runtime_error("Boundary verification failed");
  };
  const int edge=n-1,boundary=std::min(side,edge),next=std::min(2*side,edge);
  const int examples[][4]={{0,0,0,0},{0,0,1,1},{0,0,edge,edge},
   {edge,1,1,edge},{boundary,boundary,next,next},{boundary-1,boundary-1,boundary,boundary},
   {edge,edge-1,edge-1,edge}};
  for(const auto& e:examples)verify(e[0],e[1],e[2],e[3]);
  std::uint32_t seed=1729;
  const auto draw=[&](){seed=seed*1664525u+1013904223u;return int((seed>>16)%n);};
  for(int i=0;i<36;i++){
   const int sx=draw(),sy=draw(),gx=draw(),gy=draw();
   verify(sx,sy,gx,gy);
  }
  std::cout<<"43 random and boundary queries matched, with unpacking verified."<<std::endl;
  return 0;
 }
 const int pairs[][4]={{10,33,90,66},{33,10,66,90},{16,50,83,50},
  {83,15,15,80},{12,12,84,85},{17,81,89,32},
  {31,42,49,54},{73,27,61,41},{18,75,39,64},
  {56,76,79,85},{27,15,65,34},{78,49,46,74}};
 long long baseTotal=0,indexTotal=0;double perRoute=0,baseMs=0,indexMs=0;
 for(int i=0;i<count;i++){
  const auto& e=pairs[i];
  const int sx=e[0]*(n-1)/100,sy=e[1]*(n-1)/100,gx=e[2]*(n-1)/100,gy=e[3]*(n-1)/100;
  std::cerr<<"Pair "<<i<<": reference search"<<std::endl;
  const auto baseline=reference(t,sx,sy,gx,gy);
  std::cerr<<"Pair "<<i<<": indexed search"<<std::endl;
  const auto indexed=index.search(sx,sy,gx,gy,true);
  if(std::abs(baseline.cost-indexed.cost)>1e-10*baseline.cost)
   throw std::runtime_error("Indexed cost disagrees with A*");
  baseTotal+=baseline.expanded;indexTotal+=indexed.expanded;
  perRoute+=1-double(indexed.expanded)/baseline.expanded;
  baseMs+=baseline.ms;indexMs+=indexed.ms;
  std::cout<<std::setprecision(12)<<"pair="<<i<<" start="<<sx<<","<<sy<<" goal="<<gx<<","<<gy
   <<" base_nodes="<<baseline.expanded<<" index_nodes="<<indexed.expanded
   <<" base_ms="<<baseline.ms<<" index_ms="<<indexed.ms<<" cost="<<indexed.cost<<std::endl;
 }
 std::cout<<"visits_reduction="<<1-double(indexTotal)/baseTotal<<" mean_pair_reduction="<<perRoute/count
  <<" baseline_ms="<<baseMs<<" indexed_ms="<<indexMs<<std::endl;
}

#endif
