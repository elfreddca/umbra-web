import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReport } from '../lib/reports.js';

const csv = content => parseReport(Buffer.from(content), 'prueba.csv');
const header = 'ID de movimiento,Fecha y hora,Tipo,Concepto,Importe,Categoría,Referencia,Observaciones,Moneda,Folio,Comisión,IVA,Devoluciones,Bruto,Neto';
const sample = '00123,31/12/2026 12:00,Egreso,"Luz, local","-$1,234.56",Servicios,001,A,MXN';

test('CSV en MXN conserva ceros de los folios, fecha serial local y valores absolutos', async () => {
  const result = await csv('\uFEFF'+header+'\n'+sample+'\n'+sample);
  assert.deepEqual(result, {
    movements: [{id:'00123',date:Date.UTC(2026,11,31,12)/86400000+25569,type:'Egreso',
      concept:'Luz, local',amount:1234.56,category:'Servicios',reference:'001',notes:'A'}],
    adjustments:[],issues:[]
  });
});

test('Separa entradas, movimientos propios y SPEI sin clasificar. Convierte UTC a Monterrey', async () => {
  const r = await csv('Reporte de Cuenta Digital\nID;Fecha;Tipo;Descripción;Monto\n'+
    'a;2027-01-01T04:30:00Z;Entrada no venta;Aporte;10,50\n'+
    'b;2026-12-31;Traspaso propio;Cuenta;200\nc;31/12/2026;SPEI;Banco;50');
  assert.deepEqual(r.movements.map(m=>m.type),['Entrada no venta','Traspaso propio','Por clasificar']);
  assert.equal(r.movements[0].date,Date.UTC(2026,11,31,22,30)/86400000+25569);
  assert.equal(r.movements[0].amount,10.5);
  assert.equal(r.issues.length,1);
  assert.equal(r.issues[0].reference,'c');
});

test('Un ajuste por folio sin generar ventas ni egresos. Distingue cero y dato ausente', async () => {
  const r = await csv(header+'\n'+sample+'\n'+',,Ajuste de venta,,,,,,MXN,0001,20,3.2,0,100,76.8\n'+',,Venta,,,,,,MXN,0002,0,,,,');
  assert.deepEqual(r.adjustments,[
    {receipt:'0001',fee:20,vat:3.2,refund:0,gross:100,net:76.8},
    {receipt:'0002',fee:0,vat:null,refund:null,gross:null,net:null}
  ]);
  assert.equal(r.movements.length,1);
  assert.deepEqual(r.issues,[]);
});

test('Los totales repetidos por folio no se suman. Las discrepancias quedan pendientes', async () => {
  const r=await csv('Folio,Comisión,IVA\nA,10,1.6\nA,10,1.6\nB,9,1.44\nB,10,1.6');
  assert.deepEqual(r.adjustments,[{receipt:'A',fee:10,vat:1.6,refund:null,gross:null,net:null}]);
  assert.equal(r.issues[0].reference,'B');
});

test('Usa receipt_no de Clip como folio y omite filas incompletas sin ampliar una venta', async () => {
  const r = await csv('receipt_no,Comisión,IVA,Devoluciones\n000-xy,1.5,0.24,$0.00\n,0.5,1,0');
  assert.deepEqual(r.adjustments,[{receipt:'000-xy',fee:1.5,vat:0.24,refund:0,gross:null,net:null}]);
  assert.equal(r.movements.length,0);
  assert.equal(r.issues.length,1);
});

test('Descarta movimientos con tipo, moneda, importe, identificador o fecha inválidos', async () => {
  for(const row of [sample.replace('MXN','USD'),sample.replace('00123',''),sample.replace('Egreso','Otro'),
    sample.replace('31/12','31/02'),sample.replace('12:00','25:59'),sample.replace('1,234.56','20 USD'),sample.replace('1,234.56','0')]) {
    const r=await csv(header+'\n'+row);
    assert.equal(r.movements.length+r.adjustments.length,0);
    assert.ok(r.issues.length);
  }
});

test('Archivos desconocidos y formatos sin encabezado generan incidencias sin datos ficticios',async()=>{
  for(const [source,name] of [['x','x.xlsx'],['Hola','x.pdf'],['No es reporte','x.csv'],[header,'x.csv'],
    ['Folio,IVA,IVA\nA,1,2','x.csv'],['Monto USD,Folio,IVA\n20,A,1','x.csv'],['Folio,IVA\nA,error','x.csv']]) {
    const result=await parseReport(Buffer.from(source),name);
    assert.ok(result.issues.length);
    assert.deepEqual(result.movements,[]);
    assert.deepEqual(result.adjustments,[]);
  }
});
