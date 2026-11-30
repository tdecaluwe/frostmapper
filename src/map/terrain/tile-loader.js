import TileState from 'ol/TileState.js'

export class TerrainTiles {
 constructor(url,onError){this.url=url;this.next=0;this.pending=new Map();this.onError=onError}
 load(tile){
  if(!this.worker){
   try{
    this.worker=new Worker(this.url,{type:'module'})
    this.worker.onmessage=({data})=>{
     const tile=this.pending.get(data.id);this.pending.delete(data.id)
     if(!tile)return
     if(data.error){tile.setState(TileState.ERROR);this.onError(data.error);return}
     const image=tile.getImage(),url=URL.createObjectURL(data.blob)
     const clean=()=>{URL.revokeObjectURL(url);image.removeEventListener('load',clean);image.removeEventListener('error',clean)}
     image.addEventListener('load',clean);image.addEventListener('error',clean);image.src=url
    }
    this.worker.onerror=()=>{
     for(const tile of this.pending.values())tile.setState(TileState.ERROR)
     this.pending.clear();this.worker.terminate();this.worker=null
     this.onError('Terrain worker unavailable')
    }
   }catch(error){tile.setState(TileState.ERROR);this.onError(error.message);return}
  }
  const [z,x,y]=tile.getTileCoord(),id=++this.next
  this.pending.set(id,tile);this.worker.postMessage({id,z,x,y})
 }
}
