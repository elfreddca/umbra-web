// This module only uses authenticated GETs. No card data or API responses go to logs.
const host = 'https://api-gw.payclip.com/payments';
const receiptPattern = /^[a-zA-Z0-9_-]{3,80}$/;
const checkoutPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const day = 86400000;

export function clipAvailable(env=process.env) {
  return Boolean(env.CLIP_API_KEY?.trim() && env.CLIP_API_SECRET?.trim());
}

export function notice(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (body.origin==='checkout-api' && typeof body.id==='string' && checkoutPattern.test(body.id)) return {checkout: body.id};
  // Manual payment links use global Postback. Ignore unverified buyer, amount and status fields.
  const receipt = body.receipt_no ?? body.item?.receipt_no ?? body.data?.receipt_no ?? body.payment?.receipt_no;
  if (typeof receipt==='string' && receiptPattern.test(receipt)) return {receipt};
  if (body.meta?.item_type==='payment_declined' || body.status_description==='Cancelled' ||
      body.payment_request_detail?.status_description==='Cancelled') return {noSale:true};
  return null;
}
export async function getJSON(url, opts={}) {
  const r = await fetch(url,{...opts,redirect:'error',signal:AbortSignal.timeout(12000)});
  if (!r.ok) throw new Error('upstream-'+r.status);
  return r.json();
}

export function clipClient(env=process.env, read=getJSON) {
  if (!clipAvailable(env)) throw new Error('clip-disabled');
  const basic=Buffer.from(env.CLIP_API_KEY.trim()+':'+env.CLIP_API_SECRET.trim()).toString('base64');
  const get=url=>read(url, {headers:{Authorization:'Basic '+basic,Accept:'application/json','Content-Type':'application/json'}});
  async function payment(event) {
    let {receipt,checkout}=event;
    if (checkout) {
      if (!checkoutPattern.test(checkout)) throw new Error('checkout-id');
      const x=await get('https://api.payclip.com/v2/checkout/'+checkout);
      if (x.status!=='CHECKOUT_COMPLETED') return null;
      receipt=x.receipt_no;
    }
    if (typeof receipt!=='string' || !receiptPattern.test(receipt)) throw new Error('receipt-id');
    const {item}=await get(host+'/receipt-no/'+receipt);
    if (!item || item.receipt_no!==receipt) throw new Error('receipt-mismatch');
    return item;
  }
  async function history(now=Date.now()) {
    const entries=new Map();
    // Inclusive boundaries overlap by one instant. Never issue a window longer than 720 h.
    for(let from=now-90*day;from<now;from+=30*day){
      const q=new URLSearchParams({from:new Date(from).toISOString(),to:new Date(Math.min(from+30*day,now)).toISOString(),limit:'100'});
      const seen=new Set();
      while(true) {
        const page=await get(host+'?'+q);
        if (!Array.isArray(page.items)) throw new Error('clip-list-shape');
        for (const item of page.items) {
          if(typeof item.receipt_no!=='string'||!receiptPattern.test(item.receipt_no)) throw new Error('receipt-missing');
          addVerified(entries,item);
        }
        const cursor=page.meta?.pagination_token;
        if(!cursor) break;
        if(seen.has(cursor)||seen.size>=100) throw new Error('clip-pagination');
        seen.add(cursor);q.set('pagination_token',cursor);
      }
    }
    return [...entries.values()];
  }
  return {payment,history};
}

export function localSerial(date){
  const when=new Date(date);
  if (!Number.isFinite(+when)) throw new Error('invalid-date');
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Monterrey',hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}).formatToParts(when);
  const p=Object.fromEntries(parts.map(x=>[x.type,Number(x.value)]));
  return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second)/day + 25569;
}

export const cents = n=> Math.round(n*100);
export function amount(n){
  if(!['number','string'].includes(typeof n) || !/^\d+(?:\.\d{1,2}0*)?$/.test(String(n).trim())) return null;
  return Number.isSafeInteger(cents(+n)) ? cents(+n)/100 : null;
}
export function addVerified(entries,item) {
  const old=entries.get(item.receipt_no);
  const status=x=>String(x.status).toLowerCase().replace(/^approved$/,'paid').replace(/^canceled$/,'cancelled');
  if (old && (old.currency!==item.currency || amount(old.total??old.amount)!==amount(item.total??item.amount) ||
    status(old)!==status(item) || amount(old.amount_refunded??0)!==amount(item.amount_refunded??0))) {
    throw new Error('receipt-conflict');
  }
  entries.set(item.receipt_no,item);
}
export function safeText(value) {
  return String(value??'').replace(/[\r\n\t]+/g,' ').replace(/\b(?:\d[ -]?){13,19}\b/g,'[oculto]').replace(/[^\s@]+@[^\s@]+/g,'[correo]').slice(0,125);
}
export function planOf(item) {
  for (const id of [item.payment_request_id,item.payment_link_id]){
    if ([
      '9205b8d7-187d-4043-97fa-f0623cecc283',
      '2609baa6-5af3-436c-9dab-bfbc77cc7f8f',
      '9e113427-b2ca-4695-ac2b-eaed947fd93b',
      'ba7c40e4-19f4-4afe-975a-9473ec22a774' // Previous 6-month link, kept for reconciliation.
    ].includes(id))return 'Estudiantes';
    if (['24553b61-e7d2-4e30-814f-9fb173fac1e4','e52eb42e-6fb8-42f2-94c9-79c9cb21abdc','60203e0d-c806-42c9-bb7e-191015b90825','0ee79e9c-ca3a-4ab2-bb9c-e1c49641d6e9'].includes(id))return 'Pro';
  }
  const description=[item.merchant_invoice,item.purchase_description,item.concept].filter(Boolean).join(' ');
  if (/\bestudiantes?\b/i.test(description)) return 'Estudiantes';
  if (/^(?:pro\b)|\b(?:paquete|plan|coaching|kurogane)\s+pro\b/i.test(description.trim())) return 'Pro';
  return '';
}
