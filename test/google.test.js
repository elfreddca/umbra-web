import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {googleReady,googleClient} from '../lib/google.js';

const account='sync-tests@sample-tests.iam.gserviceaccount.com';
const provider='projects/123456789/locations/global/workloadIdentityPools/kurogane-clip/providers/vercel';
const env={GOOGLE_SERVICE_ACCOUNT_EMAIL:account,GOOGLE_WIF_PROVIDER:provider,CLIP_SHEET_ID:'test_sheet',CLIP_REPORTS_FOLDER:'test_folder'};
const tokenURL='https://sts.googleapis.com/v1/token';
const impersonationURL='https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'+account+':generateAccessToken';
const context=Symbol.for('@vercel/request-context');
const claims={exp:Math.floor(Date.now()/1000)+3600,aud:'https://vercel.com/sample-team'};
const subject='e30.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.mock';
test.beforeEach(t=>{
  const prior=globalThis[context];
  globalThis[context]={get:()=>({headers:{'x-vercel-oidc-token':subject}})};
  t.after(()=>{globalThis[context]=prior});
});
const api='/v4/spreadsheets/test_sheet';
const body=x=>Response.json(x);
const failure=status=>new Response('sensitive-contents',{status});
const federated=randomUUID(),token=randomUUID();
function mockGoogle(t,handle) {
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const u=new URL(url);
    calls.push({url:u,options});
    if(url===tokenURL)return body({access_token:federated});
    if(url===impersonationURL)return body({accessToken:token});
    return handle(u,options);
  });
  return calls;
}

test('Valida la configuración antes de pedir tokens y no revela credenciales',async t=>{
  const calls=mockGoogle(t,()=>failure(500));
  assert.equal(googleReady(env),true);
  for(const x of [{},{...env,CLIP_SHEET_ID:'a/b'},{...env,CLIP_REPORTS_FOLDER:"a' or 'b"},
    {...env,GOOGLE_SERVICE_ACCOUNT_EMAIL:undefined},
    {...env,GOOGLE_SERVICE_ACCOUNT_EMAIL:account+'/unexpected'},
    {...env,GOOGLE_SERVICE_ACCOUNT_EMAIL:'other@example.invalid'},
    {...env,GOOGLE_WIF_PROVIDER:undefined},
    {...env,GOOGLE_WIF_PROVIDER:'//iam.googleapis.com/'+provider},
    {...env,GOOGLE_WIF_PROVIDER:provider.replace('123456789','my-project')}]){
    assert.equal(googleReady(x),false);
    await assert.rejects(googleClient(x),{message:'google-disabled'});
  }
  assert.equal(calls.length,0);
});

test('Intercambia OIDC de Vercel por STS e impersona la cuenta para leer y escribir rangos en orden',async t=>{
  const calls=mockGoogle(t,u=> u.pathname.endsWith(':batchGet')?
    body({valueRanges:[{values:[[12.5,45000]]},{},{values:[['00123']]}]}):body({}));
  const ranges=["'Plan mensual'!A2:B3","Egresos!A2:A","Ventas!F1"];
  const data=[{range:'Movimientos!B4',values:[['=1+1']]},{range:'Resumen!D6:E6',values:[['00123',0]]}];
  const client=await googleClient(env);
  assert.deepEqual(await client.read([]),[]);
  await client.write([]);
  assert.deepEqual(await client.read(ranges),[[[12.5,45000]],[],[['00123']]]);
  await client.write(data);
  await assert.rejects(client.write([{range:'B2',values:[[NaN]]}]),/google-invalid-write/);
  assert.equal(calls.length,4);
  const [auth,impersonation,read,write]=calls;
  assert.equal(auth.url.href,tokenURL);
  assert.equal(auth.options.method,'POST');
  assert.equal(new Headers(auth.options.headers).has('Authorization'),false);
  assert.deepEqual(Object.fromEntries(auth.options.body),{
    grant_type:'urn:ietf:params:oauth:grant-type:token-exchange',
    audience:'//iam.googleapis.com/'+provider,
    scope:'https://www.googleapis.com/auth/cloud-platform',
    requested_token_type:'urn:ietf:params:oauth:token-type:access_token',
    subject_token_type:'urn:ietf:params:oauth:token-type:jwt',
    subject_token:subject
  });
  assert.equal(impersonation.url.href,impersonationURL);
  assert.equal(impersonation.options.method,'POST');
  assert.equal(impersonation.options.headers.Authorization,'Bearer '+federated);
  assert.equal(impersonation.options.headers['Content-Type'],'application/json');
  assert.deepEqual(JSON.parse(impersonation.options.body),{
    scope:['https://www.googleapis.com/auth/spreadsheets','https://www.googleapis.com/auth/drive.readonly'],
    lifetime:'600s'
  });
  assert.equal(read.url.pathname,api+'/values:batchGet');
  assert.equal(read.url.searchParams.get('valueRenderOption'),'UNFORMATTED_VALUE');
  assert.deepEqual(read.url.searchParams.getAll('ranges'),ranges);
  assert.equal(write.url.pathname,api+'/values:batchUpdate');
  assert.deepEqual(JSON.parse(write.options.body),{valueInputOption:'RAW',data});
  for(const {options} of calls){
    assert.equal(options.redirect,'error');
    assert(options.signal instanceof AbortSignal);
  }
  for(const c of [read,write]){
    assert.equal(c.url.origin,'https://sheets.googleapis.com');
    assert.equal(c.options.headers.Authorization,'Bearer '+token);
  }
});

test('Distingue OIDC, STS e impersonación en logs sin filtrar tokens o respuestas privadas',async t=>{
  const logs=[];
  t.mock.method(console,'error',(...args)=>logs.push(args));
  let result;
  t.mock.method(globalThis,'fetch',async url=>result(url));
  const badContext=t.mock.method(globalThis[context],'get',()=>{throw Error('sensitive-contents')});
  await assert.rejects(googleClient(env),{message:'google-oidc-invalid-token'});
  assert.equal(globalThis.fetch.mock.callCount(),0);
  badContext.mock.restore();
  const expected=['google-oidc-invalid-token'];
  for(const stage of ['sts','impersonation']){
    for(const [reason,fail] of [
      ['http-403',()=>failure(403)],['network',()=>{throw Error('sensitive-contents')}],
      ['invalid-token',()=>body({private:'sensitive-contents'})],
      ['invalid-token',()=>body({access_token:' ',accessToken:' '})],
      ['invalid-token',()=>new Response('sensitive-contents')]
    ]){
      result=url=>stage==='impersonation'&&url===tokenURL?body({access_token:federated}):fail();
      const code='google-'+stage+'-'+reason;
      await assert.rejects(googleClient(env),{message:code});
      expected.push(code);
    }
  }
  assert.deepEqual(logs,expected.map(code=>[code]));
});

test('Errores de acceso o lectura no filtran cuerpos ni pasan por saldos vacíos',async t=>{
  let result=()=>failure(401);
  mockGoogle(t,()=>result());
  const c=await googleClient(env);
  await assert.rejects(c.read(['A1']),{message:'google-http-401'});
  result=()=>{throw new Error('sensitive-contents')};
  await assert.rejects(c.read(['A1']),{message:'google-network'});
  result=()=>body({valueRanges:[]});
  await assert.rejects(c.read(['A1']),/google-range-count/);
  result=()=>new Response('sensitive-contents');
  await assert.rejects(c.read(['A1']),{message:'google-response'});
});

test('Drive lee solo CSV y XLSX válidos de la carpeta, pagina y marca incidencias sin descargar otros archivos',async t=>{
  const files=[
    {name:'A.CSV',size:'3',id:'a',mimeType:'text/csv'},
    {name:'B.pdf',size:'1',id:'b',mimeType:'application/pdf'},
    {name:'C.xlsx',size:String(10*1024*1024+1),id:'c'},
    {name:'D.csv',size:'3',id:'d',mimeType:'application/vnd.google-apps.spreadsheet'},
    {name:'E.csv',size:'4',id:'e'},
    {name:'F.csv',size:'2',id:'f'},
    {name:'G.csv',size:'3',id:'../g'},
    {name:'H.xlsx',size:'3',id:'h',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}
  ];
  const calls=mockGoogle(t,u=>{
    if(u.pathname==='/drive/v3/files'){
      return body(u.searchParams.get('pageToken')?{files:files.slice(-1)}:{files:files.slice(0,-1),nextPageToken:'second'});
    }
    if(u.pathname.endsWith('/e'))return failure(404);
    return new Response('abc');
  });
  const c=await googleClient(env);
  const out=await c.reports();
  assert.deepEqual(out.map(f=>[f.name,f.buffer.toString()]),files.map(f=>[f.name,['a','h'].includes(f.id)?'abc':'']));
  assert(out.every(f=>Buffer.isBuffer(f.buffer)));
  const downloads=calls.filter(c=>c.url.searchParams.get('alt')==='media');
  assert.deepEqual(downloads.map(c=>c.url.pathname.split('/').at(-1)),['a','e','f','h']);
  const lists=calls.filter(c=>c.url.pathname==='/drive/v3/files');
  assert.equal(lists.length,2);
  assert.equal(lists[1].url.searchParams.get('pageToken'),'second');
  assert(lists.every(c=>c.url.searchParams.get('q').includes("'test_folder' in parents and trashed = false")));
  assert(calls.slice(2).every(c=>c.url.origin==='https://www.googleapis.com'&&
    c.options.headers.Authorization==='Bearer '+token&&!c.options.method));
});

test('Drive interrumpe búsquedas parciales y ciclos de paginación',async t=>{
  let page={incompleteSearch:true,files:[]};
  mockGoogle(t,()=>body(page));
  const c=await googleClient(env);
  await assert.rejects(c.reports(),/drive-incomplete/);
  page={nextPageToken:'loop',files:[]};
  await assert.rejects(c.reports(),/drive-pagination/);
});

function mockLock(t){
  const s={current:null,created:[],removed:[],attempts:0,reads:0};
  s.calls=mockGoogle(t,(u,opts)=>{
    if(u.pathname.startsWith(api+'/developerMetadata/')){
      s.reads++;
      if(s.current&&u.pathname.endsWith('/'+s.current.metadataId))return body(s.current);
      return failure(404);
    }
    if(u.pathname!==api+':batchUpdate'||opts.method!=='POST')return failure(403);
    const [action]=JSON.parse(opts.body).requests;
    if(action.createDeveloperMetadata){
      s.attempts++;
      const item=action.createDeveloperMetadata.developerMetadata;
      if(s.current)return failure(400);
      s.current=item;
      s.created.push(item);
      if(s.lostCreate){s.lostCreate=false;throw Error('lost response')}
      return body({replies:[{}]});
    }
    const filter=action.deleteDeveloperMetadata.dataFilter.developerMetadataLookup;
    s.removed.push(filter);
    if(s.replacement)s.current=s.replacement;
    if(s.current && Object.entries(filter).every(([k,v])=>k==='locationType'?v==='SPREADSHEET':s.current[k]===v))s.current=null;
    if(s.lostRelease){s.lostRelease=false;throw Error('lost response')}
    return body({replies:[{}]});
  });
  return s;
}
test('Exclusión entre dos clientes, reintento, devolución del resultado y liberación al fallar',async t=>{
  const s=mockLock(t);
  const [webhook,cron]=await Promise.all([googleClient(env),googleClient(env)]);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const order=[];
  const running=webhook.locked(async()=>{order.push(1);entered.resolve();await resume.promise;order.push(2);return 17});
  await entered.promise;
  const next=cron.locked(async()=>{order.push(3);throw new Error('user-callback')});
  const checked=assert.rejects(next,/user-callback/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(s.reads,1);
  resume.resolve();
  assert.equal(await running,17);
  await checked;
  assert.deepEqual(order,[1,2,3]);
  assert.equal(s.attempts,3);
  assert.equal(s.current,null);
  assert.equal(s.created[0].metadataId,s.created[1].metadataId);
  assert(s.created[0].metadataId>0 && Number.isInteger(s.created[0].metadataId));
  assert.notEqual(s.created[0].metadataValue,s.created[1].metadataValue);
  for(const [i,item] of s.created.entries()){
    const {location,...fields}=item;
    assert.deepEqual(location,{spreadsheet:true});
    assert.deepEqual(s.removed[i],{...fields,locationType:'SPREADSHEET'});
  }
});
test('Recupera el bloqueo solo al expirar y nunca borra una llave ajena o un dueño nuevo',async t=>{
  const s=mockLock(t);
  const c=await googleClient(env);
  await c.locked(()=>1);
  const stale={...s.created[0],metadataValue:new Date(Date.now()-180001).toISOString()+'|'+randomUUID()};
  s.current=stale;
  assert.equal(await c.locked(()=>2),2);
  assert.equal(s.removed[1].metadataValue,stale.metadataValue);
  assert.equal(s.current,null);
  s.current={...stale,metadataKey:'different'};
  await assert.rejects(c.locked(()=>assert.fail()),/lock-conflict/);
  s.current={...stale,metadataValue:'unrecognized'};
  await assert.rejects(c.locked(()=>assert.fail()),/lock-invalid/);
  assert.equal(s.removed.length,3);
  s.current=null;
  s.replacement={...stale,metadataValue:new Date().toISOString()+'|'+randomUUID()};
  await c.locked(()=>3);
  assert.deepEqual(s.current,s.replacement);
});
test('Recupera respuestas ambiguas y evita escrituras al terminar el plazo de tres minutos',async t=>{
  const s=mockLock(t);
  s.lostCreate=s.lostRelease=true;
  const c=await googleClient(env);
  const now=Date.now();
  await c.locked(async()=>{
    t.mock.method(Date,'now',()=>now+180001);
    await assert.rejects(c.write([{range:'A2',values:[[1]]}]),/google-lock-expired/);
  });
  assert.equal(s.current,null);
  assert.equal(s.attempts,1);
  assert.equal(s.reads,1);
  assert.equal(s.removed.length,2);
  assert.deepEqual(s.removed[0],s.removed[1]);
});
