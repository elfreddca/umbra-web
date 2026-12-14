import {amount, cents, localSerial, planOf, safeText, addVerified} from './clip.js';
import {parseReport} from './reports.js';

const capacity = 2000;
const ranges = ['Ventas!A6:N2005','Egresos!A6:I2005','Coaching!A6:I2005',"'Conciliación'!A6:F2005"];
const state = new Map([
  ['paid','Pagado'],['approved','Pagado'],['cancelled','Cancelado'],['canceled','Cancelado'],
  ['declined','Rechazado'],['refunded','Reembolsado'],['partially_refunded','Pagado']
]);
const validPlan = name => ['Estudiantes','Pro'].includes(name);
const isSale = name => name==='Pagado' || name==='Reembolsado';
const value = cell => cell ?? '';
const key = cell => String(value(cell)).trim();
const occupied = row => row?.some((x,i)=>i!==11 && key(x));
function table(rows) {
  const ids = new Map();
  let next = 0;
  rows.forEach((row,i)=>{
    if (!occupied(row)) return;
    next=i+1;
    const id=key(row[0]);
    if (!id) return;
    if (ids.has(id)) throw new Error('duplicate-sheet-id');
    ids.set(id,i);
  });
  function position(id) {
    if (!ids.has(id)) {
      if(next>=capacity) throw new Error('sheet-full');
      ids.set(id,next++);
    }
    return ids.get(id);
  }
  return {rows, ids, position};
}

// Group consecutive updates by column block. Never touch manual or calculated cells.
function changes() {
  const blocks=new Map();
  function put(sheet,index,col,data) {
    const name=sheet+'!'+col;
    if (!blocks.has(name)) blocks.set(name,new Map());
    blocks.get(name).set(index+6,data);
  }
  function result() {
    const output=[];
    for (const [name,rows] of blocks) {
      let previous=-2, batch;
      for (const [n,values] of [...rows].sort(([a],[b])=>a-b)) {
        if (n!==previous+1) {
          batch={range:name+n,values:[]};
          output.push(batch);
        }
        batch.values.push(values);
        previous=n;
      }
    }
    return output;
  }
  return {put,result};
}

export async function reportsFrom(files) {
  const movements=new Map(), adjustments=new Map(), issues=[];
  function unique(map,id,item) {
    if(!map.has(id)) map.set(id,item);
    else if (JSON.stringify(map.get(id))!==JSON.stringify(item)) {
      map.set(id,null);
      issues.push({reference:id,reason:'Dos reportes discrepan. Conserva un solo desglose vigente.'});
    }
  }
  for(const file of files) {
    const r=await parseReport(file.buffer,file.name);
    for (const x of r.movements) unique(movements,x.id,x);
    for (const x of r.adjustments) unique(adjustments,x.receipt,x);
    for (const issue of r.issues) {
      if(issue.reason.startsWith('Confirma si el movimiento')) continue;
      if(issue.reason.startsWith('Registros contradictorios')) {
        movements.set(issue.reference,null);
        adjustments.set(issue.reference,null);
      }
      issues.push(issue);
    }
  }
  return {movements,adjustments,issues};
}

function applySale(item,row,detail,warn,daily) {
  const id=item.receipt_no;
  if(typeof id!=='string' || !/^[a-zA-Z0-9_-]{3,80}$/.test(id) || item.currency!=='MXN' ||
     !item.created_at || !Number.isFinite(Date.parse(item.created_at))) {
    warn(id,'Verifica el folio, la fecha y la moneda del pago.');
    return null;
  }
  let status=state.get(String(item.status).toLowerCase()) || 'Pendiente';
  const gross=amount(item.total ?? item.amount);
  if(gross===null || (isSale(status)&&gross===0) ||
    (row[0] && amount(row[5])!==null && amount(row[5])!==gross)) {
    warn(id,'Importe ausente o distinto del registrado. Verifica la operación en Clip.');
    return null;
  }
  const details=[];
  const flag=message=>{details.push(message);warn(id,message);};
  if(status==='Pendiente') flag('Confirma el estado del cobro en Clip.');
  const plan=validPlan(row[4]) ? row[4] : planOf(item);
  const concept=safeText(item.merchant_invoice || item.purchase_description || item.concept || row[3] || 'Cobro Clip');
  let fee=amount(row[6]), vat=amount(row[7]), refund=amount(row[8]), net=null;
  if (isSale(status)) {
    const apiRefund=amount(item.amount_refunded);
    const partial=String(item.status).toLowerCase()==='partially_refunded';
    let invalid=detail===null;
    if (detail?.gross!=null && detail.gross!==gross) {
      invalid=true;
      flag('El bruto del reporte es distinto al de Clip.');
    }
    if (!invalid && detail) {
      fee=detail.fee ?? fee;
      vat=detail.vat ?? vat;
      refund=detail.refund ?? refund;
      if(apiRefund!==null && detail.refund!==null && apiRefund!==detail.refund){
        invalid=true;
        flag('La devolución del reporte difiere de Clip.');
      }
    }
    refund=apiRefund ?? refund;
    if (refund===null && status==='Pagado' && !partial) refund=0;
    if(refund===gross) status='Reembolsado';
    if(refund>gross || (status==='Reembolsado' && refund!==gross) ||
       (partial && !(refund>0 && refund<gross)) || (item.amount_refunded!=null && apiRefund===null)) {
      refund=null;
      flag('Falta confirmar el importe reembolsado.');
    }
    if (detail===undefined && row[13] && amount(row[9])===null && row[2]===status && amount(row[8])===refund) {
      details.splice(0,details.length,row[13]);
      if(daily) warn(id,row[13]);
    } else if(!invalid && ![fee,vat,refund].includes(null)){
      net=(cents(gross)-cents(fee)-cents(vat)-cents(refund))/100;
      if(detail?.net!=null && detail.net!==net){
        net=null;
        flag('El neto calculado no coincide con el reporte.');
      }
    } else flag('Desglose incompleto o en revisión. Neto pendiente.');
  } else {
    fee=vat=refund=null;
  }
  return [id,localSerial(item.created_at),status,concept,plan,gross,value(fee),value(vat),value(refund),
    value(net),'Clip API',null,safeText(item.transaction_id || item.id || row[12] || id),details.join(' ')];
}

export function reconcile(snapshot,payments,reports=null,now=Date.now()) {
  const [sales,expenses,coaching]=snapshot.slice(0,3).map(table);
  const audit=snapshot[3]||[];
  const updates=changes(), issues=new Map(), when=localSerial(now);
  function warn(ref,message,source='Clip') {
    const id=safeText(ref);
    issues.set(JSON.stringify([source,id,message]),[when,source,id,'Por verificar',safeText(message),'']);
  }
  function set(name,rows,i,from,data) {
    if (data.some((x,j)=>x!==value(rows[i]?.[from+j]))) updates.put(name,i,String.fromCharCode(65+from),data);
  }
  const byId=new Map();
  for (const item of payments) addVerified(byId,item);
  const coachPlans=new Map();
  for (const [id,item] of byId) {
    const old=sales.rows[sales.ids.get(id)]||[];
    const row=applySale(item,old,reports?.adjustments.get(id),warn,!!reports);
    if(!row) continue;
    const i=sales.position(id);
    set('Ventas',sales.rows,i,0,row.slice(0,4));
    if(!old[4] && row[4]) set('Ventas',sales.rows,i,4,[row[4]]);
    set('Ventas',sales.rows,i,5,row.slice(5,11));
    set('Ventas',sales.rows,i,12,row.slice(12));
    coachPlans.set(id,[row[4],row[2]]);
  }
  // Allow manual attribution even when Clip omitted the plan or a sale aged out.
  if(reports) for(const [id,i] of sales.ids) {
    const row=sales.rows[i];
    if(row && !coachPlans.has(id)) coachPlans.set(id,[row[4],row[2]]);
  }
  for(const [id,[plan,status]] of coachPlans) {
    if(!coaching.ids.has(id) && !(validPlan(plan)&&isSale(status))) continue;
    const i=coaching.position(id);
    set('Coaching',coaching.rows,i,0,[id]);
    set('Coaching',coaching.rows,i,2,[validPlan(plan)?plan:'']);
    set('Coaching',coaching.rows,i,6,[status]);
  }
  if (reports) {
    for(const {reference,reason} of reports.issues) warn(reference,reason,'Drive');
    for(const [id] of reports.adjustments){
      if(!byId.has(id)) warn(id,'No hay un cobro verificable para este desglose en los últimos 90 días.','Drive');
    }
    for (const [id,m] of reports.movements) {
      if(!m) continue;
      const i=expenses.position(id);
      const row=expenses.rows[i];
      if(row?.[0]) {
        if(amount(row[4])!==m.amount || Math.abs(Number(row[1])-m.date)>1/86400)
          warn(id,'Fecha o importe distintos. Se conserva el movimiento original.','Drive');
      } else {
        set('Egresos',expenses.rows,i,0,[id,m.date,m.type,safeText(m.concept),m.amount,safeText(m.category),
          'Drive',safeText(m.reference),safeText(m.notes)]);
      }
      if((row?.[2]||m.type)==='Por clasificar') warn(id,'Identifica si es egreso, entrada o traspaso propio.','Drive');
    }
    // A successful sales query is not proof that the account had no expenses.
    if (!reports.movements.size) {
      warn('Cuenta Digital','Sin reporte de movimientos. Agrega el CSV o XLSX de la cuenta en Drive para comprobar egresos.','Drive');
    }
    const info=[when,'Clip y Drive','90 días',issues.size?'Con pendientes':'Conciliado',
      byId.size+(byId.size===1?' operación de Clip':' operaciones de Clip'),
      issues.size+(issues.size===1?' pendiente de revisión':' pendientes de revisión')];
    const log=[info,...issues.values()];
    if(log.length>capacity) log.splice(capacity-1,Infinity,[when,'Control','','Por verificar','Se alcanzó el límite de avisos.', 'Corrige las primeras incidencias y vuelve a conciliar.']);
    while(log.length<audit.length) log.push(Array(6).fill(''));
    log.forEach((row,i)=>updates.put("'Conciliación'",i,'A',row));
  }
  return updates.result();
}

export async function sync(google,payments,reports=null) {
  return google.locked(async()=>{
    const data=await google.read(reports?ranges:ranges.slice(0,3));
    const delta=reconcile(data,payments,reports);
    if(delta.length) await google.write(delta);
  });
}
