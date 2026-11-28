export const hectaresFromSlider=value=>10**(Number(value)/100)
export function snowDecision(snow,minimumDays){
 if(minimumDays<=0)return true
 if(Number.isFinite(snow?.days))return snow.days+1e-6>=minimumDays
 return null
}
export function filterProperty(p,{minimumHa=1,minimumDays=0,includeUnknown=false}={},snow){
 if(!Number.isFinite(p.plotAreaM2)||p.plotAreaM2+1e-6<minimumHa*10000)return false
 return snowDecision(snow,minimumDays)??includeUnknown
}
