// The benchmark's winters: SAMPLE (four chunks × three winters, for the codec
// comparison) and CHUNK (one chunk's 20 cohort winters, for the GPU statistics).
export const SAMPLE=[[1,9,'Sunnmøre'],[3,12,'Oslo'],[8,3,'Finnmark'],[3,9,'Røros']].flatMap(([cx,cy,name])=>[2018,2020,2023].map(year=>[cx,cy,name,year]))
export const CHUNK=Array.from({length:20},(_,i)=>[1,9,'Sunnmøre',2006+i])
