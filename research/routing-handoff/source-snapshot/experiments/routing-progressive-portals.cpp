// Progressive summaries on the existing exact shortcut fixture.
#define FROSTMAPPER_RETENTION_NO_MAIN
#include "routing-portal-retention.cpp"

namespace {
constexpr std::array<int,4> states{36,68,132,260};
constexpr std::uint32_t missing=0x7ff00000;
constexpr int levels=states.size();

int pairOffset(int n,int i,int j){
 if(i>j)std::swap(i,j);
 return i*n-i*(i+1)/2+j-i-1;
}

struct Level {
 std::vector<int> boundary,parent;
 std::vector<std::uint32_t> code;
 size_t absolute16=0,delta16=0,extra24=0,extra32=0,absolute24=0,absolute32=0;
};

struct Progressive {
 std::vector<Groups> groups;
 std::vector<std::array<Level,levels>> tiles;
 size_t buildMs=0;

 Progressive(const Compact& index,const char* archive):tiles(index.tiles.size()){
  const auto began=Clock::now();
  for(int n:states)groups.emplace_back(index,n);
  Cache cache(index.tiles,archive,index.t.width,index.side,index.across);
  Compression compressor;
  for(size_t tile=0;tile<tiles.size();tile++){
   const auto& row=cache.get(tile);
   auto& stack=tiles[tile];
   std::array<std::vector<int>,levels> local;
   for(int depth=0;depth<levels;depth++){
    auto& level=stack[depth];
    for(int p:row.compact)level.boundary.push_back(groups[depth].ids[p]);
    auto& b=level.boundary;
    std::sort(b.begin(),b.end());
    b.erase(std::unique(b.begin(),b.end()),b.end());
    level.code.assign(b.size()*(b.size()-1)/2,missing);
    level.parent.assign(b.size(),-1);
    for(size_t k=0;k<row.compact.size();k++){
     const int at=std::lower_bound(b.begin(),b.end(),groups[depth].ids[row.compact[k]])-b.begin();
     local[depth].push_back(at);
     if(depth){
      const int p=local[depth-1][k];
      if(level.parent[at]!=-1&&level.parent[at]!=p)
       throw std::runtime_error("Boundary layouts do not nest");
      level.parent[at]=p;
     }
    }
   }
   auto& top=stack.back();
   const int n=top.boundary.size();
   for(size_t i=0;i<row.compact.size();i++)for(size_t e=row.forward[i];e<row.forward[i+1];e++){
    const int a=local.back()[i],b=local.back()[row.targets[e]];
    if(a==b)continue;
    auto& code=top.code[pairOffset(n,a,b)];
    code=std::min(code,std::uint32_t(bits(row.costs[e])>>32));
   }
   for(int depth=levels-1;depth>0;depth--){
    const auto& fine=stack[depth];
    auto& coarse=stack[depth-1];
    const int count=fine.boundary.size(),parents=coarse.boundary.size();
    for(int i=0;i<count;i++)for(int j=i+1;j<count;j++){
     const int a=fine.parent[i],b=fine.parent[j];
     if(a==b)continue;
     auto& code=coarse.code[pairOffset(parents,a,b)];
     code=std::min(code,fine.code[pairOffset(count,i,j)]);
    }
   }
   for(int depth=0;depth<levels;depth++){
    auto& layer=stack[depth];
    const auto* parent=depth?&stack[depth-1]:nullptr;
    Bytes high,delta,next,last,combined;
    const int count=layer.boundary.size();
    for(int i=0;i<count;i++)for(int j=i+1;j<count;j++){
     const std::uint32_t code=layer.code[pairOffset(count,i,j)];
     const auto word=code>>16;
     const int a=layer.parent[i],b=layer.parent[j];
     const auto predicted=parent&&a!=b?parent->code[pairOffset(parent->boundary.size(),a,b)]>>16:0;
     if(word<predicted)throw std::runtime_error("Child minimum below rounded parent");
     const auto difference=word-predicted;
     high.push_back(word);high.push_back(word>>8);
     delta.push_back(difference);delta.push_back(difference>>8);
     if(predicted+(delta[delta.size()-2]|unsigned(delta.back())<<8)!=word)
      throw std::runtime_error("Spatial delta did not round trip");
     next.push_back(code>>8);
     last.push_back(code);
     if(((word<<16)|(std::uint32_t(next.back())<<8)|last.back())!=code)
      throw std::runtime_error("Precision layers did not round trip");
    }
    const auto packed=[&](const Bytes& data){return 5+std::min(data.size(),compressor.bytes(data));};
    layer.absolute16=packed(high);layer.delta16=packed(delta);
    layer.extra24=packed(next);layer.extra32=packed(last);
    combined=high;combined.insert(combined.end(),next.begin(),next.end());
    layer.absolute24=packed(combined);
    combined.insert(combined.end(),last.begin(),last.end());
    layer.absolute32=packed(combined);
   }
  }
  buildMs=milliseconds(began);
 }
};

struct Disjoint {
 std::vector<int> parent;
 explicit Disjoint(size_t count):parent(count){std::iota(parent.begin(),parent.end(),0);}
 int root(int i){
  while(parent[i]!=i){parent[i]=parent[parent[i]];i=parent[i];}
  return i;
 }
 void join(int a,int b){parent[root(a)]=root(b);}
};

struct ProgressiveOverlay {
 Groups one;
 Graph graph;
 std::vector<std::vector<int>> boundaries;
 size_t arcs=0;
 ProgressiveOverlay(const Compact& index,const Progressive& data,const std::vector<int>& depths,int precision,
                    const std::vector<bool>* omitted=nullptr)
  :one(index,8),boundaries(depths.size()){
  std::fill(one.ids.begin(),one.ids.end(),-1);
  std::array<int,levels> offsets{};
  for(int i=1;i<levels;i++)offsets[i]=offsets[i-1]+data.groups[i-1].count;
  Disjoint ids(offsets.back()+data.groups.back().count);
  // Incident tiles must agree at each original crossing. At a mixed seam the
  // coarser interval joins the finer intervals it contains.
  for(size_t tile=0;tile<depths.size();tile++){
   const int depth=depths[tile];
   for(int node:index.geometry(tile).portals){
    const int p=index.portalId(node),id=offsets[depth]+data.groups[depth].ids[p];
    if(one.ids[p]<0)one.ids[p]=id;
    else ids.join(one.ids[p],id);
   }
  }
  std::vector<int> dense(ids.parent.size(),-1);
  one.count=0;
  for(auto& p:one.ids){
   if(p<0)throw std::runtime_error("Unmapped seam point");
   const int root=ids.root(p);
   if(dense[root]<0)dense[root]=one.count++;
   p=dense[root];
  }
  graph.resize(one.count);
  for(size_t tile=0;tile<depths.size();tile++){
   const int depth=depths[tile];
   const auto& l=data.tiles[tile][depth];
   auto& b=boundaries[tile];
   for(int s:l.boundary){
    const int v=dense[ids.root(offsets[depth]+s)];
    if(v<0)throw std::runtime_error("Unmapped interval");
    b.push_back(v);
   }
   if(omitted&&(*omitted)[tile])continue;
   const int n=b.size();
   const int discard=32-precision;
   for(int i=0;i<n;i++)for(int j=i+1;j<n;j++){
    if(b[i]==b[j])continue;
    const auto code=l.code[pairOffset(n,i,j)];
    if(code==missing)continue;
    const auto truncated=(code>>discard)<<discard;
    const double cost=asDouble(std::uint64_t(truncated)<<32);
    graph[b[i]].push_back({b[j],cost});
    graph[b[j]].push_back({b[i],cost});
    arcs+=2;
   }
  }
 }
};

struct Score {
 std::vector<double> bounds;
 std::array<size_t,3> skipped{},download{};
 size_t visited=0;
};

Score check(const Compact& index,const Topography& topology,const ProgressiveOverlay& overlay,const Attachments& attach,
            const Controls& controls,const std::vector<std::uint32_t>& fine,int id){
 const auto w=waypoints(id,index.t.width);
 const auto upper=controls[id].upper;
 const auto from=distances(overlay.graph,overlay.one,attach.absolute[id][0],upper*1.1000001);
 const auto to=distances(overlay.graph,overlay.one,attach.absolute[id][1],upper*1.1000001);
 const auto weight=index.t.metric.elevation;
 const double zs=attach.endpointHeights[id][0],zg=attach.endpointHeights[id][1];
 const double direct=safe(floorCost(w.start,w.goal,index.t.width,zs,zg,weight));
 Score result;
 result.visited=from.visited+to.visited;
 for(size_t tile=0;tile<fine.size();tile++){
  const auto& g=index.tiles[tile].geometry;
  const auto inside=[&](int x,int y){return g.x0<=x&&x<=g.x1&&g.y0<=y&&y<=g.y1;};
  double bound=topology.through(tile,w,zs,zg,weight,direct);
  if(!inside(w.sx,w.sy)&&!inside(w.gx,w.gy)){
   double a=INF;
   for(int v:overlay.boundaries[tile])a=std::min(a,roundedAdd(from.values[v],to.values[v],false));
   bound=std::max(bound,a);
  }
  result.bounds.push_back(bound);
  if(bound>upper*(1+1e-10)&&std::binary_search(controls[id].touched.begin(),controls[id].touched.end(),tile))
   throw std::runtime_error("Pruned a verified witness tile");
  for(int s=0;s<3;s++)if(bound>upper*(1+.05*s+1e-10)){
   result.skipped[s]++;
   result.download[s]+=fine[tile];
  }
 }
 return result;
}

void print(const std::string& name,int pair,const Score& score,size_t payload,size_t opened,size_t arcs,double ms){
 std::cout<<name<<','<<pair<<','<<payload<<','<<opened<<','<<arcs<<','<<ms<<','<<score.visited;
 for(int i=0;i<3;i++)std::cout<<','<<score.skipped[i]<<','<<score.download[i];
 std::cout<<std::endl;
}
}

// Executes one policy family per run to keep peak working set measurable.
int main(int argc,char** argv){
 try{
  if(argc!=8&&argc!=9)
   throw std::runtime_error("usage: progressive raster n side archive references finepack policy [refinement-percentage]");
  const int n=std::stoi(argv[2]),side=std::stoi(argv[3]);
  Terrain terrain(argv[1],n,true);
  Compact index(terrain,side);index.load(argv[4]);
  if(!index.cellOwner.empty())throw std::runtime_error("Expected regular tiles");
  const auto fine=fineTileBytes(argv[6],index.tiles.size());
  const auto controls=loadControls(argv[5],fine.size());
  const auto prep=Clock::now();
  const Topography geo(index,1,Coverage(index,100,"spread"));
  const Attachments attach(index);
  const Progressive data(index,argv[4]);
  std::cerr<<"tiles="<<fine.size()<<" layer_build_ms="<<data.buildMs<<" prep_ms="<<milliseconds(prep)
           <<" fine_bytes="<<std::accumulate(fine.begin(),fine.end(),size_t(0))<<std::endl;
  std::cout<<"policy,pair,summary_bytes,opened_layers,arcs,wall_ms,nodes,tiles0,bytes0,tiles5,bytes5,tiles10,bytes10"<<std::endl;
  for(int d=0;d<levels;d++){
   Level totals;
   for(const auto& tile:data.tiles){
    const auto& l=tile[d];
    totals.absolute16+=l.absolute16;totals.delta16+=l.delta16;totals.extra24+=l.extra24;
    totals.extra32+=l.extra32;totals.absolute24+=l.absolute24;totals.absolute32+=l.absolute32;
   }
   std::cerr<<"layer,"<<states[d]<<','<<totals.absolute16<<','<<totals.delta16<<','<<totals.extra24
            <<','<<totals.extra32<<','<<totals.absolute24<<','<<totals.absolute32<<std::endl;
  }
  const auto uniform=[&](int depth,int precision){
   const auto built=Clock::now();
   const ProgressiveOverlay graph(index,data,std::vector<int>(fine.size(),depth),precision);
   const std::string name="uniform-"+std::to_string(states[depth])+"-"+std::to_string(precision);
   std::cerr<<"graph_build,"<<name<<','<<milliseconds(built)<<std::endl;
   size_t bytes=0;
   for(const auto& tile:data.tiles)bytes+=8+tile[depth].absolute16+
    (precision>=24?tile[depth].extra24:0)+(precision==32?tile[depth].extra32:0);
   for(int p=0;p<12;p++){
    const auto start=Clock::now();
    const auto score=check(index,geo,graph,attach,controls,fine,p);
    print(name,p,score,bytes,0,graph.arcs,milliseconds(start));
   }
  };
  const std::string mode=argv[7];
  if(mode=="uniform"){
   for(int depth=0;depth<levels;depth++)for(int width:{16,24,32})uniform(depth,width);
  }else if(mode=="adaptive"||mode=="adaptive-pruned"||mode=="adaptive-jump"||mode=="adaptive-near"){
   const bool near=mode=="adaptive-near";
   const bool jump=mode=="adaptive-jump"||near;
   const bool prune=mode!="adaptive";
   constexpr int base=1;
   std::vector<int> budgets{10,25,50,100};
   if(argc==9){
    const int budget=std::stoi(argv[8]);
    if(budget<1||budget>100)throw std::runtime_error("Refinement percentage outside 1–100");
    budgets={budget};
   }
   std::vector<std::array<std::set<int>,levels>> touched(budgets.size());
   const auto initial=std::vector<int>(fine.size(),base);
   const ProgressiveOverlay first(index,data,initial,16);
   size_t baseBytes=0;
   for(const auto& tile:data.tiles)baseBytes+=8+tile[base].absolute16;
   for(int p=0;p<12;p++){
    auto start=Clock::now();
    const auto firstScore=check(index,geo,first,attach,controls,fine,p);
    const double firstMs=milliseconds(start);
    print("base-68",p,firstScore,baseBytes,0,first.arcs,firstMs);
    for(size_t option=0;option<budgets.size();option++){
     const int budget=budgets[option];
     auto depths=initial;
     std::vector<bool> omitted(fine.size());
     size_t bytes=baseBytes,opened=0;
     double ms=firstMs;
     Score last=firstScore;
     size_t arcs=first.arcs;
     for(int depth=jump?levels-1:base+1;depth<levels;depth++){
      start=Clock::now();
      std::vector<int> eligible;
      for(size_t i=0;i<fine.size();i++){
       const bool certified=last.bounds[i]>controls[p].upper*(1.10+1e-10);
       if(prune&&certified)omitted[i]=true;
       if(depths[i]==(jump?base:depth-1)&&!certified)eligible.push_back(i);
      }
      const size_t take=std::min(eligible.size(),(fine.size()*budget+50)/100);
      std::sort(eligible.begin(),eligible.end(),[&](int i,int j){
       if(near&&last.bounds[i]!=last.bounds[j])return last.bounds[i]>last.bounds[j];
       return std::tie(last.bounds[i],i)<std::tie(last.bounds[j],j);
      });
      for(size_t k=0;k<take;k++){
       const int tile=eligible[k];
       depths[tile]=depth;
       const auto& layer=data.tiles[tile][depth];
       bytes+=jump?layer.absolute16:layer.delta16;
       touched[option][depth].insert(tile);
       opened++;
      }
      const std::string policy=mode+"-"+std::to_string(budget)+"-"+std::to_string(states[depth]);
      if(!take){
       print(policy,p,last,bytes,opened,arcs,ms);
       continue;
      }
      const ProgressiveOverlay next(index,data,depths,16,prune?&omitted:nullptr);
      auto score=check(index,geo,next,attach,controls,fine,p);
      for(size_t i=0;i<fine.size();i++){
       if(score.bounds[i]+std::abs(last.bounds[i])*1e-10<last.bounds[i])
        throw std::runtime_error("Spatial refinement weakened a lower bound");
      }
      last=std::move(score);
      arcs=next.arcs;
      ms+=milliseconds(start);
      print(policy,p,last,bytes,opened,arcs,ms);
     }
    }
   }
   for(size_t option=0;option<budgets.size();option++){
    size_t bytes=baseBytes;
    for(int depth=base+1;depth<levels;depth++)for(int tile:touched[option][depth]){
     const auto& layer=data.tiles[tile][depth];
     bytes+=jump?layer.absolute16:layer.delta16;
    }
    std::cerr<<"session_cache,"<<mode<<','<<budgets[option]<<','<<bytes;
    for(int depth=base+1;depth<levels;depth++)std::cerr<<','<<touched[option][depth].size();
    std::cerr<<std::endl;
   }
  }else throw std::runtime_error("Unknown progressive policy");
  struct rusage usage{};getrusage(RUSAGE_SELF,&usage);
  std::cerr<<"peak_rss_kib="<<usage.ru_maxrss<<std::endl;
 }catch(const std::exception& error){std::cerr<<error.what()<<std::endl;return 2;}
}
