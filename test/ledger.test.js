import assert from 'node:assert/strict';
import test from 'node:test';
import {reconcile, reportsFrom, sync} from '../lib/ledger.js';

const now=Date.parse('2026-12-14T05:59:00Z');
const payment=(overrides={})=>({
  receipt_no:'00123',created_at:'2026-12-14T05:59:00Z',currency:'MXN',status:'Paid',
  total:100,merchant_invoice:'Coaching Pro',transaction_id:'order-001',...overrides
});
const blank=()=>[[],[],[],[]];
const report=(fields={})=>({
  adjustments:new Map([['00123',{fee:3.60,vat:0.58,refund:0,gross:100,net:95.82,...fields}]]),
  movements:new Map(),issues:[]
});

// Apply only the requested cells. Protect formula/manual columns even if a write restores their prior value.
function apply(snapshot,delta){
  const copy=structuredClone(snapshot);
  const sheets=['Ventas','Egresos','Coaching',"'Conciliación'"];
  for(const {range,values} of delta){
    const [,sheet,col,row]=range.match(/^(.+)!([A-Z])(\d+)$/);
    const tab=sheets.indexOf(sheet);
    assert(tab>=0);
    const left=col.charCodeAt(0)-65;
    for(const [i,block] of values.entries()){
      const pos=Number(row)+i-6;
      assert(pos>=0&&pos<2000);
      if(tab===1) assert(!snapshot[1][pos]?.some(v=>v!==''&&v!=null),'Se alteró un egreso existente');
      const dest=copy[tab][pos]??=[];
      for(const [j,v] of block.entries()){
        const column=left+j;
        if(tab===0) assert.notEqual(column,11,'Ventas L está reservada para fórmulas');
        if(tab===2) assert([0,2,6].includes(column),'Se alteró una columna manual de Coaching');
        assert(typeof v==='string'||Number.isFinite(v),'Dato de escritura inválido');
        dest[column]=v;
      }
    }
  }
  return copy;
}
const run=(snapshot,payments,reports=null)=>apply(snapshot,reconcile(snapshot,payments,reports,now));

test('Estados de Clip, centavos, rechazos sin neto, fecha de Monterrey y fórmulas intactas',()=>{
  const states=['Paid','declined','refunded','APPROVED','Cancelled','unknown','partially_refunded'];
  const payments=states.map((status,i)=>payment({status,receipt_no:'00'+i,amount_refunded:i===2?100:i===6?25:0}));
  const info=report();
  info.adjustments=new Map(payments.map(p=>[p.receipt_no,{fee:3.60,vat:0.58,refund:p.amount_refunded,gross:100,net:null}]));
  const initial=blank();
  initial[0]=states.map(()=>[...Array(11).fill(''),'=FORMULA()']);
  const [sales,,coaches]=run(initial,payments,info);
  assert.deepEqual(sales.map(r=>r[2]),['Pagado','Rechazado','Reembolsado','Pagado','Cancelado','Pendiente','Pagado']);
  assert.deepEqual(sales.map(r=>r[9]),[95.82,'',-4.18,95.82,'','',70.82]);
  assert(sales.every(r=>r[11]==='=FORMULA()'));
  assert.equal(Math.floor(sales[0][1]),Date.UTC(2026,11,13)/86400000+25569);
  assert(!coaches.some(r=>['001','004','005'].includes(r[0])));
  assert.equal(sales[6][8],25);
});

test('Desglose faltante deja neto pendiente y distingue comisiones e IVA en cero',()=>{
  const first=run(blank(),[payment()]);
  assert.deepEqual(first[0][0].slice(5,10),[100,'','',0,'']);
  assert(first[0][0][13]);
  const next=run(first,[payment()],report({fee:0,vat:0,net:100}));
  assert.deepEqual(next[0][0].slice(5,10),[100,0,0,0,100]);
  assert.equal(next[0][0][13],'');
});

test('Un mismo folio por dos vías no duplica importes ni altera campos manuales al reembolsar',()=>{
  const x=payment();
  const first=run(blank(),[x,{...x}],report());
  assert.equal(first[0].length,1);
  assert.equal(first[2].length,1);
  assert.deepEqual(reconcile(first,[x],null,now),[]);
  first[0][0][11]='=FORMULA()';
  first[2][0]=['00123','alumno','Pro','3 meses','DM',46410,'Pagado','Sí','nota'];
  const refund=payment({status:'Refunded',amount_refunded:100});
  const next=run(first,[refund],report({refund:100,net:-4.18}));
  assert.deepEqual(next[2][0],['00123','alumno','Pro','3 meses','DM',46410,'Reembolsado','Sí','nota']);
  assert.equal(next[0][0][11],'=FORMULA()');
  assert.equal(next[0][0][9],-4.18);
  assert.deepEqual(reconcile(next,[refund],null,now),[]);
});

test('Conserva atribución manual del plan y no la adivina por el monto',()=>{
  const x=payment({merchant_invoice:'Venta',total:1899});
  const first=run(blank(),[x]);
  assert(!first[0][0][4]);
  assert.deepEqual(first[2],[]);
  first[0][0][4]='Estudiantes';
  const second=run(first,[x]);
  assert.equal(second[0][0][4],'Estudiantes');
  assert.equal(second[2][0][2],'Estudiantes');
});

test('Egresos manuales permanecen sin cambios y reportes repetidos no suman dos veces',async()=>{
  const first=blank();
  first[1]=[['M1',45000,'Egreso','Local',100,'Renta','Manual','Q1','nota'],['','','','registrado a mano']];
  const file={name:'mock.csv',buffer:Buffer.from('ID,Fecha,Tipo,Concepto,Monto\nM1,2026-12-01,Egreso,Mismo reporte,200\nM2,2026-12-02,Egreso,Papelería,2.35')};
  const reports=await reportsFrom([file,file]);
  const next=run(first,[],reports);
  assert.deepEqual(next[1].slice(0,2),first[1]);
  assert.equal(next[1].length,3);
  assert.equal(next[1][2][0],'M2');
  assert.equal(next[1][2][4],2.35);
  assert(next[3].some(row=>row[2]==='M1'&&row[3]==='Por verificar'));
  assert.deepEqual(run(next,[],reports)[1],next[1]);
});

test('No sobrescribe un cobro ante cambio de importe, moneda no MXN o folios ya duplicados en la hoja',()=>{
  const first=run(blank(),[payment()],report());
  for(const x of [payment({currency:'USD'}),payment({total:0}),payment({total:110})]){
    const next=run(first,[x],report());
    assert.deepEqual(next[0],first[0]);
    assert(next[3].some(row=>row[3]==='Por verificar'));
  }
  first[0].push([...first[0][0]]);
  assert.throws(()=>reconcile(first,[payment()]),/duplicate-sheet-id/);
});

test('Un reembolso parcial sin cantidad invalida el cero que figuraba antes del cambio de estado',()=>{
  const prior=run(blank(),[payment()],report());
  const next=run(prior,[payment({status:'partially_refunded'})]);
  assert.equal(next[0][0][9],'');
  assert.equal(next[0][0][8],'');
  assert(next[0][0][13]);
});

test('Reintentar un reembolso parcial incompleto no duplica avisos ni genera filas',()=>{
  const item=payment({status:'partially_refunded'});
  const first=run(blank(),[item]);
  assert(first[0][0][13]);
  assert.deepEqual(reconcile(first,[item],null,now),[]);
});

test('Un webhook repetido no levanta la alerta de discrepancia ni calcula neto sin un nuevo reporte válido',()=>{
  const first=run(blank(),[payment()],report({net:98}));
  assert.equal(first[0][0][9],'');
  assert(first[0][0][13]);
  const next=run(first,[payment()]);
  assert.equal(next[0][0][9],'');
  assert(next[0][0][13]);
  const fixed=run(next,[payment()],report());
  assert.equal(fixed[0][0][9],95.82);
  assert.equal(fixed[0][0][13],'');
});

test('Un cron sin el desglose del folio no da por resuelta una discrepancia monetaria',()=>{
  const first=run(blank(),[payment()],report({net:98}));
  const missing={adjustments:new Map(),movements:new Map(),issues:[]};
  const later=run(first,[payment()],missing);
  assert.equal(later[0][0][9],'');
  assert(later[0][0][13]);
  assert(later[3].some(r=>r[2]==='00123'&&r[3]==='Por verificar'));
});

test('Se interrumpe la conciliación si un mismo folio aparece con dos totales distintos',()=>{
  const a=payment(), b=payment({total:1000});
  for(const batch of [[a,b],[b,a]]) assert.throws(()=>reconcile(blank(),batch),/receipt-conflict/);
});

test('Sync lee y aplica los cambios dentro del bloqueo. Reintentar un webhook no dispara otra escritura',async()=>{
  let snapshot=blank(), locked=false, writes=0;
  const google={
    async locked(fn){assert(!locked);locked=true;try{return await fn()}finally{locked=false}},
    async read(ranges){assert(locked);assert.equal(ranges.length,3);return snapshot.slice(0,3)},
    async write(data){assert(locked);snapshot=apply(snapshot,data);writes++}
  };
  await sync(google,[payment()]);
  await sync(google,[payment()]);
  assert.equal(writes,1);
  assert.equal(locked,false);
});

test('La ausencia de movimientos no acredita cero egresos. Una venta desglosada no se duplica al reintentar',async()=>{
  const noData=await reportsFrom([]);
  const sales=run(blank(),[payment()],report());
  const second=run(sales,[payment()],noData);
  assert.deepEqual(second[0][0].slice(5,10),[100,3.6,.58,0,95.82]);
  assert.equal(second[0].length,1);
  assert.equal(second[3][0][3],'Con pendientes');
  assert.ok(second[3].some(row=>row[2]==='Cuenta Digital'));
  const csv=Buffer.from('ID,Fecha,Tipo,Concepto,Importe\nref-1,01/12/2026,Compra,Material,105.34\nref-2,02/12/2026,Traspaso propio,Entre cuentas,250');
  const sample=await reportsFrom([{buffer:csv,name:'prueba.csv'}]);
  const check=run(run(second,[payment()],sample),[payment()],sample);
  assert.equal(check[1].length,2);
  assert.equal(check[1].filter(row=>row[2]==='Egreso').reduce((n,row)=>n+row[4],0),105.34);
  assert.equal(check[3][0][3],'Conciliado');
});
