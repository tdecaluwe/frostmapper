const node=(tag,text,className)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(className)e.className=className;return e}
const money=n=>Number.isFinite(n)?`NOK ${Math.round(n).toLocaleString()}`:null
export class PropertyPanel{
 constructor({onClose,onSnow,onParcel}){
  this.onSnow=onSnow;this.root=node('section',undefined,'property-panel');this.root.hidden=true;this.root.setAttribute('aria-label','Property listing details')
  const header=node('div',undefined,'property-panel-header');this.title=node('h2');const close=node('button','×');close.type='button';close.setAttribute('aria-label','Close property listing');close.onclick=onClose;header.append(this.title,close)
  this.choices=node('select');this.choices.setAttribute('aria-label','Listings at this point');this.image=node('img');this.image.width=240;this.image.alt='Property preview';this.description=node('p');this.facts=node('dl');this.snow=node('p');this.snow.setAttribute('role','status')
  this.check=node('button','Show snow layer');this.check.type='button';this.check.onclick=onSnow
  this.excerpt=node('blockquote');this.link=node('a','Open listing');this.link.target='_blank';this.link.rel='noopener noreferrer'
  this.parcel=node('button','Inspect parcel');this.parcel.type='button';this.parcel.onclick=onParcel
  this.translate=node('a','Translate original listing');this.translate.target='_blank';this.translate.rel='noopener noreferrer'
  const actions=node('div',undefined,'property-panel-actions');actions.append(this.link,this.parcel,this.check,this.translate)
  this.note=node('small');this.root.append(header,this.choices,this.image,this.description,this.facts,this.snow,this.excerpt,actions,this.note);document.body.append(this.root)
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!this.root.hidden)onClose()})
 }
 show(feature,choices,onChoose,snow,depth){
  this.feature=feature;const p=feature.properties;this.root.hidden=false;this.title.textContent=p.title||p.address
  this.choices.replaceChildren(...choices.map(f=>{const o=node('option',f.properties.address||f.properties.title);o.value=f.id;return o}));this.choices.value=feature.id;this.choices.hidden=choices.length<2;this.choices.onchange=()=>onChoose(this.choices.value)
  const image=p.preview?.dataUrl;this.image.hidden=!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image??'');if(!this.image.hidden)this.image.src=image;else this.image.removeAttribute('src')
  this.description.textContent=p.description||'';this.facts.replaceChildren()
  for(const [label,value] of [['Address',p.address],['Location',p.locationSource==='finn-detail'?'From FINN detail page':p.locationSource==='finn-search'?'From FINN search':p.locationSource==='kartverket-address'?'Estimated · official address':p.locationSource==='kartverket-parcel'?'Estimated · registered main parcel':null],['Plot',Number.isFinite(p.plotAreaM2)?`${(p.plotAreaM2/10000).toLocaleString(undefined,{maximumFractionDigits:2})} ha${p.plotMayBeShared?' · may be shared':''}`:null],['Registry boundary quality',({Grønt:'Green',Gult:'Yellow',Rødt:'Red'})[p.locationEvidence?.boundaryQuality]??p.locationEvidence?.boundaryQuality],['Property type',p.propertyType],['Asking price',money(p.askingPriceNok)],['Total price',money(p.totalPriceNok)],['Floor area',p.livingAreaM2?`${p.livingAreaM2} m²`:null],['Built',p.builtYear],['Ownership',p.ownershipType],['Broker',p.broker],['Facilities',p.facilities?.join(' · ')],['Cadastral IDs',p.cadastres?.map(c=>`${c.municipalityNumber}: ${c.landNumber}/${c.titleNumber}${c.sectionNumber?`/${c.sectionNumber}`:''}`).join(', ')]])if(value!==null&&value!==undefined&&value!=='')this.facts.append(node('dt',label),node('dd',String(value)))
  this.excerpt.textContent=p.originalExcerpt||'';this.excerpt.hidden=!p.originalExcerpt;this.link.textContent=`Open on ${p.source==='finn'?'FINN':p.source}`
  const url=new URL(p.url);this.link.href=url.protocol==='https:'?url.href:'#'
  this.parcel.hidden=Boolean(p.isAbroad)
  this.translate.href=`https://translate.google.com/translate?sl=auto&tl=en&u=${encodeURIComponent(this.link.href)}`
  this.note.textContent=`English summary from advertised facts. ${p.detailFetchedAt?`Details checked ${new Date(p.detailFetchedAt).toLocaleDateString()}.`:'Detailed enrichment pending.'} Coordinates may be approximate; snow is sampled from loaded snow-layer pixels.${p.locationNote?` ${p.locationNote}`:''}`
  this.updateSnow(snow,depth)
 }
 updateSnow(record,depth){
  this.snow.textContent=Number.isFinite(record?.days)?`${depth?`≥ ${depth}`:'> 0'} cm: ${record.days.toFixed(1)} days · ${(record.resolution/1000).toLocaleString()} km tile pixel · separate 95% endpoints using up to 20 winters`:'No loaded snow-season pixel at this location yet.'
  this.check.hidden=Boolean(record)
 }
 hide(){this.root.hidden=true;this.feature=null}
}
