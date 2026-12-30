import {randomUUID,createHmac} from 'node:crypto';
import {amount,getJSON} from './clip.js';

export const offers = new Map([
  ['Estudiantes · 3 meses',1899],['Estudiantes · 6 meses',3199],['Estudiantes · 12 meses',5499],
  ['Pro · 1 mes',1199],['Pro · 3 meses',2999],['Pro · 6 meses',4999],['Pro · 12 meses',8999]
]);
const hour=3600000, close=Date.parse('2027-01-01T06:00:00Z');
const endpoint='https://api.payclip.com/v2/checkout';
const site='https://www.elfreddca.com';
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const emailPattern=/^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,24}$/;
export function validEmail(s){
  return typeof s==='string' && s.length<=254 && emailPattern.test(s) && !s.includes('..') && !s.includes('.@');
}
function addressKey(s){
  const [local,domain]=s.split('@');
  return ['gmail.com','googlemail.com'].includes(domain)?local.split('+')[0].replaceAll('.','')+'@gmail.com':s;
}
export function validURL(url,id){
  return uuid.test(id) && ['https://pago.clip.mx/'+id,'https://pago.clip.mx/v2/'+id,'https://pago.clip.mx/v3/'+id].includes(url);
}
export function checkout(env=process.env,read=getJSON){
  const headers={Authorization:'Basic '+Buffer.from(env.CLIP_API_KEY.trim()+':'+env.CLIP_API_SECRET.trim()).toString('base64'),
    'Content-Type':'application/json',Accept:'application/json'};
  return {
    create:plan=>read(endpoint,{method:'POST',headers,body:JSON.stringify({
      amount:offers.get(plan),currency:'MXN',purchase_description:'Coaching '+plan.replace(' · ',' '),
      webhook_url:site+'/api/clip/webhook',custom_payment_options:{payment_method_types:['credit','debit']}
    })}),
    status:id=>{if(!uuid.test(id))throw Error('reference');return read(endpoint+'/'+id,{headers});}
  };
}
export function fingerprint(ip,secret){
  return createHmac('sha256',secret).update('cart-ip:'+ip).digest('hex').slice(0,24);
}
function available(plan,caps){
  const [limit,sold]=caps[plan.startsWith('Pro')?1:0]||[];
  return Number.isSafeInteger(limit)&&Number.isSafeInteger(sold)&&sold>=0&&limit>sold;
}
export function validInput({plan,email,consent,start,price}){
  return consent===true && validEmail(email) && offers.has(plan) && offers.get(plan)===price &&
    (start==='ahora'||/^2027-01-(0[1-9]|[12]\d|3[01])$/.test(start));
}
const put=(google,i,col,values)=>google.write([{range:'Carritos!'+col+(i+6),values:[values]}]);
export async function cart(google,clip,data,source,now=Date.now()){
  return google.locked(async()=>{
    const [[[mode]],rows,caps]=await google.read(['Carritos!B2','Carritos!A6:M2005','Resumen!C24:D25']);
    const test=mode==='Prueba';
    if(!test&&mode!=='Activo')return {action:'pause'};
    if(data.action==='create'){
      if(!validInput(data))return {action:'invalid'};
      const {plan,email,start,price}=data;
      if(test!==email.endsWith('.invalid')||(!test&&/@example\.(org|net|com)$/.test(email)))return {action:'invalid'};
      if(!available(plan,caps)|| (start!=='ahora'&&now+4*hour>=close))return {action:'pause'};
      const recent=rows.filter(r=>now-Date.parse(r[0])<24*hour);
      if(rows.length>=2000||recent.length>=40||recent.filter(r=>r[11]===source).length>=5||
        rows.some(r=>r[1]&&addressKey(r[1])===addressKey(email)&&now-Date.parse(r[0])<7*24*hour))return {action:'pause'};
      const link=await clip.create(plan);
      const id=link.payment_request_id;
      const x=uuid.test(id)?await clip.status(id):{};
      const url=link.payment_request_url||x.payment_request_url;
      const checks={ref:uuid.test(id)&&x.payment_request_id===id,url:validURL(url,id),
        created:x.status==='CHECKOUT_CREATED',price:amount(x.amount)===price,mxn:x.currency==='MXN'};
      if(!Object.values(checks).every(Boolean)){
        console.error('cart-checks',checks);
        throw Error('checkout-shape');
      }
      await put(google,rows.length,'A',[new Date(now).toISOString(),email,plan,price,start,'Pendiente','','','',
        id,url,source,randomUUID()]);
      return {action:'open',url};
    }
    const i=rows.findIndex(r=>r[12]===data.key);
    if(i<0||!uuid.test(data.key))return {action:'skip'};
    const [created,email,plan,price,start,state,sent,,checked,id,url]=rows[i];
    if(!validEmail(email)||test!==email.endsWith('.invalid')||!validURL(url,id))return {action:'skip'};
    const age=now-Date.parse(created);
    if(!Number.isFinite(age)||age<0)return {action:'skip'};
    if(data.action==='confirm'&&state==='Reservado'&&!sent&&!test){
      await put(google,i,'F',['Enviado',new Date(now).toISOString()]);
      return {action:'confirmed'};
    }
    if(data.action!=='check'||!['Pendiente','Enviado','Reservado','Sin envío'].includes(state))return {action:'skip'};
    const when=new Date(now).toISOString();
    if(!test && (age<3*hour || (checked && now-Date.parse(checked)<10*60000)))return {action:'skip'};
    const x=await clip.status(id);
    if(x.payment_request_id!==id||amount(x.amount)!==price||x.currency!=='MXN')throw Error('mismatch');
    const save=async(next,paid='')=>{
      await put(google,i,'F',[next,sent||'',paid,when]);
      return {action:'skip'};
    };
    if(x.status==='CHECKOUT_COMPLETED'){
      if(!x.receipt_no)throw Error('no-receipt');
      const paidAt=Date.parse(x.modified_at);
      const unclear=sent && (!Number.isFinite(paidAt)||paidAt<=Date.parse(sent));
      return save(unclear?'Pagado · revisar hora':'Pagado',Number.isFinite(paidAt)?new Date(paidAt).toISOString():when);
    }
    if(['CHECKOUT_EXPIRED','CHECKOUT_CANCELLED'].includes(x.status))return save('Cerrado');
    if(!['CHECKOUT_CREATED','CHECKOUT_PENDING'].includes(x.status))throw Error('unknown');
    if(state!=='Pendiente'||sent)return save(state);
    if(age>30*hour||!available(plan,caps)||offers.get(plan)!==price||
      (start!=='ahora'&&now+hour>=close))return save('Sin envío');
    const localHour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'America/Monterrey',hour:'2-digit',hourCycle:'h23'}).format(now));
    if(x.status!=='CHECKOUT_CREATED'||(!test&&(localHour<9||localHour>=20)))return save(state);
    // Claim before handing the message to the mailer. Ambiguous sends are never retried.
    await save(test?'Simulado':'Reservado');
    return {action:test?'simulate':'send',email,plan,price,start,url};
  });
}
