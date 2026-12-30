import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {cart,validInput,validURL,checkout,offers} from '../lib/cart.js';
import handler from '../api/clip/carrito.js';
const id='f9ce3f96-647e-4018-8c8f-745d824f7393';
const url='https://pago.clip.mx/v3/'+id;
const input={action:'create',consent:true,plan:'Pro · 1 mes',start:'ahora',price:1199,email:'user@domain.mx'};
const now=Date.parse('2026-12-30T15:00:00Z'),h=3600000;
function setup(mode='Activo'){
 const rows=[],caps=[[20,0],[10,0]];
 const google={locked:fn=>fn(),read:async()=>[[[mode]],rows,caps],write:async([{range,values}])=>{
   const [,col,n]=range.match(/!([A-Z])(\d+)/);
   const r=rows[n-6]??=[]; values[0].forEach((v,i)=>r[col.charCodeAt(0)-65+i]=v);
 }};
 const x={payment_request_id:id,payment_request_url:url,status:'CHECKOUT_CREATED',amount:1199,currency:'MXN'};
 const clip={create:async()=>x,status:async()=>x};
 const run=(data=input,age=0)=>cart(google,clip,data,'source',now+age*h);
 const check=(age=3,action='check')=>run({action,key:rows[0][12]},age);
 return {rows,caps,run,x,check};
}
test('current prices, consent and email are validated on the server',()=>{
 const page=readFileSync('index.html','utf8');
 for(const [plan,price] of offers){
  assert.ok(page.split('data-km-plan="'+plan+'"')[0].slice(-440).includes('$'+price.toLocaleString('en-US')));
 }
 for(const d of [{email:'a@b.mx,c@d.mx'},{email:'=a@x.com'},{consent:false},{price:1},{plan:'PDF'},{start:'2027-01-32'}])
  assert.equal(validInput({...input,...d}),false);
 assert.equal(validURL(url+'?redirect=bad',id),false);
});
test('no identifying information is sent to Clip by the cart',async()=>{
 await checkout({CLIP_API_KEY:'demo',CLIP_API_SECRET:'demo'},async(u,opt)=>{
  assert.equal(u,'https://api.payclip.com/v2/checkout');
  assert.equal(JSON.parse(opt.body).amount,1199);
  assert.equal(opt.body.includes('@'),false);
 }).create(input.plan);
});
test('send once within hours, confirm only after reservation and reconcile',async()=>{
 const {run,check,x,rows}=setup();
 assert.deepEqual(await run(),{action:'open',url});
 assert.equal((await run()).action,'pause');
 assert.equal((await check(1)).action,'skip');
 assert.equal((await check(3,'confirm')).action,'skip');
 assert.equal((await check()).action,'send');
 assert.equal((await check(3.5)).action,'skip');
 assert.equal((await check(3.5,'confirm')).action,'confirmed');
 assert.equal((await check(4)).action,'skip');
 x.status='CHECKOUT_COMPLETED';x.receipt_no='abc123';x.modified_at=new Date(now+5*h).toISOString();
 assert.equal((await check(6)).action,'skip');
 assert.equal(rows[0][5],'Pagado');assert.ok(rows[0][6]&&rows[0][7]);
});
test('no sending on completed, uncertain, cancelled, old, unavailable or unverified orders',async()=>{
 for(const status of ['CHECKOUT_COMPLETED','CHECKOUT_PENDING','CHECKOUT_CANCELLED','CHECKOUT_EXPIRED']){
  const {run,check,x}=setup();await run();x.status=status;x.receipt_no='abc123';
  assert.equal((await check()).action,'skip');
 }
 const {run,check,x,caps}=setup();await run();
 assert.equal((await check(13)).action,'skip');
 x.amount=1;await assert.rejects(check(24));x.amount=1199;
 caps[1][1]=10;assert.equal((await check(25)).action,'skip');
 const old=setup();await old.run();assert.equal((await old.check(31)).action,'skip');
});
test('trial can never send, and paused mode never creates a link',async()=>{
 const demo=setup('Prueba');
 assert.equal((await demo.run()).action,'invalid');
 await demo.run({...input,email:'demo@prueba.invalid'});
 assert.equal((await demo.check(0)).action,'simulate');
 assert.equal((await setup('Pausado').run()).action,'pause');
 assert.equal((await setup().run({...input,start:'2027-01-02'},37)).action,'pause');
});
test('unsupported methods and foreign origins cannot enroll',async()=>{
 for(const method of ['GET','POST']){
 const r={status(s){this.code=s;return this;},end(){},setHeader(){}};
 await handler({method,headers:{origin:'https://invalid.example','content-type':'application/json'},body:input},r);
 assert.equal(r.code,method==='GET'?405:400);
 }
});
test('no attribution if an earlier payment appears late or lacks a date',async()=>{
 const {run,check,x,rows}=setup();
 await run();await check(3);await check(3,'confirm');
 x.status='CHECKOUT_COMPLETED';x.receipt_no='abc123';x.modified_at=new Date(now+2*h).toISOString();
 await check(7);assert.equal(rows[0][5],'Pagado · revisar hora');
});
test('a paid cart before the reminder stays out of follow-up',async()=>{
 const {run,check,x,rows}=setup();await run();
 x.status='CHECKOUT_COMPLETED';x.receipt_no='abc123';
 assert.equal((await check(3)).action,'skip');assert.equal(rows[0][5],'Pagado');assert.equal(rows[0][6],'');
});
test('no link is issued if Clip returns an unexpected price or URL',async()=>{
 for(const change of [{amount:1},{currency:'USD'},{payment_request_url:'https://example.org/'+id}]){
  const {run,x,rows}=setup();Object.assign(x,change);
  await assert.rejects(run(),/checkout-shape/);assert.equal(rows.length,0);
 }
});
