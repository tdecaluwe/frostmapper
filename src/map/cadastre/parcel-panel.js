const node=(tag,text)=>{const e=document.createElement(tag);if(text)e.textContent=text;return e}
/** Compact selection sheet; all remote attributes are rendered as text. */
export class ParcelPanel{
 constructor(onClose){
  this.root=node('section');this.root.className='parcel-panel';this.root.hidden=true;this.root.setAttribute('aria-label','Parcel details')
  const header=node('div');header.className='parcel-panel-header';this.title=node('h2','Parcel')
  const close=node('button','×');close.type='button';close.setAttribute('aria-label','Close parcel details');close.addEventListener('click',onClose);header.append(this.title,close)
  this.status=node('p');this.status.setAttribute('role','status');this.details=node('dl');this.choices=node('select');this.choices.setAttribute('aria-label','Parcels at this position');this.choices.hidden=true
  const credit=node('small','© Kartverket · Matrikkelen · CC BY 4.0');this.root.append(header,this.choices,this.status,this.details,credit);document.body.append(this.root)
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!this.root.hidden)onClose()})
 }
 message(text){this.root.hidden=false;this.title.textContent='Parcel';this.status.textContent=text;this.details.replaceChildren();this.choices.hidden=true}
 show(details,features,onChoose,index=0){
  this.root.hidden=false;this.title.textContent=details.number;this.status.textContent=details.disputed?'Registered boundary dispute':''
  this.details.replaceChildren()
  for(const [label,value] of [['Municipality',details.municipality],['Name',details.names],['Registered area',details.area===null?null:`${details.area.toLocaleString(undefined,{maximumFractionDigits:1})} m²`],['Boundary quality',details.quality],['Parcel ID',details.id]])if(value){this.details.append(node('dt',label),node('dd',String(value)))}
  this.choices.replaceChildren(...features.map((f,i)=>{const option=node('option',f.get('matrikkelnummerTekst')||`Parcel ${i+1}`);option.value=String(i);return option}));this.choices.value=String(index);this.choices.hidden=features.length<2;this.choices.onchange=()=>onChoose(Number(this.choices.value))
 }
 hide(){this.root.hidden=true}
}
