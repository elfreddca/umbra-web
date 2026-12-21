import test from 'node:test';
import assert from 'node:assert/strict';
import {notice,clipClient,amount,planOf,localSerial} from '../lib/clip.js';
import webhook from '../api/clip/webhook.js';
import conciliar from '../api/clip/conciliar.js';
import cupos from '../api/clip/cupos.js';

const env={CLIP_API_KEY:'local-test',CLIP_API_SECRET:'simulated'};
const paid={receipt_no:'RcptA1',total:1899,currency:'MXN',created_at:'2026-12-14T01:00:00.000Z',status:'Paid',merchant_invoice:'Plan Estudiantes'};
const uuid='9205b8d7-187d-4043-97fa-f0623cecc283';
test('Only receipt or checkout references can trigger payment verification', async()=>{
  for(const bad of [null,{},[],{id:uuid},{receipt_no:'../secrets'},{receipt_no:['aaa']},{receipt_no:'A?b'}])assert.equal(notice(bad),null);
  assert.deepEqual(notice({item:{receipt_no:paid.receipt_no},status:'Paid',total:1}),{receipt:paid.receipt_no});
  const event=notice({origin:'checkout-api',id:uuid});
  const calls=[];
  const clip=clipClient(env,async (url,opts)=>{
    assert.equal(opts.headers.Authorization,'Basic '+Buffer.from('local-test:simulated').toString('base64'));
    calls.push(url);
    return calls.length===1?{status:'CHECKOUT_COMPLETED',receipt_no:paid.receipt_no}:{item:paid};
  });
  assert.deepEqual(await clip.payment(event),paid);
  assert.deepEqual(calls,['https://api.payclip.com/v2/checkout/'+uuid,'https://api-gw.payclip.com/payments/receipt-no/RcptA1']);
  await assert.rejects(clip.payment({receipt:'RcptA2'}),/receipt-mismatch/);
  await assert.rejects(clip.payment({receipt:'../../'}),/receipt-id/);
  assert.equal(await clipClient(env,async()=>({status:'CHECKOUT_PENDING'})).payment(event),null);
});
test('90 days in 720-hour windows, pagination, duplicate boundaries and conflict checks',async()=>{
  const queries=[], day=86400000, now=Date.parse('2026-12-14T01:34:56Z');
  const history=clipClient(env,async url=>{
    const u=new URL(url);assert.equal(u.origin+u.pathname,'https://api-gw.payclip.com/payments');
    queries.push(u.searchParams);
    return {items:[paid,{...paid,receipt_no:'Batch'+queries.length}],meta:queries.length===1?{pagination_token:'a+&b'}:{}};
  });
  assert.equal((await history.history(now)).length,5);
  assert.equal(queries.length,4);
  assert.equal(queries[1].get('pagination_token'),'a+&b');
  assert.equal(Date.parse(queries[0].get('from')),now-90*day);
  assert.equal(Date.parse(queries.at(-1).get('to')),now);
  for(const q of queries)assert.equal(Date.parse(q.get('to'))-Date.parse(q.get('from')),30*day);
  await assert.rejects(clipClient(env,async()=>({items:[paid,{...paid,total:42}]})).history(now),/receipt-conflict/);
  await assert.rejects(clipClient(env,async()=>({items:[{...paid,status:'Refunded'},paid]})).history(now),/receipt-conflict/);
  await assert.rejects(clipClient(env,async()=>({items:[paid],meta:{pagination_token:'repeat'}})).history(now),/clip-pagination/);
});
test('Recognize current student links and the previous six-month link',()=>{
  for (const id of [uuid,'2609baa6-5af3-436c-9dab-bfbc77cc7f8f','9e113427-b2ca-4695-ac2b-eaed947fd93b','ba7c40e4-19f4-4afe-975a-9473ec22a774']) {
    assert.equal(planOf({payment_link_id:id}),'Estudiantes');
    assert.equal(planOf({payment_request_id:id}),'Estudiantes');
  }
  assert.equal(planOf({total:3199}),'');
  assert.equal(planOf({total:5499}),'');
});
test('No package from price alone. Validate pesos and local dates',()=>{
  assert.equal(planOf({total:1899}),'');
  assert.equal(planOf({payment_request_id:'unknown',payment_link_id:uuid}),'Estudiantes');
  assert.equal(planOf({merchant_invoice:'MacBook Pro'}),'');
  assert.equal(planOf({concept:'Plan Pro 3 meses'}),'Pro');
  for(const n of [null,[],[15],true,Infinity,1e308,'1.234',-1,'']) assert.equal(amount(n),null);
  assert.equal(amount('1899.00'),1899);
  assert.equal(localSerial('2027-01-01T06:00:00Z'),Date.UTC(2027,0,1)/86400000+25569);
});
async function run(handler,method,body,headers={}){
  const res={headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},end(){return this;},json(data){this.data=data;return this;}};
  await handler({method,body,headers:{'content-type':'application/json',...headers}},res);
  return res;
}
test('Endpoints reject unsupported input and missing credentials without touching real accounts',async t=>{
  const saved=process.env;
  process.env={CRON_SECRET:'test-cron'};
  t.after(()=>{process.env=saved;});
  t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected network');});
  for(const method of ['GET','HEAD']) assert.equal((await run(webhook,method,paid)).code,200);
  assert.equal((await run(webhook,'PUT')).code,405);
  assert.equal((await run(webhook,'POST',{payment_request_detail:{status_description:'Cancelled'}})).code,200);
  assert.equal((await run(webhook,'POST',{payment_request_detail:{status_description:'Paid'}})).code,400);
  assert.equal((await run(webhook,'POST','{')).code,400);
  assert.equal((await run(webhook,'POST',{}, {'content-type':'text/html'})).code,415);
  assert.equal((await run(webhook,'POST',{}, {'content-length':'100000'})).code,413);
  assert.equal((await run(webhook,'POST',paid)).code,503);
  assert.equal((await run(conciliar,'GET')).code,401);
  assert.equal((await run(conciliar,'GET',null,{authorization:'Bearer test-cron'})).code,503);
  assert.equal((await run(cupos,'GET')).code,503);
  assert.equal(globalThis.fetch.mock.callCount(),0);
});
test('Simulated Postback to Google, protected daily job and public capacity flags',async t=>{
  const saved=process.env;
  process.env={...env,GOOGLE_SERVICE_ACCOUNT_EMAIL:'sync-tests@sample-tests.iam.gserviceaccount.com',
    GOOGLE_WIF_PROVIDER:'projects/123456789/locations/global/workloadIdentityPools/kurogane-clip/providers/vercel',
    CLIP_SHEET_ID:'sheet',CLIP_REPORTS_FOLDER:'folder',CRON_SECRET:'test-cron'};
  const sym=Symbol.for('@vercel/request-context');
  const prior=globalThis[sym];
  const promises=[],writes=[];
  const claims={exp:Math.floor(Date.now()/1000)+3600,aud:'https://vercel.com/sample-team'};
  const subject='e30.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.mock';
  globalThis[sym]={get:()=>({headers:{'x-vercel-oidc-token':subject},waitUntil:p=>promises.push(p)})};
  t.after(()=>{process.env=saved;globalThis[sym]=prior;});
  let summary=[[20,19],[10,10]];
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    const u=new URL(url);
    if(u.hostname==='api-gw.payclip.com'){
      assert.ok(!opts.method||opts.method==='GET');
      return Response.json(u.pathname==='/payments'?{items:[paid]}:{item:paid});
    }
    if(u.hostname==='sts.googleapis.com'){
      assert.equal(opts.body.get('subject_token'),subject);
      return Response.json({access_token:'mock-federated'});
    }
    if(u.hostname==='iamcredentials.googleapis.com'){
      assert.equal(opts.headers.Authorization,'Bearer mock-federated');
      return Response.json({accessToken:'mock-service-account'});
    }
    assert.equal(opts.headers.Authorization,'Bearer mock-service-account');
    if(u.hostname==='www.googleapis.com')return Response.json({files:[]});
    assert.equal(u.hostname,'sheets.googleapis.com');
    if(u.pathname.endsWith('values:batchGet'))return Response.json({valueRanges:u.searchParams.getAll('ranges').map(r=>({values:r==='Resumen!C24:D25'?summary:[]}))});
    if(u.pathname.endsWith('values:batchUpdate')) writes.push(JSON.parse(opts.body));
    return Response.json({});
  });
  const res=await run(webhook,'POST',{receipt_no:'RcptA1',total:1,user_email:'anonymous@example.test',merchant_invoice:'Pro'});
  assert.equal(res.code,200);assert.equal(promises.length,1);
  await Promise.all(promises);
  assert.equal(writes.length,1);assert.equal(writes[0].valueInputOption,'RAW');
  assert.equal(writes[0].data.find(x=>x.range==='Ventas!F6').values[0][0],1899);
  assert.equal(writes[0].data.find(x=>x.range==='Ventas!E6').values[0][0],'Estudiantes');
  assert.ok(!JSON.stringify(writes).includes('anonymous'));
  assert.equal((await run(conciliar,'GET',null,{authorization:'Bearer test-cron'})).code,200);
  assert.equal(writes.length,2);
  assert.deepEqual((await run(cupos,'GET')).data,{estudiantes:false,pro:true});
  summary=[[20,21],[10,8]];
  assert.deepEqual((await run(cupos,'GET')).data,{estudiantes:true,pro:false});
  summary=[[20,'#REF!'],[10,10]];
  assert.equal((await run(cupos,'GET')).code,503);
});
